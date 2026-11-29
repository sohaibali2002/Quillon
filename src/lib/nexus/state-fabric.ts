// The state fabric: normalized event ingestion and cross-system
// reconciliation.
//
// Ingestion: every vendor event is normalized to a common event model, tagged
// with valid time and transaction time, and deduplicated on
// (tenant, connector, source event id) so a redelivered webhook can never
// create a second fact (exactly-once effects via idempotent ingest).
//
// Reconciliation: periodic drift detection compares each replicating system's
// facts against the authoritative system's facts. Drift is recorded, never
// silently overwritten (principle 8); repair runs as a governed transaction
// that pushes the authoritative value outward.
import { randomUUID } from "node:crypto";
import { getDb } from "@/lib/db";
import type { EventDefinition, NexusEvent } from "./types";

export interface IngestResult {
  eventId: string;
  duplicate: boolean;
  clusterId: string | null;
}

export interface IngestedEvent extends NexusEvent {
  connectorId: string;
  sourceEventId: string;
}

export function ingestEvent(tenantId: string, ingested: IngestedEvent): IngestResult {
  const db = getDb();
  const now = new Date().toISOString();
  const existing = db
    .prepare(
      `SELECT id, cluster_id, duplicate_of FROM nexus_events
       WHERE tenant_id = ? AND connector_id = ? AND source_event_id = ?`,
    )
    .get(tenantId, ingested.connectorId, ingested.sourceEventId) as
    | { id: string; cluster_id: string | null; duplicate_of: string | null }
    | undefined;
  if (existing) {
    return { eventId: existing.duplicate_of ?? existing.id, duplicate: true, clusterId: existing.cluster_id };
  }
  const id = randomUUID();
  db.prepare(
    `INSERT INTO nexus_events (id, tenant_id, connector_id, source_event_id, normalized_event,
       cluster_id, occurred_at, ingested_at, payload, duplicate_of)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)`,
  ).run(
    id, tenantId, ingested.connectorId, ingested.sourceEventId, ingested.normalizedEvent,
    ingested.occurredAt, now, JSON.stringify(ingested.payload ?? {}),
  );
  return { eventId: id, duplicate: false, clusterId: null };
}

export function listEvents(tenantId: string, filter?: { connectorId?: string; normalizedEvent?: string; limit?: number }) {
  const db = getDb();
  const clauses = ["tenant_id = ?"];
  const params: unknown[] = [tenantId];
  if (filter?.connectorId) {
    clauses.push("connector_id = ?");
    params.push(filter.connectorId);
  }
  if (filter?.normalizedEvent) {
    clauses.push("normalized_event = ?");
    params.push(filter.normalizedEvent);
  }
  const limit = filter?.limit ?? 100;
  return db
    .prepare(`SELECT * FROM nexus_events WHERE ${clauses.join(" AND ")} ORDER BY ingested_at DESC LIMIT ${Number(limit)}`)
    .all(...(params as never[])) as Record<string, unknown>[];
}

export interface DriftEntry {
  clusterId: string;
  field: string;
  authoritativeValue: unknown;
  driftedValue: unknown;
  driftSystem: string;
}

export interface ReconciliationReport {
  checkedClusters: number;
  drifts: DriftEntry[];
}

/**
 * Detect drift: for every cluster, compare the latest non-authoritative
 * (replicated) fact value per field against the authoritative fact value.
 * Conflicting facts are drift by definition.
 */
export function detectDrift(tenantId: string): ReconciliationReport {
  const db = getDb();
  const clusters = db
    .prepare("SELECT id, ontology_type FROM nexus_clusters WHERE tenant_id = ?")
    .all(tenantId) as { id: string; ontology_type: string }[];
  const drifts: DriftEntry[] = [];
  const now = new Date().toISOString();

  for (const cluster of clusters) {
    const facts = db
      .prepare(
        `SELECT field, value, ownership, authority_system FROM nexus_facts
         WHERE tenant_id = ? AND cluster_id = ? AND valid_to IS NULL`,
      )
      .all(tenantId, cluster.id) as { field: string; value: string; ownership: string; authority_system: string }[];

    const byField = new Map<string, { value: string; ownership: string; system: string }[]>();
    for (const fact of facts) {
      const list = byField.get(fact.field) ?? [];
      list.push({ value: fact.value, ownership: fact.ownership, system: fact.authority_system });
      byField.set(fact.field, list);
    }

    for (const [field, versions] of byField) {
      const authoritative = versions.find((v) => v.ownership === "authoritative");
      const replicated = versions.find((v) => v.ownership === "replicated" || v.ownership === "conflicting");
      if (!authoritative || !replicated) continue;
      if (authoritative.value === replicated.value) continue;

      const alreadyOpen = db
        .prepare(
          `SELECT id FROM nexus_reconciliation
           WHERE tenant_id = ? AND cluster_id = ? AND field = ? AND repaired_at IS NULL`,
        )
        .get(tenantId, cluster.id, field);
      if (alreadyOpen) continue;

      const id = randomUUID();
      db.prepare(
        `INSERT INTO nexus_reconciliation (id, tenant_id, cluster_id, field, authoritative_value,
           drifted_value, drift_system, detected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, tenantId, cluster.id, field, authoritative.value, replicated.value, replicated.system, now);
      drifts.push({
        clusterId: cluster.id,
        field,
        authoritativeValue: safeParse(authoritative.value),
        driftedValue: safeParse(replicated.value),
        driftSystem: replicated.system,
      });
    }
  }
  return { checkedClusters: clusters.length, drifts };
}

export function listDrifts(tenantId: string, openOnly = true) {
  const db = getDb();
  const where = openOnly ? "repaired_at IS NULL" : "1=1";
  return db
    .prepare(`SELECT * FROM nexus_reconciliation WHERE tenant_id = ? AND ${where} ORDER BY detected_at DESC`)
    .all(tenantId) as Record<string, unknown>[];
}

/** Mark a drift as repaired by a governed transaction. */
export function markRepaired(tenantId: string, reconciliationId: string, transactionId: string): void {
  const db = getDb();
  // A repair is evidence: it may only cite a transaction that actually
  // committed for this tenant. Citing a failed, pending or foreign transaction
  // would let a drift be closed with no effect behind it.
  const tx = db
    .prepare(`SELECT status FROM nexus_transactions WHERE id = ? AND tenant_id = ?`)
    .get(transactionId, tenantId) as { status?: string } | undefined;
  if (!tx || tx.status !== "committed") {
    throw new Error(`repair must cite a committed Nexus transaction (${transactionId} is ${tx?.status ?? "unknown"})`);
  }
  const res = db
    .prepare(`UPDATE nexus_reconciliation SET repaired_at = ?, repair_tx_id = ? WHERE tenant_id = ? AND id = ?`)
    .run(new Date().toISOString(), transactionId, tenantId, reconciliationId);
  if (Number(res.changes) === 0) throw new Error(`reconciliation ${reconciliationId} not found`);
}

export function normalizeWith(definitions: EventDefinition[], sourceEvent: string, payload: unknown): Promise<NexusEvent> {
  const def = definitions.find((d) => d.sourceEvent === sourceEvent);
  if (!def) throw new Error(`no event definition for ${sourceEvent}`);
  return def.normalize(payload);
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
