// The common business ontology: a versioned, four-layer semantic model.
// Layer 1 core (universal business objects), layer 2 domain extensions,
// layer 3 vendor overlays (lossless vendor deltas), layer 4 tenant overlays.
// Evolution is additive by default; a breaking change requires an explicit
// review decision — silent ontology changes are refused (principle 10).
import { getDb } from "@/lib/db";

export type OntologyLayer = 1 | 2 | 3 | 4;

export interface OntologyTypeDef {
  /** Dotted type id, e.g. "crm.customer", "finance.invoice". */
  id: string;
  layer: OntologyLayer;
  version: number;
  label: string;
  extends?: string;
  /** Field name -> descriptor. */
  fields: Record<string, OntologyField>;
  /** Field names that identify the object across systems (matching keys). */
  identityFields: string[];
  /** Fields only the owning system may write (field ownership). */
  authoritativeFields?: Record<string, string>;
  createdBy: string;
  /** ISO instant the version became effective (transaction time). */
  effectiveAt: string;
  retiredAt?: string;
}

export interface OntologyField {
  type: "string" | "number" | "boolean" | "datetime" | "money" | "ref" | "object";
  required?: boolean;
  classification: "PUBLIC" | "INTERNAL" | "CONFIDENTIAL" | "RESTRICTED";
  description?: string;
  /** Never auto-map financial/legal fields without an explicit approved rule. */
  semanticLock?: boolean;
}

/** Types every deployment starts with: the shared business vocabulary. */
export const CORE_ONTOLOGY: OntologyTypeDef[] = [
  {
    id: "core.party",
    layer: 1,
    version: 1,
    label: "Party",
    fields: {
      displayName: { type: "string", required: true, classification: "INTERNAL" },
      identifiers: { type: "object", classification: "INTERNAL" },
    },
    identityFields: ["identifiers"],
    createdBy: "system",
    effectiveAt: "1970-01-01T00:00:00.000Z",
  },
  {
    id: "crm.customer",
    layer: 2,
    version: 1,
    label: "Customer",
    extends: "core.party",
    fields: {
      displayName: { type: "string", required: true, classification: "INTERNAL" },
      email: { type: "string", classification: "CONFIDENTIAL" },
      taxId: { type: "string", classification: "RESTRICTED", semanticLock: true },
      creditStatus: { type: "string", classification: "INTERNAL" },
      billingAddress: { type: "object", classification: "INTERNAL" },
    },
    identityFields: ["email", "identifiers"],
    // Ownership is by system class, not connector: any ERP connector owns
    // credit status, any CRM connector owns the contact email.
    authoritativeFields: { creditStatus: "erp", email: "crm" },
    createdBy: "system",
    effectiveAt: "1970-01-01T00:00:00.000Z",
  },
  {
    id: "crm.vendor",
    layer: 2,
    version: 1,
    label: "Vendor",
    extends: "core.party",
    fields: {
      displayName: { type: "string", required: true, classification: "INTERNAL" },
      taxId: { type: "string", classification: "RESTRICTED", semanticLock: true },
      paymentTerms: { type: "string", classification: "INTERNAL" },
    },
    identityFields: ["identifiers", "taxId"],
    createdBy: "system",
    effectiveAt: "1970-01-01T00:00:00.000Z",
  },
  {
    id: "crm.contact",
    layer: 2,
    version: 1,
    label: "Contact",
    extends: "core.party",
    fields: {
      displayName: { type: "string", required: true, classification: "INTERNAL" },
      email: { type: "string", classification: "CONFIDENTIAL" },
      phone: { type: "string", classification: "CONFIDENTIAL" },
      customerRef: { type: "ref", classification: "INTERNAL" },
    },
    identityFields: ["email"],
    createdBy: "system",
    effectiveAt: "1970-01-01T00:00:00.000Z",
  },
  {
    id: "finance.invoice",
    layer: 2,
    version: 1,
    label: "Invoice",
    fields: {
      invoiceNumber: { type: "string", required: true, classification: "INTERNAL" },
      customerRef: { type: "ref", required: true, classification: "INTERNAL" },
      totalAmount: { type: "money", required: true, classification: "CONFIDENTIAL", semanticLock: true },
      currency: { type: "string", required: true, classification: "INTERNAL" },
      status: { type: "string", classification: "INTERNAL" },
      issuedAt: { type: "datetime", classification: "INTERNAL" },
      dueAt: { type: "datetime", classification: "INTERNAL" },
    },
    identityFields: ["invoiceNumber"],
    authoritativeFields: { status: "netsuite-erp", totalAmount: "netsuite-erp" },
    createdBy: "system",
    effectiveAt: "1970-01-01T00:00:00.000Z",
  },
  {
    id: "finance.payment",
    layer: 2,
    version: 1,
    label: "Payment",
    fields: {
      reference: { type: "string", required: true, classification: "INTERNAL" },
      invoiceRef: { type: "ref", classification: "INTERNAL" },
      amount: { type: "money", required: true, classification: "CONFIDENTIAL", semanticLock: true },
      currency: { type: "string", required: true, classification: "INTERNAL" },
      paidAt: { type: "datetime", classification: "INTERNAL" },
    },
    identityFields: ["reference"],
    createdBy: "system",
    effectiveAt: "1970-01-01T00:00:00.000Z",
  },
  {
    id: "sales.order",
    layer: 2,
    version: 1,
    label: "Sales Order",
    fields: {
      orderNumber: { type: "string", required: true, classification: "INTERNAL" },
      customerRef: { type: "ref", required: true, classification: "INTERNAL" },
      totalAmount: { type: "money", required: true, classification: "CONFIDENTIAL", semanticLock: true },
      currency: { type: "string", required: true, classification: "INTERNAL" },
      status: { type: "string", classification: "INTERNAL" },
    },
    identityFields: ["orderNumber"],
    createdBy: "system",
    effectiveAt: "1970-01-01T00:00:00.000Z",
  },
];

export interface OntologyChange {
  type: "add" | "evolve" | "retire";
  typeDef?: OntologyTypeDef;
  fromVersion?: number;
  /** Breaking changes (field removal, semanticLock, type change, identity
   * change) require an explicit review decision, never an automatic apply. */
  breaking: boolean;
  reviewDecision?: "approved" | "rejected";
  /** False when the submitted definition matched the live version exactly. */
  changed?: boolean;
  reason?: string;
}

/** Structural equality of everything a version records, so a republished
 * definition is recognised as a no-op rather than a new version. */
function sameDefinition(a: OntologyTypeDef, b: OntologyTypeDef): boolean {
  const shape = (d: OntologyTypeDef) =>
    JSON.stringify([d.label, d.extends ?? null, d.fields, d.identityFields, d.authoritativeFields ?? {}]);
  return shape(a) === shape(b);
}

export function classifyChange(existing: OntologyTypeDef | undefined, next: OntologyTypeDef): OntologyChange {
  if (!existing) return { type: "add", typeDef: next, breaking: false };
  const breaking: string[] = [];
  for (const [name, field] of Object.entries(existing.fields)) {
    const nextField = next.fields[name];
    if (!nextField) breaking.push(`field removed: ${name}`);
    else if (nextField.type !== field.type) breaking.push(`field type changed: ${name}`);
    else if (nextField.semanticLock && !field.semanticLock) breaking.push(`semanticLock added: ${name}`);
  }
  for (const name of next.identityFields) {
    if (!existing.identityFields.includes(name)) breaking.push(`identity field added: ${name}`);
  }
  if (existing.extends !== next.extends) breaking.push("parent changed");
  return {
    type: "evolve",
    typeDef: next,
    fromVersion: existing.version,
    breaking: breaking.length > 0,
    reason: breaking.join("; ") || undefined,
  };
}

export function saveOntologyType(typeDef: OntologyTypeDef, review?: { decision: "approved" | "rejected"; by: string }): OntologyChange {
  const db = getDb();
  const existing = getOntologyType(typeDef.id, typeDef.effectiveAt) ?? getOntologyType(typeDef.id);
  const change = classifyChange(existing, typeDef);
  if (change.breaking && review?.decision !== "approved") {
    throw new Error(
      `ontology change for ${typeDef.id} is breaking (${change.reason}) and requires an explicit review decision`,
    );
  }
  if (change.breaking && review?.decision === "approved") {
    // Retire the prior version so time-travel reads still see it.
    db.prepare("UPDATE nexus_ontology SET retired_at = ? WHERE id = ? AND retired_at IS NULL")
      .run(new Date().toISOString(), typeDef.id);
  }
  if (existing && !change.breaking && sameDefinition(existing, typeDef)) {
    // Republishing an identical definition carries no semantic delta; storing
    // it would add a duplicate live version (and, repeated, unbounded rows).
    return { ...change, changed: false, reason: "no semantic change" };
  }
  db.prepare(
    `INSERT INTO nexus_ontology (id, tenant_id, layer, version, label, extends, fields, identity_fields,
       authoritative_fields, created_by, effective_at, retired_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    typeDef.id,
    "system",
    typeDef.layer,
    typeDef.version,
    typeDef.label,
    typeDef.extends ?? null,
    JSON.stringify(typeDef.fields),
    JSON.stringify(typeDef.identityFields),
    JSON.stringify(typeDef.authoritativeFields ?? {}),
    typeDef.createdBy,
    typeDef.effectiveAt,
    typeDef.retiredAt ?? null,
  );
  return change;
}

export function getOntologyType(id: string, asOf?: string): OntologyTypeDef | undefined {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, layer, version, label, extends, fields, identity_fields, authoritative_fields,
              created_by, effective_at, retired_at
       FROM nexus_ontology WHERE id = ? ORDER BY effective_at DESC`,
    )
    .all(id) as Record<string, unknown>[];
  for (const row of rows) {
    const effectiveAt = String(row.effective_at);
    if (asOf && effectiveAt > asOf) continue;
    const retired = row.retired_at ? String(row.retired_at) : null;
    if (retired && (!asOf || retired <= asOf)) continue;
    return rowToDef(row);
  }
  return undefined;
}

export function listOntologyTypes(): OntologyTypeDef[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, layer, version, label, extends, fields, identity_fields, authoritative_fields,
              created_by, effective_at, retired_at
       FROM nexus_ontology WHERE retired_at IS NULL ORDER BY layer, id`,
    )
    .all() as Record<string, unknown>[];
  return rows.map(rowToDef);
}

function rowToDef(row: Record<string, unknown>): OntologyTypeDef {
  return {
    id: String(row.id),
    layer: Number(row.layer) as OntologyLayer,
    version: Number(row.version),
    label: String(row.label),
    extends: row.extends ? String(row.extends) : undefined,
    fields: JSON.parse(String(row.fields)) as Record<string, OntologyField>,
    identityFields: JSON.parse(String(row.identity_fields)) as string[],
    authoritativeFields: JSON.parse(String(row.authoritative_fields ?? "{}")) as Record<string, string>,
    createdBy: String(row.created_by),
    effectiveAt: String(row.effective_at),
    retiredAt: row.retired_at ? String(row.retired_at) : undefined,
  };
}

/** Seed the core vocabulary once per process. */
export function ensureCoreOntology(): void {
  const db = getDb();
  const count = db.prepare("SELECT COUNT(*) AS n FROM nexus_ontology WHERE layer <= 2").get() as { n: number };
  if (Number(count.n) > 0) return;
  for (const typeDef of CORE_ONTOLOGY) saveOntologyType(typeDef);
}
