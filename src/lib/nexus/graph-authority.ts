// Write authority and record-level access control for the knowledge graph.
//
// The graph is not a free-for-all: a fact carries the access restriction of the
// record it came from, reads are filtered against that restriction for the
// caller's principal, and writes need either a trusted ingestion token (minted
// by an admin for one connector, single use, expiring) or an elevated human
// action with a written reason. Every refused or conflicting write is stored
// with both sides so provenance and conflict history survive.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { getDb } from "@/lib/db";
import { requireSecret } from "@/lib/guard";

export type FactVisibility = "tenant" | "restricted";

/**
 * The access rule a fact was read under in its source system. `readers` lists
 * subjects that may see it: `user:<id>`, `role:<name>` or `system:<connector>`.
 */
export interface FactAcl {
  visibility: FactVisibility;
  readers: string[];
  writers: string[];
  source: "default" | "source-system" | "human";
}

export const TENANT_ACL: FactAcl = { visibility: "tenant", readers: [], writers: [], source: "default" };

export interface GraphReadContext {
  tenantId: string;
  actorId: string;
  roles: string[];
  /** An audited break-glass read; the caller must record why. */
  elevated?: boolean;
}

export interface GraphWriteContext {
  tenantId: string;
  actorId: string;
  roles: string[];
  /** Trusted ingestion (a connector pulling source records) or a human action. */
  authority: "ingestion" | "elevated";
  /** Required for `ingestion`: nxi.<payload>.<signature> from mintIngestionToken. */
  ingestionToken?: string;
  /** Required for `elevated`: the human confirmed the elevated write. */
  confirmed?: boolean;
  reason?: string;
}

export class GraphWriteDeniedError extends Error {
  readonly code: string;
  constructor(message: string, code = "graph_write_denied") {
    super(message);
    this.name = "GraphWriteDeniedError";
    this.code = code;
  }
}

/** Normalize a source system's ACL declaration into the stored shape. */
export function normalizeAcl(input: unknown, connectorId: string): FactAcl {
  if (!input || typeof input !== "object") return TENANT_ACL;
  const raw = input as { visibility?: unknown; readers?: unknown; writers?: unknown };
  const readers = Array.isArray(raw.readers) ? raw.readers.filter((r): r is string => typeof r === "string" && r.length > 0) : [];
  const writers = Array.isArray(raw.writers) ? raw.writers.filter((r): r is string => typeof r === "string" && r.length > 0) : [];
  if (raw.visibility === "tenant") return { ...TENANT_ACL, readers, writers, source: "source-system" };
  // Fail closed: an unrecognised declaration is a restriction, not a licence.
  return {
    visibility: "restricted",
    readers: readers.length > 0 ? readers : [`system:${connectorId}`],
    writers,
    source: "source-system",
  };
}

function subjectMatches(subject: string, ctx: GraphReadContext): boolean {
  if (subject === `user:${ctx.actorId}`) return true;
  if (subject.startsWith("role:") && ctx.roles.includes(subject.slice(5))) return true;
  if (subject === `tenant:${ctx.tenantId}`) return true;
  if (subject.startsWith("system:") && ctx.roles.includes("service")) return true;
  return false;
}

/** Whether this principal may read a fact under the given stored ACL. */
export function canReadFact(acl: FactAcl | null | undefined, ctx: GraphReadContext): boolean {
  if (!acl || acl.visibility === "tenant") return true;
  if (ctx.elevated) return true;
  return acl.readers.some((r) => subjectMatches(r, ctx));
}

export function parseAcl(value: string | null): FactAcl {
  if (!value) return TENANT_ACL;
  try {
    const parsed = JSON.parse(value) as FactAcl;
    if (!parsed || typeof parsed !== "object") return TENANT_ACL;
    return {
      visibility: parsed.visibility === "restricted" ? "restricted" : "tenant",
      readers: Array.isArray(parsed.readers) ? parsed.readers : [],
      writers: Array.isArray(parsed.writers) ? parsed.writers : [],
      source: parsed.source ?? "default",
    };
  } catch {
    // Unparseable ACL is treated as restricted: never widen access by accident.
    return { visibility: "restricted", readers: [], writers: [], source: "source-system" };
  }
}

function graphSecret(): string {
  return requireSecret("QUILLON_GRAPH_SECRET", [process.env.QUILLON_GRAPH_SECRET, "quillon-graph-default"]);
}

function sign(payload: string): string {
  return createHmac("sha256", graphSecret()).update(payload).digest("base64url");
}

interface IngestionPayload {
  jti: string;
  tenant: string;
  connector: string;
  issue: number;
  exp: number;
}

/**
 * Mint a single-use ingestion token for one connector in one tenant. Only an
 * admin can mint one; the token encodes tenant, connector and expiry and is
 * consumed exactly once, so a leaked token cannot be replayed.
 */
export function mintIngestionToken(
  who: { tenant: string; actor: string; roles: string[] },
  connectorId: string,
  options: { ttlMs?: number; now?: Date } = {},
): { token: string; expires_at: string } {
  if (!who.roles.includes("admin")) {
    throw new GraphWriteDeniedError("Only an admin can mint an ingestion token.", "not_admin");
  }
  if (!connectorId?.trim()) throw new GraphWriteDeniedError("An ingestion token names one connector.");
  const now = options.now ?? new Date();
  const payload: IngestionPayload = {
    jti: randomUUID(),
    tenant: who.tenant,
    connector: connectorId.trim(),
    issue: now.getTime(),
    exp: now.getTime() + (options.ttlMs ?? 15 * 60_000),
  };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return { token: `nxi.${body}.${sign(body)}`, expires_at: new Date(payload.exp).toISOString() };
}

function verifyIngestionToken(
  token: string | undefined,
  tenant: string,
  connectorId: string,
  now: Date,
): IngestionPayload {
  const parts = token?.split(".") ?? [];
  if (parts.length !== 3 || parts[0] !== "nxi") {
    throw new GraphWriteDeniedError("A trusted ingestion token is required to write the graph.", "token_required");
  }
  const [, body, signature] = parts;
  const given = Buffer.from(signature);
  const want = Buffer.from(sign(body));
  if (given.length !== want.length || !timingSafeEqual(given, want)) {
    throw new GraphWriteDeniedError("Ingestion token signature does not verify.", "token_invalid");
  }
  let payload: IngestionPayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as IngestionPayload;
  } catch {
    throw new GraphWriteDeniedError("Ingestion token payload is unreadable.", "token_invalid");
  }
  if (payload.tenant !== tenant) {
    throw new GraphWriteDeniedError("Ingestion token belongs to another tenant.", "token_tenant");
  }
  if (payload.connector !== connectorId) {
    throw new GraphWriteDeniedError("Ingestion token is scoped to another connector.", "token_connector");
  }
  if (payload.exp <= now.getTime()) {
    throw new GraphWriteDeniedError("Ingestion token has expired.", "token_expired");
  }
  const expiresAt = new Date(payload.exp).toISOString();
  const db = getDb();
  db.prepare("DELETE FROM nexus_ingestion_nonces WHERE expires_at < ?").run(now.toISOString());
  try {
    // The primary key on the nonce makes replay impossible, even concurrently.
    db.prepare(
      "INSERT INTO nexus_ingestion_nonces (nonce, tenant_id, connector_id, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?)",
    ).run(payload.jti, tenant, connectorId, expiresAt, now.toISOString());
  } catch {
    throw new GraphWriteDeniedError("Ingestion token was already used.", "token_replayed");
  }
  return payload;
}

/**
 * Authorize a graph write. Throws GraphWriteDeniedError when the caller is
 * neither trusted ingestion nor an elevated human; the caller records the
 * refusal as a conflict row so the attempt is never silent.
 */
export function authorizeGraphWrite(
  ctx: GraphWriteContext,
  input: { tenantId: string; connectorId: string; now?: Date },
): { authority: "ingestion" | "elevated"; actor: string } {
  if (ctx.tenantId !== input.tenantId) {
    throw new GraphWriteDeniedError("Write context names a different tenant.", "tenant_mismatch");
  }
  const now = input.now ?? new Date();
  if (ctx.authority === "ingestion") {
    verifyIngestionToken(ctx.ingestionToken, input.tenantId, input.connectorId, now);
    return { authority: "ingestion", actor: ctx.actorId || "ingestion" };
  }
  if (ctx.authority === "elevated") {
    if (!ctx.roles.includes("admin")) {
      throw new GraphWriteDeniedError("An elevated graph write requires the admin role.", "not_admin");
    }
    if (ctx.confirmed !== true) {
      throw new GraphWriteDeniedError("An elevated graph write must be explicitly confirmed.", "not_confirmed");
    }
    if ((ctx.reason ?? "").trim().length < 8) {
      throw new GraphWriteDeniedError("An elevated graph write needs a written reason.", "reason_required");
    }
    return { authority: "elevated", actor: ctx.actorId };
  }
  throw new GraphWriteDeniedError("Unrecognised write authority.", "authority_invalid");
}

export interface ConflictRecord {
  tenantId: string;
  clusterId: string;
  field: string;
  kind: "denied_write" | "conflicting_write" | "stale_write";
  incomingValue: unknown;
  incumbentValue?: unknown;
  incomingAuthority: string;
  incumbentAuthority?: string | null;
  actorId: string;
  detail?: Record<string, unknown>;
}

/** Record a refused or conflicting write, preserving both values. */
export function recordGraphConflict(record: ConflictRecord, now = new Date()): void {
  getDb()
    .prepare(
      `INSERT INTO nexus_fact_conflicts (id, tenant_id, cluster_id, field, kind, incoming_value,
         incumbent_value, incoming_authority, incumbent_authority, actor_id, detail, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      randomUUID(),
      record.tenantId,
      record.clusterId,
      record.field,
      record.kind,
      JSON.stringify(record.incomingValue ?? null),
      record.incumbentValue === undefined ? null : JSON.stringify(record.incumbentValue),
      record.incomingAuthority,
      record.incumbentAuthority ?? null,
      record.actorId,
      JSON.stringify(record.detail ?? {}),
      now.toISOString(),
    );
}

export interface FactConflictRow {
  id: string;
  field: string;
  kind: string;
  incomingValue: unknown;
  incumbentValue: unknown;
  incomingAuthority: string;
  incumbentAuthority: string | null;
  actorId: string;
  detail: Record<string, unknown>;
  at: string;
}

/** Conflict and refusal history for one cluster, newest first. */
export function listGraphConflicts(
  ctx: GraphReadContext,
  clusterId: string,
  limit = 50,
): FactConflictRow[] {
  const cluster = getDb()
    .prepare("SELECT id FROM nexus_clusters WHERE id = ? AND tenant_id = ?")
    .get(clusterId, ctx.tenantId);
  if (!cluster) throw new Error("cluster not found");
  const rows = getDb()
    .prepare(
      `SELECT id, field, kind, incoming_value, incumbent_value, incoming_authority,
              incumbent_authority, actor_id, detail, at
       FROM nexus_fact_conflicts WHERE tenant_id = ? AND cluster_id = ? ORDER BY at DESC LIMIT ?`,
    )
    .all(ctx.tenantId, clusterId, Math.max(1, Math.min(limit, 200))) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    field: String(r.field),
    kind: String(r.kind),
    incomingValue: safeJson(String(r.incoming_value)),
    incumbentValue: r.incumbent_value === null ? null : safeJson(String(r.incumbent_value)),
    incomingAuthority: String(r.incoming_authority),
    incumbentAuthority: r.incumbent_authority === null ? null : String(r.incumbent_authority),
    actorId: String(r.actor_id),
    detail: safeJson(String(r.detail)) as Record<string, unknown>,
    at: String(r.at),
  }));
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
