// Entity resolution and the temporal knowledge graph.
//
// Entity resolution: deterministic identity keys first, probabilistic
// similarity second, and a human merge decision for anything ambiguous
// (principle 6). Every merge is auditable and reversible by construction —
// membership rows record why each record joined the cluster.
//
// Knowledge graph: every fact is bitemporal (valid time = when it was true in
// the business world; transaction time = when Quillon learned it) and carries
// explicit fact ownership — authoritative, replicated, derived, unverified
// claim, or conflicting (principles 3, 4, 7). Replication only ever flows from
// the owning system outward; the reconciliation layer refuses an overwrite
// that would move a fact against its ownership (principle 8).
import { createHash, randomUUID } from "node:crypto";
import { getDb } from "@/lib/db";
import { getOntologyType } from "./ontology";
import { getConnector } from "./registry";
import { similarity } from "./semantic-compiler";
import {
  authorizeGraphWrite,
  canReadFact,
  GraphWriteDeniedError,
  normalizeAcl,
  parseAcl,
  recordGraphConflict,
  TENANT_ACL,
  type FactAcl,
  type GraphReadContext,
  type GraphWriteContext,
} from "./graph-authority";
import type { DataClassification, FactOwnership, FactSnapshot, NormalizedEntity } from "./types";

export interface ResolutionMatch {
  clusterId: string;
  confidence: number;
  matchedOn: string;
}

export interface ResolvedEntity {
  clusterId: string;
  created: boolean;
  confidence: number;
  matchedOn: string;
  /** True when strong display-name candidates exist and a human must decide. */
  needsReview?: boolean;
  /** Clusters the record resembles; never merged automatically. */
  candidateClusterIds?: string[];
}

/** Deterministic identity key from the ontology type's identity fields. */
export function identityKey(ontologyType: string, fields: Record<string, unknown>): string | null {
  const ontType = getOntologyType(ontologyType);
  if (!ontType) return null;
  const parts: string[] = [];
  for (const name of ontType.identityFields) {
    const value = fields[name];
    if (value === undefined || value === null || value === "") return null;
    parts.push(String(value).trim().toLowerCase());
  }
  if (parts.length === 0) return null;
  return createHash("sha256").update(`${ontologyType}|${parts.join("|")}`).digest("hex").slice(0, 32);
}

function displayName(entity: NormalizedEntity): string {
  const name = entity.fields.displayName;
  return typeof name === "string" ? name.trim().toLowerCase() : "";
}

export const MERGE_THRESHOLD = 0.93;

/**
 * Resolve a normalized entity to a cluster. Order:
 * 1. exact identity key match (deterministic),
 * 2. existing cluster containing this same source record (idempotent),
 * 3. high-similarity match on identity-bearing display fields, queued for
 *    human confirmation (`resolution: 'requires_human'` semantics recorded on
 *    the match reason),
 * 4. new cluster.
 */
export function resolveEntity(tenantId: string, entity: NormalizedEntity): ResolvedEntity {
  const db = getDb();
  const now = new Date().toISOString();

  // 1. deterministic identity key
  const key = identityKey(entity.ontologyType, entity.fields);
  if (key) {
    const byKey = db
      .prepare(
        `SELECT m.cluster_id, m.source_connector, m.source_type, m.source_id, m.matched_on, m.confidence
         FROM nexus_cluster_members m JOIN nexus_clusters c ON c.id = m.cluster_id
         WHERE m.tenant_id = ? AND c.ontology_type = ? AND m.identity_key = ?`,
      )
      .get(tenantId, entity.ontologyType, key) as Record<string, unknown> | undefined;
    if (byKey) return attachMember(tenantId, entity, String(byKey.cluster_id), "identity-key", 1, now);
  }

  // 2. same source record already clustered
  const bySource = db
    .prepare(
      `SELECT cluster_id, confidence FROM nexus_cluster_members
       WHERE tenant_id = ? AND connector_id = ? AND source_type = ? AND source_id = ?`,
    )
    .get(tenantId, entity.sourceConnector, entity.sourceType, entity.sourceId) as Record<string, unknown> | undefined;
  if (bySource) {
    return {
      clusterId: String(bySource.cluster_id),
      created: false,
      confidence: Number(bySource.confidence),
      matchedOn: "existing-member",
    };
  }

  // 3. similarity proposes, never merges. Two organisations legitimately share
  // nearly identical legal names; an automatic attach on a fuzzy score is a
  // silent data corruption that is expensive to unwind. The new record is
  // created as its own cluster and the strong candidates are returned (and
  // audited) for a human merge decision.
  const name = displayName(entity);
  let reviewCandidates: string[] = [];
  if (name) {
    const candidates = db
      .prepare(
        `SELECT DISTINCT c.id FROM nexus_clusters c
         JOIN nexus_cluster_members m ON m.cluster_id = c.id
         WHERE c.tenant_id = ? AND c.ontology_type = ?`,
      )
      .all(tenantId, entity.ontologyType) as Record<string, unknown>[];
    reviewCandidates = candidates
      .filter((candidate) => {
        const memberName = getMemberDisplayName(tenantId, String(candidate.id));
        return !!memberName && similarity(name, memberName) >= MERGE_THRESHOLD;
      })
      .map((candidate) => String(candidate.id));
  }

  // 4. new cluster
  const clusterId = randomUUID();
  db.prepare(
    `INSERT INTO nexus_clusters (id, tenant_id, ontology_type, resolution, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(clusterId, tenantId, entity.ontologyType, reviewCandidates.length ? "requires_human" : "deterministic", now, now);
  if (reviewCandidates.length) {
    db.prepare(
      `INSERT INTO nexus_audit (tenant_id, actor_id, action, subject, detail, trace_id, at)
       VALUES (?, 'system', 'nexus.entity.review-candidates', ?, ?, NULL, ?)`,
    ).run(
      tenantId, clusterId,
      JSON.stringify({ sourceConnector: entity.sourceConnector, sourceType: entity.sourceType, sourceId: entity.sourceId, candidates: reviewCandidates }),
      now,
    );
  }
  const resolved = attachMember(tenantId, entity, clusterId, reviewCandidates.length ? "new-cluster-needs-review" : "new-cluster", 1, now);
  return reviewCandidates.length ? { ...resolved, needsReview: true, candidateClusterIds: reviewCandidates } : resolved;
}

function getMemberDisplayName(tenantId: string, clusterId: string): string | null {
  const row = getDb()
    .prepare(
      `SELECT value FROM nexus_facts WHERE tenant_id = ? AND cluster_id = ? AND field = 'displayName'
       ORDER BY transaction_at DESC LIMIT 1`,
    )
    .get(tenantId, clusterId) as { value: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as unknown;
    return typeof parsed === "string" ? parsed.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

function attachMember(
  tenantId: string,
  entity: NormalizedEntity,
  clusterId: string,
  matchedOn: string,
  confidence: number,
  now: string,
): ResolvedEntity {
  const db = getDb();
  const identityKeyValue = identityKey(entity.ontologyType, entity.fields);
  db.prepare(
    `INSERT INTO nexus_cluster_members (cluster_id, tenant_id, connector_id, source_type, source_id,
       identity_key, matched_on, confidence)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(cluster_id, connector_id, source_type, source_id) DO UPDATE SET
       identity_key=excluded.identity_key, confidence=excluded.confidence`,
  ).run(clusterId, tenantId, entity.sourceConnector, entity.sourceType, entity.sourceId, identityKeyValue, matchedOn, confidence);
  db.prepare("UPDATE nexus_clusters SET updated_at = ? WHERE id = ?").run(now, clusterId);
  return { clusterId, created: matchedOn === "new-cluster", confidence, matchedOn };
}

export interface FactInput {
  tenantId: string;
  clusterId: string;
  entity: NormalizedEntity;
  /** When the fact became true in the business world. */
  validFrom?: string;
  /** Relative confidence of the source (0..1). */
  confidence?: number;
}

/**
 * Ingest one fact version per field. Ownership is decided by the ontology's
 * field-ownership table: the owning system writes `authoritative`, everyone
 * else writes `replicated`. A conflicting authoritative value opens a
 * `conflicting` fact that reconciliation must resolve.
 *
 * Writing the graph is not open: the caller must present trusted ingestion or
 * an elevated, confirmed human action. A refused attempt is recorded with the
 * values it tried to write, so nothing is refused silently. Each stored fact
 * keeps the access restriction of the source record it came from.
 */
export function ingestFacts(input: FactInput, ctx: GraphWriteContext): { clusterId: string; written: number } {
  if (!ctx || typeof ctx !== "object") {
    throw new GraphWriteDeniedError("A graph write needs an authority context.", "token_required");
  }
  const db = getDb();
  const now = new Date().toISOString();
  const validFrom = input.validFrom ?? now;
  const entity = input.entity;
  const ontType = getOntologyType(entity.ontologyType);
  const cluster = db
    .prepare("SELECT ontology_type FROM nexus_clusters WHERE id = ? AND tenant_id = ?")
    .get(input.clusterId, input.tenantId) as { ontology_type: string } | undefined;
  if (!cluster) throw new Error("cluster not found");
  if (cluster.ontology_type !== entity.ontologyType) {
    throw new Error("entity type does not match the cluster's ontology type");
  }

  let authority: { authority: "ingestion" | "elevated"; actor: string };
  try {
    authority = authorizeGraphWrite(ctx, {
      tenantId: input.tenantId,
      connectorId: entity.sourceConnector,
      now: new Date(now),
    });
  } catch (err) {
    for (const [field, rawValue] of Object.entries(entity.fields)) {
      if (rawValue === undefined || rawValue === null) continue;
      recordGraphConflict({
        tenantId: input.tenantId,
        clusterId: input.clusterId,
        field,
        kind: "denied_write",
        incomingValue: rawValue,
        incomingAuthority: `${ctx.authority}:${entity.sourceConnector}`,
        actorId: ctx.actorId,
        detail: { reason: err instanceof Error ? err.message : String(err), connector: entity.sourceConnector },
      });
    }
    throw err;
  }

  const acl: FactAcl = normalizeAcl(entity.acl, entity.sourceConnector);
  let written = 0;

  for (const [field, rawValue] of Object.entries(entity.fields)) {
    if (rawValue === undefined || rawValue === null) continue;
    const value = JSON.stringify(rawValue);
    const ontField = ontType?.fields[field];
    const ownerSystem = ontType?.authoritativeFields?.[field];
    const isOwner = ownerSystem ? ownerSystem === systemForConnector(entity.sourceConnector) : false;
    const ownership: FactOwnership = ownerSystem ? (isOwner ? "authoritative" : "replicated") : "authoritative";
    const classification = (ontField?.classification ?? entity.classification) as DataClassification;

    // Latest current fact for this (cluster, field) — check conflicts.
    const current = db
      .prepare(
        `SELECT id, value, ownership, authority_system FROM nexus_facts
         WHERE tenant_id = ? AND cluster_id = ? AND field = ? AND valid_to IS NULL
         ORDER BY transaction_at DESC LIMIT 1`,
      )
      .get(input.tenantId, input.clusterId, field) as
      | { id: string; value: string; ownership: string; authority_system: string }
      | undefined;

    if (current && current.value === value) {
      // Same value, same fact — bump nothing (idempotent re-ingest).
      continue;
    }

    if (
      current &&
      current.ownership === "authoritative" &&
      ownership === "replicated" &&
      current.value !== value
    ) {
      // A replicating system disagrees with the authoritative system: record
      // as a conflicting claim, never overwrite (principle 8). Both sides are
      // kept so the disagreement stays visible after reconciliation.
      recordGraphConflict({
        tenantId: input.tenantId,
        clusterId: input.clusterId,
        field,
        kind: "conflicting_write",
        incomingValue: rawValue,
        incumbentValue: safeParse(current.value),
        incomingAuthority: entity.sourceConnector,
        incumbentAuthority: current.authority_system,
        actorId: ctx.actorId,
        detail: { ownership, authority: authority.authority },
      });
      insertFact(db, {
        tenantId: input.tenantId,
        clusterId: input.clusterId,
        ontologyType: entity.ontologyType,
        field,
        value,
        ownership: "conflicting",
        authoritySystem: entity.sourceConnector,
        classification,
        validFrom,
        transactionAt: now,
        sourceConnector: entity.sourceConnector,
        confidence: input.confidence ?? 0.5,
        acl,
        writeAuthority: authority.authority,
        writtenBy: authority.actor,
      });
      written += 1;
      continue;
    }

    if (current) {
      db.prepare("UPDATE nexus_facts SET valid_to = ?, superseded_by = ? WHERE id = ?").run(now, null, current.id);
    }

    insertFact(db, {
      tenantId: input.tenantId,
      clusterId: input.clusterId,
      ontologyType: entity.ontologyType,
      field,
      value,
      ownership,
      authoritySystem: ownership === "authoritative" ? entity.sourceConnector : current?.authority_system ?? ownerSystem ?? entity.sourceConnector,
      classification,
      validFrom,
      transactionAt: now,
      sourceConnector: entity.sourceConnector,
      confidence: input.confidence ?? 1,
      acl,
      writeAuthority: authority.authority,
      writtenBy: authority.actor,
    });
    written += 1;
  }
  return { clusterId: input.clusterId, written };
}

function systemForConnector(connectorId: string): string {
  // Ontology ownership is expressed by system class ("erp", "crm", …), so the
  // connector's registered manifest decides which system it acts as. An
  // unregistered connector is its own system: fail closed, never inherit the
  // authority of a system it did not declare.
  return getConnector(connectorId)?.manifest.system ?? connectorId;
}

function insertFact(
  db: ReturnType<typeof getDb>,
  fact: {
    tenantId: string;
    clusterId: string;
    ontologyType: string;
    field: string;
    value: string;
    ownership: FactOwnership;
    authoritySystem: string;
    classification: DataClassification;
    validFrom: string;
    transactionAt: string;
    sourceConnector: string;
    confidence: number;
    sourceRef?: string;
    acl: FactAcl;
    writeAuthority: "ingestion" | "elevated" | "legacy";
    writtenBy: string;
  },
): string {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO nexus_facts (id, tenant_id, cluster_id, ontology_type, field, value, ownership,
       authority_system, classification, valid_from, valid_to, transaction_at, source_connector,
       source_ref, confidence, acl, acl_version, write_authority, written_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, fact.tenantId, fact.clusterId, fact.ontologyType, fact.field, fact.value,
    fact.ownership, fact.authoritySystem, fact.classification, fact.validFrom,
    fact.transactionAt, fact.sourceConnector, fact.sourceRef ?? null, fact.confidence,
    JSON.stringify(fact.acl), fact.acl.visibility === "restricted" ? 1 : 0,
    fact.writeAuthority, fact.writtenBy,
  );
  return id;
}

export interface FactHistory {
  id: string;
  field: string;
  value: unknown;
  ownership: FactOwnership;
  authoritySystem: string;
  validFrom: string;
  validTo: string | null;
  transactionAt: string;
  confidence: number;
}

export interface ScopedRead {
  values: Record<string, unknown>;
  /** Fields withheld because the caller is not allowed to read them. */
  withheld: string[];
}

/**
 * Time-travel read (field values as they were valid at `asOf` business time),
 * filtered per fact by the record ACL it was stored with. A field the caller
 * may not read is omitted and listed in `withheld`: the caller learns that a
 * restriction exists without learning the value.
 */
export function readFactAtScoped(ctx: GraphReadContext, clusterId: string, asOf: string): ScopedRead {
  const rows = getDb()
    .prepare(
      `SELECT id, field, value, ownership, authority_system, valid_from, valid_to, transaction_at, confidence, acl
       FROM nexus_facts
       WHERE tenant_id = ? AND cluster_id = ?
         AND valid_from <= ? AND (valid_to IS NULL OR valid_to > ?)
         AND transaction_at <= ?
       ORDER BY field,
         CASE ownership WHEN 'conflicting' THEN 2 WHEN 'replicated' THEN 1 ELSE 0 END ASC,
         transaction_at DESC`,
    )
    .all(ctx.tenantId, clusterId, asOf, asOf, new Date().toISOString()) as Record<string, unknown>[];
  const values: Record<string, unknown> = {};
  const withheld = new Set<string>();
  const seen = new Set<string>();
  for (const row of rows) {
    const fieldName = String(row.field);
    if (seen.has(fieldName)) continue;
    seen.add(fieldName);
    if (!canReadFact(parseAcl(row.acl as string | null), ctx)) {
      withheld.add(fieldName);
      continue;
    }
    values[fieldName] = safeParse(String(row.value));
  }
  return { values, withheld: [...withheld] };
}

/** Values only; see readFactAtScoped for the withheld-field report. */
export function readFactAt(ctx: GraphReadContext, clusterId: string, asOf: string): Record<string, unknown> {
  return readFactAtScoped(ctx, clusterId, asOf).values;
}

export function factHistory(ctx: GraphReadContext, clusterId: string, field?: string): FactHistory[] {
  const clauses = ["tenant_id = ?", "cluster_id = ?"];
  const params: unknown[] = [ctx.tenantId, clusterId];
  if (field) {
    clauses.push("field = ?");
    params.push(field);
  }
  const rows = getDb()
    .prepare(
      `SELECT id, field, value, ownership, authority_system, valid_from, valid_to, transaction_at, confidence, acl
       FROM nexus_facts WHERE ${clauses.join(" AND ")} ORDER BY transaction_at DESC`,
    )
    .all(...(params as never[])) as Record<string, unknown>[];
  return rows
    .filter((row) => canReadFact(parseAcl(row.acl as string | null), ctx))
    .map((row) => ({
      id: String(row.id),
      field: String(row.field),
      value: safeParse(String(row.value)),
      ownership: String(row.ownership) as FactOwnership,
      authoritySystem: String(row.authority_system),
      validFrom: String(row.valid_from),
      validTo: row.valid_to ? String(row.valid_to) : null,
      transactionAt: String(row.transaction_at),
      confidence: Number(row.confidence),
    }));
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Snapshot for invariant evaluation (temporal facts flattened to the now view). */
export function factSnapshot(ctx: GraphReadContext, clusterId: string, ontologyType: string): FactSnapshot[] {
  const rows = getDb()
    .prepare(
      `SELECT field, value, ownership, authority_system, valid_from, valid_to, classification, acl
       FROM nexus_facts
       WHERE tenant_id = ? AND cluster_id = ? AND ontology_type = ? AND valid_to IS NULL`,
    )
    .all(ctx.tenantId, clusterId, ontologyType) as Record<string, unknown>[];
  return rows
    .filter((row) => canReadFact(parseAcl(row.acl as string | null), ctx))
    .map((row) => ({
    clusterId,
    ontologyType,
    field: String(row.field),
    value: safeParse(String(row.value)),
    ownership: String(row.ownership) as FactOwnership,
    authoritySystem: String(row.authority_system),
    validFrom: String(row.valid_from),
    validTo: row.valid_to ? String(row.valid_to) : null,
    classification: String(row.classification) as DataClassification,
  }));
}

/** Merge two clusters after a human confirmed they are the same entity. */
export function mergeClusters(tenantId: string, fromClusterId: string, intoClusterId: string, mergedBy: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  const from = db
    .prepare("SELECT ontology_type FROM nexus_clusters WHERE id = ? AND tenant_id = ?")
    .get(fromClusterId, tenantId) as { ontology_type: string } | undefined;
  const into = db
    .prepare("SELECT ontology_type FROM nexus_clusters WHERE id = ? AND tenant_id = ?")
    .get(intoClusterId, tenantId) as { ontology_type: string } | undefined;
  if (!from || !into) throw new Error("cluster not found");
  if (from.ontology_type !== into.ontology_type) throw new Error("cannot merge clusters of different ontology types");

  db.prepare(
    `UPDATE nexus_cluster_members SET cluster_id = ?, merged_by = ?, merged_at = ?,
       matched_on = 'human-confirmed-merge'
     WHERE tenant_id = ? AND cluster_id = ?`,
  ).run(intoClusterId, mergedBy, now, tenantId, fromClusterId);
  db.prepare(
    `UPDATE nexus_facts SET cluster_id = ? WHERE tenant_id = ? AND cluster_id = ?`,
  ).run(intoClusterId, tenantId, fromClusterId);
  db.prepare("DELETE FROM nexus_clusters WHERE id = ? AND tenant_id = ?").run(fromClusterId, tenantId);
}

export function unmergeMember(tenantId: string, clusterId: string, connectorId: string, sourceType: string, sourceId: string): string {
  const db = getDb();
  const now = new Date().toISOString();
  const member = db
    .prepare(
      `SELECT cluster_id FROM nexus_cluster_members
       WHERE tenant_id = ? AND cluster_id = ? AND connector_id = ? AND source_type = ? AND source_id = ?`,
    )
    .get(tenantId, clusterId, connectorId, sourceType, sourceId) as { cluster_id: string } | undefined;
  if (!member) throw new Error("member not found in cluster");
  const memberFacts = db
    .prepare(
      `SELECT ontology_type FROM nexus_facts
       WHERE tenant_id = ? AND cluster_id = ? AND source_connector = ? LIMIT 1`,
    )
    .get(tenantId, clusterId, connectorId) as { ontology_type: string } | undefined;
  const newClusterId = randomUUID();
  db.prepare(
    `INSERT INTO nexus_clusters (id, tenant_id, ontology_type, resolution, created_at, updated_at)
     VALUES (?, ?, ?, 'split', ?, ?)`,
  ).run(newClusterId, tenantId, memberFacts?.ontology_type ?? "core.party", now, now);
  db.prepare(
    `UPDATE nexus_cluster_members SET cluster_id = ?, matched_on = 'human-confirmed-split'
     WHERE tenant_id = ? AND cluster_id = ? AND connector_id = ? AND source_type = ? AND source_id = ?`,
  ).run(newClusterId, tenantId, clusterId, connectorId, sourceType, sourceId);
  db.prepare(
    `UPDATE nexus_facts SET cluster_id = ?
     WHERE tenant_id = ? AND cluster_id = ? AND source_connector = ?`,
  ).run(newClusterId, tenantId, clusterId, connectorId);
  return newClusterId;
}
