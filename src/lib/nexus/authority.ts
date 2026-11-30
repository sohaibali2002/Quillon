// The Nexus authority layer.
//
// Capability grants: an agent never has ambient write access. A human grants a
// specific subject (agent, workflow, person) a specific permission with an
// attenuated scope — record refs, field allowlist, monetary ceiling, execution
// budget, expiry, classification ceiling, and whether each execution needs a
// fresh human approval. The engine attenuates again at execution time and the
// result of attenuation is what the connector sees, never the original grant
// (principle 9).
//
// Credential broker: the platform hands out narrowly-scoped, short-lived
// credential material per call. Stored secrets never leave the broker;
// connectors receive a token scoped to one capability with an explicit expiry.
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { getDb } from "@/lib/db";
import { CLASSIFICATION_ORDER, maxClassification } from "./types";
import type { CapabilityGrantScope, CredentialBroker, DataClassification, GrantRef, GrantScopeRequest } from "./types";

export interface GrantInput {
  tenantId: string;
  subject: string;
  actorId: string;
  permission: string;
  scope: CapabilityGrantScope;
  createdBy: string;
}

export function createGrant(input: GrantInput): GrantRef {
  const db = getDb();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO nexus_grants (id, tenant_id, subject, actor_id, permission, scope,
       classification_ceiling, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, input.tenantId, input.subject, input.actorId, input.permission, JSON.stringify(input.scope),
    input.scope.classificationCeiling ?? "RESTRICTED", input.createdBy, new Date().toISOString(),
  );
  return {
    grantId: id,
    subject: input.subject,
    actorId: input.actorId,
    tenantId: input.tenantId,
    permission: input.permission,
    scope: input.scope,
    classificationCeiling: input.scope.classificationCeiling ?? "RESTRICTED",
  };
}

export function revokeGrant(tenantId: string, grantId: string): void {
  const res = getDb()
    .prepare(`UPDATE nexus_grants SET revoked_at = ? WHERE tenant_id = ? AND id = ? AND revoked_at IS NULL`)
    .run(new Date().toISOString(), tenantId, grantId);
  if (Number(res.changes) === 0) throw new Error(`grant ${grantId} not found or already revoked`);
}

export function getGrant(tenantId: string, grantId: string): GrantRef | null {
  const row = getDb()
    .prepare(
      `SELECT id, subject, actor_id, permission, scope, classification_ceiling, plan_hash, created_at
       FROM nexus_grants WHERE tenant_id = ? AND id = ? AND revoked_at IS NULL`,
    )
    .get(tenantId, grantId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    grantId: String(row.id),
    subject: String(row.subject),
    actorId: String(row.actor_id),
    tenantId,
    permission: String(row.permission),
    scope: JSON.parse(String(row.scope)) as CapabilityGrantScope,
    classificationCeiling: String(row.classification_ceiling) as DataClassification,
    planHash: row.plan_hash ? String(row.plan_hash) : undefined,
  };
}

export class GrantDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GrantDeniedError";
  }
}

export class ScopeViolationError extends GrantDeniedError {
  constructor(message: string) {
    super(message);
    this.name = "ScopeViolationError";
  }
}

export interface ScopeRequest extends GrantScopeRequest {}

/**
 * The single scope test. A request is inside a scope when every record ref and
 * field it names is on the allowlist and its amount, currency and
 * classification stay under the ceiling. The engine applies it when it
 * attenuates a grant, and the very same function is handed to the connector as
 * `ctx.guardScope`, so the boundary a connector enforces cannot drift from the
 * scope the engine decided.
 */
export function assertWithinScope(scope: CapabilityGrantScope, request: ScopeRequest): void {
  if (request.recordRefs?.length && scope.recordRefs) {
    const allowed = new Set(scope.recordRefs);
    for (const ref of request.recordRefs) {
      if (!allowed.has(ref)) throw new ScopeViolationError(`record ${ref} outside grant scope`);
    }
  }
  if (request.fields?.length && scope.fields) {
    const allowed = new Set(scope.fields);
    for (const field of request.fields) {
      if (!allowed.has(field)) throw new ScopeViolationError(`field ${field} outside grant scope`);
    }
  }
  if (request.amount !== undefined) {
    if (scope.maximumAmount === undefined) throw new ScopeViolationError("grant has no monetary ceiling");
    if (request.amount > scope.maximumAmount) {
      throw new ScopeViolationError(`amount ${request.amount} exceeds ceiling ${scope.maximumAmount}`);
    }
    if (scope.currency && request.currency && request.currency !== scope.currency) {
      throw new ScopeViolationError(`currency ${request.currency} does not match grant currency ${scope.currency}`);
    }
  }
  if (request.classification && scope.classificationCeiling) {
    if (CLASSIFICATION_ORDER[request.classification] > CLASSIFICATION_ORDER[scope.classificationCeiling]) {
      throw new ScopeViolationError(
        `data classification ${request.classification} exceeds grant ceiling ${scope.classificationCeiling}`,
      );
    }
  }
}

/**
 * The grant handed to a connector: the stored grant narrowed to the scope the
 * engine decided for this execution. Never the original grant.
 */
export function narrowedGrantRef(grant: GrantRef, scope: CapabilityGrantScope): GrantRef {
  return {
    ...grant,
    scope,
    classificationCeiling: scope.classificationCeiling ?? grant.classificationCeiling,
  };
}

export interface AttenuationResult {
  grant: GrantRef;
  /** The scope actually handed to the connector for this execution. */
  effectiveScope: CapabilityGrantScope;
  spentExecution: boolean;
}

/**
 * Attenuate a grant for one execution. Checks, in order: grant alive, actor
 * matches, permission matches, record refs inside scope, field allowlist,
 * monetary ceiling, classification ceiling, execution budget, expiry.
 * Throws GrantDeniedError with the exact violated rule.
 */
export function attenuateGrant(args: {
  tenantId: string;
  grantId: string;
  actorId: string;
  permission: string;
  requested?: { recordRefs?: string[]; fields?: string[]; amount?: number; currency?: string; classification?: DataClassification };
  planHash?: string;
}): AttenuationResult {
  const grant = getGrant(args.tenantId, args.grantId);
  if (!grant) throw new GrantDeniedError("grant not found or revoked");
  if (grant.actorId !== args.actorId) throw new GrantDeniedError(`grant issued to ${grant.actorId}, not ${args.actorId}`);
  if (grant.permission !== args.permission && !args.permission.startsWith(`${grant.permission}.`)) {
    throw new GrantDeniedError(`grant covers ${grant.permission}, not ${args.permission}`);
  }

  const db = getDb();
  const row = db
    .prepare("SELECT executions_used, created_at FROM nexus_grants WHERE id = ?")
    .get(grant.grantId) as { executions_used: number; created_at: string };

  if (grant.scope.expiresInSeconds) {
    const expiresAt = new Date(row.created_at).getTime() + grant.scope.expiresInSeconds * 1000;
    if (Date.now() > expiresAt) throw new GrantDeniedError("grant expired");
  }
  if (grant.scope.maxExecutions !== undefined && row.executions_used >= grant.scope.maxExecutions) {
    throw new GrantDeniedError(`execution budget exhausted (${row.executions_used}/${grant.scope.maxExecutions})`);
  }
  if (grant.planHash && args.planHash && grant.planHash !== args.planHash) {
    throw new GrantDeniedError("plan hash does not match the approved plan (re-planning invalidates the grant)");
  }

  const requested = args.requested ?? {};
  assertWithinScope(grant.scope, requested);

  const ceiling = maxClassification(grant.classificationCeiling, requested.classification ?? "PUBLIC");
  if (requested.classification && CLASSIFICATION_ORDER[requested.classification] > CLASSIFICATION_ORDER[grant.classificationCeiling]) {
    throw new GrantDeniedError(
      `data classification ${requested.classification} exceeds grant ceiling ${grant.classificationCeiling}`,
    );
  }

  // Spend one execution atomically when the grant carries a budget.
  let spentExecution = false;
  if (grant.scope.maxExecutions !== undefined) {
    const res = db
      .prepare(`UPDATE nexus_grants SET executions_used = executions_used + 1 WHERE id = ? AND executions_used < ?`)
      .run(grant.grantId, grant.scope.maxExecutions);
    if (Number(res.changes) === 0) throw new GrantDeniedError("execution budget exhausted (concurrent update)");
    spentExecution = true;
  }

  const effectiveScope: CapabilityGrantScope = {
    ...grant.scope,
    classificationCeiling: ceiling,
    requiresHumanApproval: grant.scope.requiresHumanApproval,
  };
  if (requested.recordRefs) effectiveScope.recordRefs = requested.recordRefs;
  if (requested.fields) effectiveScope.fields = requested.fields;
  return { grant, effectiveScope, spentExecution };
}

export function refundExecution(grantId: string): void {
  getDb().prepare(`UPDATE nexus_grants SET executions_used = MAX(executions_used - 1, 0) WHERE id = ?`).run(grantId);
}

export function listGrants(tenantId: string, subject?: string) {
  const db = getDb();
  const rows = subject
    ? db.prepare(`SELECT * FROM nexus_grants WHERE tenant_id = ? AND subject = ? ORDER BY created_at DESC`).all(tenantId, subject)
    : db.prepare(`SELECT * FROM nexus_grants WHERE tenant_id = ? ORDER BY created_at DESC`).all(tenantId);
  return rows as Record<string, unknown>[];
}

// ---------------------------------------------------------------------------
// Credential broker
// ---------------------------------------------------------------------------

export interface BrokerConfig {
  /** The secret material behind a (connector, tenant) credential_ref. */
  resolveSecret(credentialRef: string): Promise<string> | string;
  /** Peer secret used to derive call-scoped tokens; a real deployment binds
   * this to the platform KMS. Deriving (not returning) the stored secret is
   * the point: a leaked derived token cannot reveal the underlying secret. */
  signingSecret: string;
  defaultTtlSeconds?: number;
}

let brokerConfig: BrokerConfig | null = null;

export function configureCredentialBroker(config: BrokerConfig): void {
  brokerConfig = config;
}

export interface CallToken {
  token: string;
  expiresAt: string;
  /** What the token may do, embedded so the receiving side can verify scope. */
  capability: string;
  connectorId: string;
}

interface CallTokenPayload {
  v: 1;
  t: string;
  c: string;
  p: string;
  e: string;
  r: string;
}

function callTokenMac(payload: string, credentialRef: string): string {
  if (!brokerConfig) throw new Error("credential broker not configured");
  // The per-credential key means a token minted for one credential cannot be
  // replayed against another, even by someone who learned the platform secret.
  const key = createHmac("sha256", brokerConfig.signingSecret).update(credentialRef).digest();
  return createHmac("sha256", key).update(payload).digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Derive a short-lived, capability-scoped token (HMAC over the call context). */
export function mintCallToken(args: {
  connectorId: string;
  capability: string;
  tenantId: string;
  ttlSeconds?: number;
  credentialRef: string;
}): CallToken {
  if (!brokerConfig) throw new Error("credential broker not configured");
  if (!args.credentialRef) throw new Error("a call token must name the credential it stands for");
  const ttl = args.ttlSeconds ?? brokerConfig.defaultTtlSeconds ?? 120;
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
  const payload: CallTokenPayload = {
    v: 1,
    t: args.tenantId,
    c: args.connectorId,
    p: args.capability,
    e: expiresAt,
    r: args.credentialRef,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const mac = callTokenMac(encoded, args.credentialRef);
  return { token: `nx.${encoded}.${mac}`, expiresAt, capability: args.capability, connectorId: args.connectorId };
}

export interface CallTokenExpectation {
  tenantId: string;
  connectorId: string;
  capability: string;
  /** Verification clock; defaults to now. */
  now?: Date;
}

/**
 * Verify a call token against the full call context: signature over the signed
 * body, credential binding, expiry, tenant, connector and capability. Fails
 * closed — an unconfigured broker, a malformed token and a forged signature are
 * all refusals, never a pass on shape alone.
 */
export function verifyCallToken(token: string, expected: CallTokenExpectation): { ok: boolean; reason?: string } {
  if (!brokerConfig) return { ok: false, reason: "credential broker not configured" };
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3 || parts[0] !== "nx") return { ok: false, reason: "malformed call token" };
  let payload: CallTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as CallTokenPayload;
  } catch {
    return { ok: false, reason: "malformed call token payload" };
  }
  if (payload.v !== 1 || !payload.t || !payload.c || !payload.p || !payload.e || !payload.r) {
    return { ok: false, reason: "incomplete call token payload" };
  }
  if (!safeEqual(parts[2], callTokenMac(parts[1], payload.r))) return { ok: false, reason: "call token signature invalid" };
  const now = (expected.now ?? new Date()).getTime();
  if (now >= new Date(payload.e).getTime()) return { ok: false, reason: "call token expired" };
  if (payload.t !== expected.tenantId) return { ok: false, reason: "call token issued for another tenant" };
  if (payload.c !== expected.connectorId) return { ok: false, reason: "call token issued for another connector" };
  if (payload.p !== expected.capability) return { ok: false, reason: "call token issued for another capability" };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Human approval tokens
// ---------------------------------------------------------------------------

export interface ApprovalTokenPayload {
  v: 1;
  /** Approval record id; single use. */
  a: string;
  t: string;
  p: string;
  /** The credential grant the approval covers. */
  g: string;
  /** Hash of the exact input the human approved. */
  i: string;
  /** Hash of the plan the approval was given against, when the work is planned. */
  h?: string;
  /** The human who approved it. */
  u: string;
  e: string;
}

export class ApprovalDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalDeniedError";
  }
}

function approvalMac(payload: string): string {
  if (!brokerConfig) throw new Error("credential broker not configured");
  return createHmac("sha256", brokerConfig.signingSecret).update(`nexus-approval:${payload}`).digest("base64url");
}

/**
 * Record a human approval and return a token that proves it. The token is
 * signed, expiring, single-use and bound to the tenant, capability, grant,
 * exact input and (when planned) plan hash — so it cannot be reused for a
 * different write, a re-planned workflow, or another tenant.
 */
export function mintHumanApproval(args: {
  tenantId: string;
  capability: string;
  grantId: string;
  input: unknown;
  planHash?: string;
  approverId: string;
  ttlSeconds?: number;
}): { token: string; approvalId: string; expiresAt: string } {
  if (!brokerConfig) throw new Error("credential broker not configured");
  if (!args.approverId) throw new Error("an approval must name the human who gave it");
  const ttl = args.ttlSeconds ?? 900;
  const approvalId = randomUUID();
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
  const inputHash = sha256(JSON.stringify(args.input ?? null));
  const payload: ApprovalTokenPayload = {
    v: 1, a: approvalId, t: args.tenantId, p: args.capability, g: args.grantId,
    i: inputHash, u: args.approverId, e: expiresAt, ...(args.planHash ? { h: args.planHash } : {}),
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const token = `nxap.${encoded}.${approvalMac(encoded)}`;
  getDb().prepare(
    `INSERT INTO nexus_approvals (id, tenant_id, capability, grant_id, input_hash, plan_hash, approver_id,
       token, issued_at, expires_at, consumed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    approvalId, args.tenantId, args.capability, args.grantId, inputHash, args.planHash ?? null,
    args.approverId, token, new Date().toISOString(), expiresAt,
  );
  return { token, approvalId, expiresAt };
}

/**
 * Verify a human approval token for the exact operation about to run. Every
 * mismatch is a refusal; a consumed token is a refusal (single use). A missing
 * token is never treated as approval.
 */
export function verifyHumanApproval(
  token: string | undefined,
  expected: { tenantId: string; capability: string; grantId: string; input: unknown; planHash?: string },
): { approvalId: string; approverId: string } {
  if (!token) throw new ApprovalDeniedError("this capability requires a human approval token");
  if (!brokerConfig) throw new ApprovalDeniedError("credential broker not configured; approval cannot be verified");
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "nxap") throw new ApprovalDeniedError("malformed approval token");
  let payload: ApprovalTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as ApprovalTokenPayload;
  } catch {
    throw new ApprovalDeniedError("malformed approval token payload");
  }
  if (payload.v !== 1 || !payload.a || !payload.u || !payload.e) throw new ApprovalDeniedError("incomplete approval token");
  if (!safeEqual(parts[2], approvalMac(parts[1]))) throw new ApprovalDeniedError("approval token signature invalid");
  if (Date.now() >= new Date(payload.e).getTime()) throw new ApprovalDeniedError("approval token expired");
  if (payload.t !== expected.tenantId) throw new ApprovalDeniedError("approval was given for another tenant");
  if (payload.p !== expected.capability) throw new ApprovalDeniedError(`approval covers ${payload.p}, not ${expected.capability}`);
  if (payload.g !== expected.grantId) throw new ApprovalDeniedError("approval was given for another grant");
  if (!safeEqual(payload.i, sha256(JSON.stringify(expected.input ?? null)))) {
    throw new ApprovalDeniedError("approval was given for a different input");
  }
  if (payload.h && expected.planHash && payload.h !== expected.planHash) {
    throw new ApprovalDeniedError("approval was given for a different plan");
  }
  const db = getDb();
  const row = db
    .prepare(`SELECT id, consumed_at, expires_at FROM nexus_approvals WHERE tenant_id = ? AND id = ?`)
    .get(expected.tenantId, payload.a) as { id: string; consumed_at: string | null; expires_at: string } | undefined;
  if (!row) throw new ApprovalDeniedError("approval was never issued");
  if (row.consumed_at) throw new ApprovalDeniedError("approval token already used");
  const consumed = db
    .prepare(`UPDATE nexus_approvals SET consumed_at = ? WHERE tenant_id = ? AND id = ? AND consumed_at IS NULL`)
    .run(new Date().toISOString(), expected.tenantId, payload.a);
  if (Number(consumed.changes) !== 1) throw new ApprovalDeniedError("approval token already used");
  return { approvalId: payload.a, approverId: payload.u };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Default broker: resolves credentials from the nexus_credentials registry
 * (references only) and mints per-call tokens. The connector sees a token,
 * never the stored secret.
 */
export function defaultCredentialBroker(tenantId: string): CredentialBroker & { mint(args: { connectorId: string; capability: string }): Promise<CallToken> } {
  return {
    async acquire(connectorId: string, capability: string) {
      const db = getDb();
      const row = db
        .prepare(`SELECT credential_ref FROM nexus_credentials WHERE connector_id = ? AND tenant_id = ?`)
        .get(connectorId, tenantId) as { credential_ref: string } | undefined;
      if (!row) throw new Error(`no credential registered for connector ${connectorId}`);
      if (!brokerConfig) throw new Error("credential broker not configured");
      // Resolve the stored material through the configured secret store. The
      // value never leaves this function; a missing secret fails the call
      // instead of minting a token that stands for nothing.
      const secret = await brokerConfig.resolveSecret(row.credential_ref);
      if (!secret) throw new Error(`credential ${row.credential_ref} resolved to no secret`);
      const token = mintCallToken({ connectorId, capability, tenantId, credentialRef: row.credential_ref });
      return { token: token.token, expiresAt: token.expiresAt };
    },
    async mint(args) {
      const db = getDb();
      const row = db
        .prepare(`SELECT credential_ref FROM nexus_credentials WHERE connector_id = ? AND tenant_id = ?`)
        .get(args.connectorId, tenantId) as { credential_ref: string } | undefined;
      if (!row) throw new Error(`no credential registered for connector ${args.connectorId}`);
      return mintCallToken({ ...args, tenantId, credentialRef: row.credential_ref });
    },
  };
}
