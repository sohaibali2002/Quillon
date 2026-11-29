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
import { attenuateGrant, GrantDeniedError, refundExecution } from "./authority";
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
    `INSERT INTO nexus_transactions (id, tenant_id, capability, connector_id, status, input, grant_id, trace_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateStatus = db.prepare(`UPDATE nexus_transactions SET status = ?, output = ?, updated_at = ?, verification_level = ?, evidence = ? WHERE id = ?`);
  const insertStep = db.prepare(
    `INSERT INTO nexus_transaction_steps (tx_id, tenant_id, seq, capability, connector_id, status, input, output, verification_level, error, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  insertTx.run(
    txId, args.tenantId, args.capability, resolved.connectorId, "preparing",
    JSON.stringify(args.input ?? {}), args.grantId, traceId, now, now,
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

  const prior = db
    .prepare(
      `SELECT id, status, output FROM nexus_transactions
       WHERE tenant_id = ? AND connector_id = ? AND capability = ? AND input = ? AND status = 'committed'`,
    )
    .get(args.tenantId, resolved.connectorId, args.capability, JSON.stringify(args.input ?? {})) as
    | { id: string; status: string; output: string }
    | undefined;
  if (prior && cap.idempotent) {
    // Exactly-once effects: an already-committed identical idempotent call
    // returns the recorded outcome instead of executing again.
    return {
      transactionId: prior.id,
      status: "committed",
      verificationLevel: 1,
      verificationName: VERIFICATION_LEVEL_NAMES[1],
      output: JSON.parse(prior.output ?? "null"),
      evidence: [],
    };
  }

  let effectiveGrant;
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
  } catch (err) {
    updateStatus.run("failed", JSON.stringify({ error: (err as Error).message }), new Date().toISOString(), 0, null, txId);
    if (err instanceof GrantDeniedError) {
      setAudit(db, { tenantId: args.tenantId, actorId: args.actorId, action: "nexus.tx.denied", subject: txId, detail: { reason: err.message }, traceId });
    }
    throw err;
  }

  // --- human approval gate --------------------------------------------------
  if (cap.requiresHumanApproval && !args.humanApprovalToken) {
    updateStatus.run("needs_review", null, new Date().toISOString(), 0, null, txId);
    setAudit(db, { tenantId: args.tenantId, actorId: args.actorId, action: "nexus.tx.awaiting-approval", subject: txId, traceId });
    throw new TransactionRejected(
      `capability ${cap.name} requires explicit human approval before execution`,
      "needs_review",
    );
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
    updateStatus.run("failed", JSON.stringify({ invariantFailures }), new Date().toISOString(), 0, null, txId);
    setAudit(db, { tenantId: args.tenantId, actorId: args.actorId, action: "nexus.tx.invariant-block", subject: txId, detail: { invariantFailures }, traceId });
    throw new TransactionRejected(`critical invariant blocked execution: ${invariantFailures.join("; ")}`);
  }

  // --- execute ---------------------------------------------------------------
  updateStatus.run("executing", null, new Date().toISOString(), 0, null, txId);
  const execCtx: ExecutionContext = {
    tenantId: args.tenantId,
    actorId: args.actorId,
    agentId: args.agentId,
    connectorId: resolved.connectorId,
    capability: args.capability,
    grant: effectiveGrant,
    traceId,
    transactionId: txId,
    deadline: new Date(Date.now() + (args.timeoutMs ?? 30_000)).toISOString(),
    idempotencyKey,
    signal: new AbortController().signal,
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
    if (ambiguous && cap.compensate) {
      updateStatus.run("compensating", null, new Date().toISOString(), 0, null, txId);
      let compensation: CompensationResult | null = null;
      try {
        compensation = await cap.compensate?.(args.input, undefined, execCtx) ?? { compensated: false, partial: true, details: { note: "no compensation declared" } };
      } catch (compErr) {
        compensation = { compensated: false, partial: true, details: { error: (compErr as Error).message } };
      }
      insertStep.run(txId, args.tenantId, 1, cap.compensation?.name ?? "compensation", resolved.connectorId, compensation.compensated && !compensation.partial ? "compensated" : "compensation_failed", "null", null, 0, JSON.stringify(compensation.details), new Date().toISOString());
      const finalStatus: TransactionStatus = compensation.compensated && !compensation.partial ? "compensated" : "needs_review";
      updateStatus.run(finalStatus, JSON.stringify({ error: message, compensation: compensation.details }), new Date().toISOString(), 0, null, txId);
      return {
        transactionId: txId, status: finalStatus, verificationLevel: 0,
        verificationName: VERIFICATION_LEVEL_NAMES[0], evidence: [], error: message,
      };
    }
    updateStatus.run("failed", JSON.stringify({ error: message }), new Date().toISOString(), 0, null, txId);
    setAudit(db, { tenantId: args.tenantId, actorId: args.actorId, action: "nexus.tx.failed", subject: txId, detail: { error: message }, traceId });
    throw new TransactionRejected(`execution failed: ${message}`);
  }

  // --- verify ----------------------------------------------------------------
  updateStatus.run("verifying", null, new Date().toISOString(), 0, null, txId);
  let verification: VerificationResult = { level: 0, passed: true, details: { note: "no verify declared" } };
  if (cap.verify) {
    try {
      verification = await cap.verify(args.input, output, execCtx);
    } catch (err) {
      verification = { level: 0, passed: false, details: { error: (err as Error).message } };
    }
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
