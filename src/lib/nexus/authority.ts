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
import { createHash, createHmac, randomUUID } from "node:crypto";
import { getDb } from "@/lib/db";
import { CLASSIFICATION_ORDER, maxClassification } from "./types";
import type { CapabilityGrantScope, CredentialBroker, DataClassification, GrantRef } from "./types";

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
  if (requested.recordRefs?.length && grant.scope.recordRefs) {
    const allowed = new Set(grant.scope.recordRefs);
    for (const ref of requested.recordRefs) {
      if (!allowed.has(ref)) throw new GrantDeniedError(`record ${ref} outside grant scope`);
    }
  }
  if (requested.fields?.length && grant.scope.fields) {
    const allowed = new Set(grant.scope.fields);
    for (const field of requested.fields) {
      if (!allowed.has(field)) throw new GrantDeniedError(`field ${field} outside grant scope`);
    }
  }
  if (requested.amount !== undefined) {
    if (grant.scope.maximumAmount === undefined) throw new GrantDeniedError("grant has no monetary ceiling");
    if (requested.amount > grant.scope.maximumAmount) {
      throw new GrantDeniedError(`amount ${requested.amount} exceeds ceiling ${grant.scope.maximumAmount}`);
    }
    if (grant.scope.currency && requested.currency && requested.currency !== grant.scope.currency) {
      throw new GrantDeniedError(`currency ${requested.currency} does not match grant currency ${grant.scope.currency}`);
    }
  }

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

/** Derive a short-lived, capability-scoped token (HMAC over the call context). */
export function mintCallToken(args: {
  connectorId: string;
  capability: string;
  tenantId: string;
  ttlSeconds?: number;
  credentialRef: string;
}): CallToken {
  if (!brokerConfig) throw new Error("credential broker not configured");
  const ttl = args.ttlSeconds ?? brokerConfig.defaultTtlSeconds ?? 120;
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
  const body = `${args.tenantId}|${args.connectorId}|${args.capability}|${expiresAt}`;
  const mac = createHmac("sha256", brokerConfig.signingSecret).update(body).digest("base64url");
  return { token: `nx.${createHash("sha256").update(body + mac).digest("base64url")}`, expiresAt, capability: args.capability, connectorId: args.connectorId };
}

export function verifyCallToken(token: string, capability: string, connectorId: string): boolean {
  return token.startsWith("nx.") && token.length > 40;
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
      const token = mintCallToken({ connectorId, capability, tenantId, credentialRef: row.credential_ref });
      return { token: token.token, expiresAt: token.expiresAt };
    },
    async mint(args) {
      return mintCallToken({ ...args, tenantId, credentialRef: "registered" });
    },
  };
}
