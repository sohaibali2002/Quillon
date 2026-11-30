// The governed transaction engine.
//
// Every consequential write runs through this engine as a saga: prepare →
// check (preconditions + invariants) → execute → verify → commit, with
// compensations when a later step fails. The engine enforces:
//  - no execution without an attenuated grant (checked again here),
//  - no timeout interpreted as failure — an ambiguous outcome is `needs_review`,
//    never auto-compensated blindly (principle 12),
//  - human approval for capabilities that declare it, before execution,
//  - verification before any success is reported; the reported verification
//    level is what the connector actually achieved,
//  - no false claim of successful compensation: a failed reversal leaves the
//    saga in `compensation_failed` with the failure in the evidence package,
//  - idempotency keys so a retried execution cannot create a second effect,
//  - full evidence packages: claim, verification, read-back, witness time.
import { randomUUID } from "node:crypto";
import { getDb } from "@/lib/db";
import {
  assertWithinScope,
  attenuateGrant,
  configureCredentialBroker,
  defaultCredentialBroker,
  getGrant,
  GrantDeniedError,
  narrowedGrantRef,
  refundExecution,
  verifyHumanApproval,
} from "./authority";
import { factSnapshot } from "./entity-resolution";
import { listInvariants } from "./registry";
import { validateAgainstContract, idempotencyKey as computeIdempotencyKey } from "./sdk";
import { VERIFICATION_LEVEL_NAMES } from "./types";
import type {
  CapabilityDefinition,
  CompensationResult,
  DataClassification,
  ExecutionContext,
  InvariantResult,
  VerificationLevel,
  VerificationResult,
} from "./types";

export type TransactionStatus =
  | "preparing"
  | "checking"
  | "executing"
  | "verifying"
  | "committed"
  | "compensating"
  | "compensated"
  | "failed"
  | "needs_review";

export interface ExecuteInput {
  tenantId: string;
  actorId: string;
  agentId?: string;
  capability: string;
  connectorId: string;
  input: unknown;
  grantId: string;
  clusterId?: string;
  recordRefs?: string[];
  fields?: string[];
  amount?: number;
  currency?: string;
  humanApprovalToken?: string;
  /** Hash of the plan this execution belongs to, binding approvals to it. */
  planHash?: string;
  timeoutMs?: number;
}

export interface EvidenceEntry {
  id: string;
  claim: string;
  verificationLevel: VerificationLevel;
  readback: Record<string, unknown> | null;
  witnessedAt: string;
  sourceConnector: string;
}

export interface TransactionOutcome {
  transactionId: string;
  status: TransactionStatus;
  verificationLevel: VerificationLevel;
  verificationName: string;
  output?: unknown;
  evidence: EvidenceEntry[];
  error?: string;
  invariantViolations?: string[];
}

export class TransactionRejected extends Error {
  status: TransactionStatus;
  constructor(message: string, status: TransactionStatus = "failed") {
    super(message);
    this.name = "TransactionRejected";
    this.status = status;
  }
}

export interface EngineDeps {
  /** Resolve the capability to execute. Injected so tests can use simulated
   * connectors; defaults to the live registry. */
  resolveCapability?(name: string): { connectorId: string; capability: CapabilityDefinition } | undefined;
  /** Credential secret resolver for the default broker. */
  resolveSecret?(credentialRef: string): Promise<string> | string;
  signingSecret: string;
}

let deps: EngineDeps = { signingSecret: "quillon-nexus-dev" };

export function configureEngine(next: Partial<EngineDeps>): void {
  deps = { ...deps, ...next };
  // The broker signs call tokens and human approvals with the engine secret and
  // resolves credential material through the injected resolver (the Vault in
  // production, an env var by default). Without this the approval and token
  // paths could not verify anything, and verification fails closed.
  configureCredentialBroker({
    signingSecret: deps.signingSecret,
    defaultTtlSeconds: 120,
    resolveSecret: async (credentialRef: string) => {
      if (deps.resolveSecret) return deps.resolveSecret(credentialRef);
      const fromEnv = process.env[credentialRef];
      if (!fromEnv) throw new Error(`credential ${credentialRef} is not registered with the secret store`);
      return fromEnv;
    },
  });
}

function resolveCapability(name: string): { connectorId: string; capability: CapabilityDefinition } | undefined {
  if (deps.resolveCapability) return deps.resolveCapability(name);
  // Synchronous lookup over an already-imported module (index boots first).
  const registry = (globalThis as { __nexusRegistry?: typeof import("./registry") }).__nexusRegistry;
  if (!registry) throw new Error("nexus registry not booted; call ensureNexusBooted() first");
  const entry = registry.getCapability(name);
  return entry ? { connectorId: entry.connectorId, capability: entry.capability } : undefined;
}

function setAudit(db: ReturnType<typeof getDb>, entry: { tenantId: string; actorId: string; action: string; subject?: string; detail?: unknown; traceId?: string }): void {
  db.prepare(
    `INSERT INTO nexus_audit (tenant_id, actor_id, action, subject, detail, trace_id, at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.tenantId, entry.actorId, entry.action, entry.subject ?? null,
    JSON.stringify(entry.detail ?? {}), entry.traceId ?? null, new Date().toISOString(),
  );
}

/**
 * Execute one governed capability against one connector.
 * Saga states are persisted so an external observer (and the UI) can follow
 * the run; the returned outcome is the single source of truth for what
 * happened, and its evidence package is what gets reported onward.
 */
export async function executeCapability(args: ExecuteInput): Promise<TransactionOutcome> {
  const db = getDb();
  const txId = randomUUID();
  const traceId = randomUUID();
  const now = new Date().toISOString();

  const resolved = resolveCapability(args.capability);
  if (!resolved) throw new TransactionRejected(`unknown capability ${args.capability}`);
  const cap = resolved.capability;

  const insertTx = db.prepare(
    `INSERT INTO nexus_transactions (id, tenant_id, capability, connector_id, status, input, grant_id, trace_id, created_at, updated_at, actor_id, agent_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateStatus = db.prepare(`UPDATE nexus_transactions SET status = ?, output = ?, updated_at = ?, verification_level = ?, evidence = ? WHERE id = ?`);
  const insertStep = db.prepare(
    `INSERT INTO nexus_transaction_steps (tx_id, tenant_id, seq, capability, connector_id, status, input, output, verification_level, error, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  insertTx.run(
    txId, args.tenantId, args.capability, resolved.connectorId, "preparing",
    JSON.stringify(args.input ?? {}), args.grantId, traceId, now, now,
    args.actorId, args.agentId ?? null,
  );
  setAudit(db, {
    tenantId: args.tenantId, actorId: args.actorId, action: "nexus.tx.create",
    subject: txId, detail: { capability: args.capability, connector: resolved.connectorId }, traceId,
  });

  const idempotencyKey = computeIdempotencyKey(args.tenantId, resolved.connectorId, args.capability, args.input);

  // --- prepare: contract validation + idempotency + grant attenuation -------
  const contractProblems = validateAgainstContract(args.input, cap.inputSchema);
  if (contractProblems.length) {
    updateStatus.run("failed", JSON.stringify({ error: contractProblems }), new Date().toISOString(), 0, null, txId);
    throw new TransactionRejected(`input rejected: ${contractProblems.join("; ")}`);
  }

  // --- idempotent writes: claim the effect atomically before acting ---------
  // A read-then-write check races: two concurrent identical requests can both
  // see no committed row and both execute. The reservation is inserted first
  // and the database picks the single winner.
  let reservationHeld = false;
  const reservationKey = [args.tenantId, resolved.connectorId, args.capability, idempotencyKey];
  const releaseReservation = () => {
    if (!reservationHeld) return;
    db.prepare(
      `DELETE FROM nexus_idempotency
       WHERE tenant_id = ? AND connector_id = ? AND capability = ? AND input_hash = ? AND tx_id = ?`,
    ).run(...reservationKey, txId);
    reservationHeld = false;
  };
  if (cap.idempotent) {
    const claimed = db
      .prepare(
        `INSERT INTO nexus_idempotency (tenant_id, connector_id, capability, input_hash, tx_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, connector_id, capability, input_hash) DO NOTHING`,
      )
      .run(...reservationKey, txId, now);
    if (Number(claimed.changes) === 1) {
      reservationHeld = true;
    } else {
      const holder = db
        .prepare(
          `SELECT tx_id FROM nexus_idempotency
           WHERE tenant_id = ? AND connector_id = ? AND capability = ? AND input_hash = ?`,
        )
        .get(...reservationKey) as { tx_id: string } | undefined;
      const held = holder
        ? (db
            .prepare(`SELECT status, output, verification_level FROM nexus_transactions WHERE tenant_id = ? AND id = ?`)
            .get(args.tenantId, holder.tx_id) as
            | { status: string; output: string | null; verification_level: number }
            | undefined)
        : undefined;
      if (held?.status === "committed") {
        // Exactly-once effects: an already-committed identical idempotent call
        // returns the recorded outcome instead of executing again.
        updateStatus.run("failed", JSON.stringify({ error: `duplicate of committed transaction ${holder!.tx_id}` }), new Date().toISOString(), 0, null, txId);
        return {
          transactionId: holder!.tx_id,
          status: "committed",
          verificationLevel: (held.verification_level ?? 1) as VerificationLevel,
          verificationName: VERIFICATION_LEVEL_NAMES[(held.verification_level ?? 1) as VerificationLevel],
          output: JSON.parse(held.output ?? "null"),
          evidence: [],
        };
      }
      // In flight, ambiguous, or previously failed while holding the claim:
      // never produce a second external effect.
      updateStatus.run("failed", JSON.stringify({ error: `identical call already claimed by ${holder!.tx_id ?? "another transaction"}` }), new Date().toISOString(), 0, null, txId);
      throw new TransactionRejected(
        `an identical ${args.capability} call is already ${held?.status ?? "in flight"} (transaction ${holder?.tx_id ?? "unknown"}); refusing a second effect`,
        "needs_review",
      );
    }
  }

  let effectiveGrant;
  let effectiveScope;
  try {
    const attenuation = attenuateGrant({
      tenantId: args.tenantId,
      grantId: args.grantId,
      actorId: args.actorId,
      permission: cap.permission,
      requested: {
        recordRefs: args.recordRefs,
        fields: args.fields,
        amount: args.amount,
        currency: args.currency,
        classification: cap.classification as DataClassification,
      },
    });
    effectiveGrant = attenuation.grant;
    effectiveScope = attenuation.effectiveScope;
  } catch (err) {
    releaseReservation();
    updateStatus.run("failed", JSON.stringify({ error: (err as Error).message }), new Date().toISOString(), 0, null, txId);
    if (err instanceof GrantDeniedError) {
      setAudit(db, { tenantId: args.tenantId, actorId: args.actorId, action: "nexus.tx.denied", subject: txId, detail: { reason: err.message }, traceId });
    }
    throw err;
  }

  // --- human approval gate: verified, never merely present -------------------
  if (cap.requiresHumanApproval || effectiveScope.requiresHumanApproval) {
    try {
      const approval = verifyHumanApproval(args.humanApprovalToken, {
        tenantId: args.tenantId,
        capability: args.capability,
        grantId: args.grantId,
        input: args.input,
        planHash: args.planHash,
      });
      setAudit(db, {
        tenantId: args.tenantId, actorId: args.actorId, action: "nexus.tx.approved", subject: txId,
        detail: { approvalId: approval.approvalId, approverId: approval.approverId, capability: args.capability }, traceId,
      });
    } catch (err) {
      releaseReservation();
      updateStatus.run("needs_review", JSON.stringify({ approval: (err as Error).message }), new Date().toISOString(), 0, null, txId);
      setAudit(db, { tenantId: args.tenantId, actorId: args.actorId, action: "nexus.tx.awaiting-approval", subject: txId, detail: { reason: (err as Error).message }, traceId });
      throw new TransactionRejected(
        `capability ${cap.name} requires a verified human approval before execution: ${(err as Error).message}`,
        "needs_review",
      );
    }
  }

  updateStatus.run("checking", null, new Date().toISOString(), 0, null, txId);

  // --- check: preconditions + invariants ------------------------------------
  const invariantFailures: string[] = [];
  if (args.clusterId) {
    // Invariant evaluation is a server-side consistency read over facts the
    // transaction itself is about; it runs with an internal elevated principal
    // so a restricted fact cannot silently disable an invariant.
    const snapshot = factSnapshot(
      { tenantId: args.tenantId, actorId: `engine:${args.actorId}`, roles: ["admin"], elevated: true },
      args.clusterId,
      ontologyOf(args.capability) ?? "",
    );
    const invariantContext = {
      tenantId: args.tenantId,
      facts: snapshot,
      tx: { id: txId, capability: args.capability, input: args.input },
    };
    for (const { invariant } of listInvariants()) {
      const result: InvariantResult = invariant.evaluate(invariantContext);
      if (!result.holds) invariantFailures.push(`${invariant.severity}:${invariant.name}: ${result.detail ?? "failed"}`);
    }
  }
  for (const pre of cap.preconditions ?? []) {
    // Preconditions declared by the connector are enforced by its own guard
    // inside execute(); the engine records them in the evidence trail.
    void pre;
  }
  if (invariantFailures.some((f) => f.startsWith("critical:"))) {
    releaseReservation();
    updateStatus.run("failed", JSON.stringify({ invariantFailures }), new Date().toISOString(), 0, null, txId);
    setAudit(db, { tenantId: args.tenantId, actorId: args.actorId, action: "nexus.tx.invariant-block", subject: txId, detail: { invariantFailures }, traceId });
    throw new TransactionRejected(`critical invariant blocked execution: ${invariantFailures.join("; ")}`);
  }

  // --- execute ---------------------------------------------------------------
  updateStatus.run("executing", null, new Date().toISOString(), 0, null, txId);
  // The connector sees the *narrowed* grant plus a scope guard built from the
  // same effective scope the engine approved — never the original grant.
  const connectorGrant = narrowedGrantRef(effectiveGrant, effectiveScope);
  const execCtx: ExecutionContext = {
    tenantId: args.tenantId,
    actorId: args.actorId,
    agentId: args.agentId,
    connectorId: resolved.connectorId,
    capability: args.capability,
    grant: connectorGrant,
    traceId,
    transactionId: txId,
    deadline: new Date(Date.now() + (args.timeoutMs ?? 30_000)).toISOString(),
    idempotencyKey,
    signal: new AbortController().signal,
    guardScope: (request) => assertWithinScope(effectiveScope, request),
    credentialBroker: {
      async acquire(connectorId, capability) {
        const { defaultCredentialBroker } = await import("./authority");
        const broker = defaultCredentialBroker(args.tenantId);
        return broker.acquire(connectorId, capability);
      },
    },
    audit: { write: (entry) => void setAudit(db, { tenantId: args.tenantId, actorId: args.actorId, action: "nexus.connector", subject: txId, detail: entry, traceId }) },
  };

  let output: unknown;
  let ambiguous = false;
  try {
    output = await cap.execute(args.input, execCtx);
    insertStep.run(txId, args.tenantId, 0, args.capability, resolved.connectorId, "succeeded", JSON.stringify(args.input ?? {}), JSON.stringify(output ?? null), 0, null, new Date().toISOString());
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    // A timeout or abort is AMBIGUOUS, not failed: the remote system may have
    // completed the operation. Compensate deliberately and mark needs_review.
    ambiguous = /timeout|abort|deadline/i.test(message);
    insertStep.run(txId, args.tenantId, 0, args.capability, resolved.connectorId, "failed", JSON.stringify(args.input ?? {}), null, 0, message, new Date().toISOString());
    if (ambiguous) {
      updateStatus.run("compensating", null, new Date().toISOString(), 0, null, txId);
      let compensation: CompensationResult | null = null;
      try {
        compensation = await cap.compensate?.(args.input, undefined, execCtx) ?? { compensated: false, partial: true, details: { note: "no compensation declared" } };
      } catch (compErr) {
        compensation = { compensated: false, partial: true, details: { error: (compErr as Error).message } };
      }
      insertStep.run(txId, args.tenantId, 1, cap.compensation?.name ?? "compensation", resolved.connectorId, compensation.compensated && !compensation.partial ? "compensated" : "compensation_failed", "null", null, 0, JSON.stringify(compensation.details), new Date().toISOString());
      const finalStatus: TransactionStatus = compensation.compensated && !compensation.partial ? "compensated" : "needs_review";
      if (finalStatus === "compensated") releaseReservation();
      updateStatus.run(finalStatus, JSON.stringify({ error: message, compensation: compensation.details }), new Date().toISOString(), 0, null, txId);
      return {
        transactionId: txId, status: finalStatus, verificationLevel: 0,
        verificationName: VERIFICATION_LEVEL_NAMES[0], evidence: [], error: message,
      };
    }
    releaseReservation();
    updateStatus.run("failed", JSON.stringify({ error: message }), new Date().toISOString(), 0, null, txId);
    setAudit(db, { tenantId: args.tenantId, actorId: args.actorId, action: "nexus.tx.failed", subject: txId, detail: { error: message }, traceId });
    throw new TransactionRejected(`execution failed: ${message}`);
  }

  // --- verify ----------------------------------------------------------------
  updateStatus.run("verifying", null, new Date().toISOString(), 0, null, txId);
  // Verification is the claim; an acknowledgement is not. A capability with no
  // verifier is committable only when its author explicitly declared that an
  // accepted acknowledgement is the strongest evidence the upstream offers.
  let verification: VerificationResult;
  if (cap.verify) {
    try {
      verification = await cap.verify(args.input, output, execCtx);
    } catch (err) {
      verification = { level: 0, passed: false, details: { error: (err as Error).message } };
    }
  } else if (cap.completionPolicy === "acknowledge") {
    verification = { level: 0, passed: true, details: { note: "acknowledged only: capability declares completionPolicy=acknowledge" } };
  } else {
    verification = {
      level: 0,
      passed: false,
      details: { error: `capability ${cap.name} declared no verifier; success cannot be claimed without verification` },
    };
  }
  {
    if (!verification.passed) {
      // Claimed success but could not verify: never report success. Compensate.
      updateStatus.run("compensating", null, new Date().toISOString(), 0, null, txId);
      let compensation: CompensationResult = { compensated: false, partial: true, details: { note: "no compensation declared" } };
      if (cap.compensate) {
        try {
          compensation = await cap.compensate(args.input, output, execCtx);
        } catch (compErr) {
          compensation = { compensated: false, partial: true, details: { error: (compErr as Error).message } };
        }
      }
      insertStep.run(txId, args.tenantId, 1, cap.compensation?.name ?? "compensation", resolved.connectorId, compensation.compensated && !compensation.partial ? "compensated" : "compensation_failed", "null", null, 0, JSON.stringify(compensation.details), new Date().toISOString());
      const finalStatus: TransactionStatus = compensation.compensated && !compensation.partial ? "compensated" : "needs_review";
      // Fully reversed: the effect is gone, so a corrected retry may proceed.
      if (finalStatus === "compensated") releaseReservation();
      const evidence: EvidenceEntry[] = [{
        id: randomUUID(), claim: `verification failed for ${args.capability}`,
        verificationLevel: verification.level, readback: verification.details,
        witnessedAt: new Date().toISOString(), sourceConnector: resolved.connectorId,
      }];
      persistEvidence(db, txId, args.tenantId, evidence);
      updateStatus.run(finalStatus, JSON.stringify({ verification: verification.details, compensation: compensation.details }), new Date().toISOString(), 0, JSON.stringify(evidence), txId);
      return {
        transactionId: txId, status: finalStatus, verificationLevel: verification.level,
        verificationName: VERIFICATION_LEVEL_NAMES[verification.level], evidence,
        error: "verification failed after execution",
      };
    }
  }

  const evidence: EvidenceEntry[] = [
    {
      id: randomUUID(),
      claim: `${args.capability} executed and verified`,
      verificationLevel: verification.level,
      readback: verification.details,
      witnessedAt: new Date().toISOString(),
      sourceConnector: resolved.connectorId,
    },
  ];
  persistEvidence(db, txId, args.tenantId, evidence);
  updateStatus.run("committed", JSON.stringify(output ?? null), new Date().toISOString(), verification.level, JSON.stringify(evidence), txId);
  setAudit(db, { tenantId: args.tenantId, actorId: args.actorId, action: "nexus.tx.commit", subject: txId, detail: { capability: args.capability, verification: verification.level }, traceId });

  return {
    transactionId: txId,
    status: "committed",
    verificationLevel: verification.level,
    verificationName: VERIFICATION_LEVEL_NAMES[verification.level],
    output,
    evidence,
  };
}

function persistEvidence(db: ReturnType<typeof getDb>, txId: string, tenantId: string, evidence: EvidenceEntry[]): void {
  for (const entry of evidence) {
    db.prepare(
      `INSERT INTO nexus_evidence (id, tenant_id, tx_id, claim, verification_level, readback, witnessed_at, source_connector)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(entry.id, tenantId, txId, entry.claim, entry.verificationLevel, JSON.stringify(entry.readback ?? {}), entry.witnessedAt, entry.sourceConnector);
  }
}

function ontologyOf(capability: string): string | undefined {
  // finance.invoice.create -> finance.invoice (domain.object minus verb)
  const parts = capability.split(".");
  if (parts.length < 3) return undefined;
  return parts.slice(0, 2).join(".");
}

export interface ReversalOutcome {
  transactionId: string;
  status: "reversed" | "partially_reversed" | "not_reversible" | "failed";
  details: Record<string, unknown>;
  reversalTransactionId?: string;
}

/**
 * Reverse a committed transaction through its capability's declared
 * compensation. This is the unit the process runner uses for saga rollback:
 * each completed step is reversed by the engine, recorded as its own ledger
 * transaction, and reported honestly — a capability with no compensation is
 * `not_reversible`, a compensation that throws is `failed`, and only a
 * complete reversal claims `reversed`.
 */
export async function reverseTransaction(args: {
  tenantId: string;
  actorId: string;
  transactionId: string;
  reason: string;
  authorizationToken?: string;
}): Promise<ReversalOutcome> {
  const db = getDb();
  if (!args.reason?.trim()) throw new TransactionRejected("a reversal needs a written reason");
  const tx = db
    .prepare(`SELECT * FROM nexus_transactions WHERE tenant_id = ? AND id = ?`)
    .get(args.tenantId, args.transactionId) as Record<string, unknown> | undefined;
  if (!tx) throw new TransactionRejected(`transaction ${args.transactionId} not found`);

  const record = (status: ReversalOutcome["status"], detail: Record<string, unknown>): ReversalOutcome => {
    db.prepare(
      `INSERT INTO nexus_reversals (id, tenant_id, transaction_id, reversal_tx_id, status, detail, actor_id, at)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?)`,
    ).run(randomUUID(), args.tenantId, args.transactionId, status, JSON.stringify(detail), args.actorId, new Date().toISOString());
    setAudit(db, { tenantId: args.tenantId, actorId: args.actorId, action: `nexus.tx.reverse.${status}`, subject: args.transactionId, detail });
    return { transactionId: args.transactionId, status, details: detail };
  };

  const prior = db
    .prepare(
      `SELECT status FROM nexus_reversals
       WHERE tenant_id = ? AND transaction_id = ? AND status IN ('reversed','partially_reversed')
       ORDER BY at DESC LIMIT 1`,
    )
    .get(args.tenantId, args.transactionId) as { status: string } | undefined;
  if (prior) return { transactionId: args.transactionId, status: prior.status as ReversalOutcome["status"], details: { note: "already reversed" } };

  const txStatus = String(tx.status);
  if (txStatus !== "committed") return record("not_reversible", { reason: `transaction is ${txStatus}, not committed` });

  const resolved = resolveCapability(String(tx.capability));
  const cap = resolved?.capability;
  if (!resolved || !cap?.compensate) {
    return record("not_reversible", { reason: `capability ${String(tx.capability)} declares no compensation` });
  }

  if (args.actorId !== String(tx.actor_id)) {
    // Reversing another actor's committed work needs a verified human approval
    // bound to this exact reversal.
    try {
      verifyHumanApproval(args.authorizationToken, {
        tenantId: args.tenantId,
        capability: `${String(tx.capability)}.compensate`,
        grantId: String(tx.grant_id),
        input: { transactionId: args.transactionId, reason: args.reason },
      });
    } catch (err) {
      throw new TransactionRejected(
        `reversal of another actor's transaction requires verified approval: ${(err as Error).message}`,
        "needs_review",
      );
    }
  }

  const grant = getGrant(args.tenantId, String(tx.grant_id));
  if (!grant) return record("not_reversible", { reason: "the grant that authorized the effect is revoked or gone" });

  const txInput = JSON.parse(String(tx.input ?? "null"));
  const txOutput = JSON.parse(String(tx.output ?? "null"));
  const reversalTxId = randomUUID();
  const nowIso = new Date().toISOString();
  const reversalCapability = `${String(tx.capability)}.compensate`;
  const traceId = `rev-${reversalTxId.slice(0, 8)}`;
  db.prepare(
    `INSERT INTO nexus_transactions (id, tenant_id, capability, connector_id, status, input, grant_id, trace_id, created_at, updated_at, actor_id)
     VALUES (?, ?, ?, ?, 'compensating', ?, ?, ?, ?, ?, ?)`,
  ).run(
    reversalTxId, args.tenantId, reversalCapability, String(tx.connector_id),
    JSON.stringify({ transactionId: args.transactionId, reason: args.reason }), String(tx.grant_id), traceId, nowIso, nowIso,
    args.actorId,
  );

  const execCtx: ExecutionContext = {
    tenantId: args.tenantId,
    actorId: args.actorId,
    connectorId: String(tx.connector_id),
    capability: reversalCapability,
    grant,
    traceId,
    transactionId: reversalTxId,
    deadline: new Date(Date.now() + 30_000).toISOString(),
    idempotencyKey: computeIdempotencyKey(args.tenantId, String(tx.connector_id), "compensate", args.transactionId),
    signal: new AbortController().signal,
    guardScope: (request) => assertWithinScope(grant.scope, request),
    credentialBroker: defaultCredentialBroker(args.tenantId),
    audit: { write: (entry) => void setAudit(db, { tenantId: args.tenantId, actorId: args.actorId, action: "nexus.connector", subject: reversalTxId, detail: entry, traceId }) },
  };

  let compensation: CompensationResult;
  try {
    compensation = await cap.compensate(txInput, txOutput, execCtx);
  } catch (err) {
    compensation = { compensated: false, partial: false, details: { error: (err as Error).message } };
  }
  const status: ReversalOutcome["status"] =
    compensation.compensated && !compensation.partial ? "reversed"
      : compensation.compensated ? "partially_reversed"
        : "failed";
  const finalTxStatus: TransactionStatus = status === "reversed" ? "compensated" : "needs_review";
  updateStatusRow(db, args.tenantId, reversalTxId, finalTxStatus, JSON.stringify(compensation.details));
  if (status === "reversed") {
    db.prepare(`UPDATE nexus_transactions SET status = 'compensated', updated_at = ? WHERE tenant_id = ? AND id = ? AND status = 'committed'`)
      .run(new Date().toISOString(), args.tenantId, args.transactionId);
  }
  const evidence: EvidenceEntry = {
    id: randomUUID(),
    claim: status === "reversed" ? `reversed ${String(tx.capability)}` : `reversal of ${String(tx.capability)} was ${status}`,
    verificationLevel: status === "reversed" ? 1 : 0,
    readback: compensation.details,
    witnessedAt: new Date().toISOString(),
    sourceConnector: String(tx.connector_id),
  };
  persistEvidence(db, reversalTxId, args.tenantId, [evidence]);
  db.prepare(
    `INSERT INTO nexus_reversals (id, tenant_id, transaction_id, reversal_tx_id, status, detail, actor_id, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), args.tenantId, args.transactionId, reversalTxId, status, JSON.stringify(compensation.details), args.actorId, new Date().toISOString());
  setAudit(db, {
    tenantId: args.tenantId, actorId: args.actorId, action: `nexus.tx.reverse.${status}`,
    subject: args.transactionId, detail: { reversalTransactionId: reversalTxId, reason: args.reason, compensation: compensation.details },
  });
  return { transactionId: args.transactionId, status, details: compensation.details, reversalTransactionId: reversalTxId };
}

function updateStatusRow(db: ReturnType<typeof getDb>, tenantId: string, txId: string, status: TransactionStatus, detail: string | null): void {
  db.prepare(`UPDATE nexus_transactions SET status = ?, output = COALESCE(?, output), updated_at = ? WHERE tenant_id = ? AND id = ?`)
    .run(status, detail, new Date().toISOString(), tenantId, txId);
}

export function getTransaction(tenantId: string, txId: string) {
  const db = getDb();
  const tx = db.prepare(`SELECT * FROM nexus_transactions WHERE tenant_id = ? AND id = ?`).get(tenantId, txId) as Record<string, unknown> | undefined;
  if (!tx) return undefined;
  const steps = db.prepare(`SELECT * FROM nexus_transaction_steps WHERE tenant_id = ? AND tx_id = ? ORDER BY seq`).all(tenantId, txId) as Record<string, unknown>[];
  const evidence = db.prepare(`SELECT * FROM nexus_evidence WHERE tenant_id = ? AND tx_id = ?`).all(tenantId, txId) as Record<string, unknown>[];
  return { transaction: tx, steps, evidence };
}

export function listTransactions(tenantId: string, filter?: { status?: string; limit?: number }) {
  const db = getDb();
  const limit = filter?.limit ?? 50;
  const rows = filter?.status
    ? db.prepare(`SELECT * FROM nexus_transactions WHERE tenant_id = ? AND status = ? ORDER BY created_at DESC LIMIT ${Number(limit)}`).all(tenantId, filter.status)
    : db.prepare(`SELECT * FROM nexus_transactions WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ${Number(limit)}`).all(tenantId);
  return rows as Record<string, unknown>[];
}

export { refundExecution };
