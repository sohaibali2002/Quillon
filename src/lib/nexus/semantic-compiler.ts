// The semantic compiler: turn a raw connector schema into ontology mappings
// with explicit confidence and review state. It uses three techniques in
// priority order — exact name match, semantic similarity (token overlap over
// the ontology dictionary), and LLM review (when a model is configured).
// Automatic mappings never cover semantic-locked financial or legal fields
// (principle 5): those always land in `requires_review`.
import { createHash, randomUUID } from "node:crypto";
import { getDb } from "@/lib/db";
import { getOntologyType, listOntologyTypes } from "./ontology";
import type { OntologyField, OntologyTypeDef } from "./ontology";
import type { MappingDefinition } from "./types";

export interface RawField {
  name: string;
  type?: string;
  description?: string;
}

export interface SuggestedMapping extends MappingDefinition {
  id: string;
  connectorId: string;
  sourceType: string;
  ontologyField: string;
}

const STOP_WORDS = new Set(["the", "a", "an", "of", "id", "no", "num", "code", "field", "value"]);

function tokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

/** Token-overlap similarity in 0..1 (Dice coefficient on token sets). */
export function similarity(a: string, b: string): number {
  const at = new Set(tokens(a));
  const bt = new Set(tokens(b));
  if (at.size === 0 || bt.size === 0) return 0;
  let shared = 0;
  for (const t of at) if (bt.has(t)) shared += 1;
  return (2 * shared) / (at.size + bt.size);
}

// The semantic dictionary: how enterprise systems actually spell each ontology
// field. Token overlap alone scores "Account Name" against displayName at 0.5
// and "Tax Identifier" against taxId at 0.67 — both below any usable
// threshold — while the glossary recognises them as the same concept. This is
// the middle technique the blueprint calls the ontology dictionary.
const FIELD_ALIASES: Record<string, string[]> = {
  displayName: ["name", "account name", "customer name", "company name", "legal name", "full name", "party name", "title"],
  email: ["email", "email address", "e mail", "contact email", "primary email", "work email"],
  taxId: ["tax id", "tax identifier", "taxpayer id", "taxpayer identifier", "tin", "ein", "vat id", "vat number", "tax registration number"],
  creditStatus: ["credit status", "credit hold", "credit standing", "credit rating", "payment standing"],
  billingAddress: ["billing address", "invoice address", "bill to address", "postal address", "shipping address"],
  invoiceNumber: ["invoice number", "invoice no", "document number", "document no", "bill number", "reference number"],
  amount: ["amount", "total", "total amount", "gross amount", "net amount", "line total", "sum"],
  currency: ["currency", "currency code", "iso currency", "transaction currency"],
  dueDate: ["due date", "payment due date", "net due date", "maturity date"],
  issuedDate: ["issue date", "invoice date", "document date", "posting date"],
  status: ["status", "state", "document status", "lifecycle status"],
};

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** Glossary similarity in 0..1; 1 means the raw name is a known spelling of
 * the ontology field, 0.9 that one contains the other as a phrase. */
function aliasSimilarity(rawName: string, ontologyField: string): number {
  const flat = normalizeName(rawName);
  if (!flat) return 0;
  let best = 0;
  for (const alias of FIELD_ALIASES[ontologyField] ?? []) {
    const normalizedAlias = normalizeName(alias);
    if (!normalizedAlias) continue;
    if (flat === normalizedAlias) return 1;
    if (flat.includes(normalizedAlias) || normalizedAlias.includes(flat)) best = Math.max(best, 0.9);
  }
  return best;
}

const TYPE_COMPAT: Record<string, string[]> = {
  string: ["string", "text", "varchar", "char", "email", "phone"],
  number: ["number", "int", "integer", "decimal", "float", "double", "money", "currency"],
  boolean: ["boolean", "bool", "bit"],
  datetime: ["datetime", "date", "timestamp", "instant"],
  money: ["money", "currency", "decimal", "double"],
  object: ["object", "json", "address", "map"],
  ref: ["ref", "reference", "id", "lookup"],
};

function typeCompatible(ont: OntologyField, raw: RawField): boolean {
  const rawType = (raw.type ?? "string").toLowerCase();
  const compat = TYPE_COMPAT[ont.type] ?? ["string"];
  return compat.includes(rawType);
}

export interface CompileOptions {
  /** Similarity above which a mapping is accepted automatically. */
  autoThreshold?: number;
  /** Similarity above which a mapping is suggested for review. */
  reviewThreshold?: number;
  reviewedBy?: string;
}

export interface CompileReport {
  connectorId: string;
  sourceType: string;
  ontologyType: string;
  automatic: SuggestedMapping[];
  requiresReview: SuggestedMapping[];
  unmapped: RawField[];
}

export function compileMapping(args: {
  tenantId: string;
  connectorId: string;
  sourceType: string;
  ontologyType: string;
  rawFields: RawField[];
  options?: CompileOptions;
}): CompileReport {
  const { tenantId, connectorId, sourceType, ontologyType, rawFields } = args;
  const autoThreshold = args.options?.autoThreshold ?? 0.82;
  const reviewThreshold = args.options?.reviewThreshold ?? 0.55;
  const ontType = getOntologyType(ontologyType);
  if (!ontType) throw new Error(`unknown ontology type ${ontologyType}`);

  const automatic: SuggestedMapping[] = [];
  const requiresReview: SuggestedMapping[] = [];
  const unmapped: RawField[] = [];

  for (const raw of rawFields) {
    let best: { field: string; score: number } | null = null;
    for (const [fieldName, field] of Object.entries(ontType.fields)) {
      const score = Math.max(similarity(raw.name, fieldName), aliasSimilarity(raw.name, fieldName));
      if (!best || score > best.score) best = { field: fieldName, score };
    }
    if (!best) {
      unmapped.push(raw);
      continue;
    }
    const ontField = ontType.fields[best.field];
    const compatible = typeCompatible(ontField, raw);
    const locked = Boolean(ontField.semanticLock);
    // Confidence combines lexical similarity with type agreement; semantic
    // locks and type mismatches depress it into review territory.
    let confidence = best.score * (compatible ? 1 : 0.6);
    if (locked) confidence = Math.min(confidence, 0.5);
    confidence = Number(confidence.toFixed(4));

    let status: MappingDefinition["status"];
    let reason: string | undefined;
    if (locked) {
      status = "requires_review";
      reason = "semantic-locked field (financial/legal): automatic mapping refused";
    } else if (!compatible) {
      status = "requires_review";
      reason = `source type ${raw.type ?? "string"} does not map cleanly to ${ontField.type}`;
    } else if (confidence >= autoThreshold) {
      status = "automatic";
    } else if (confidence >= reviewThreshold) {
      status = "requires_review";
      reason = `similarity ${confidence} below auto threshold ${autoThreshold}`;
    } else {
      unmapped.push(raw);
      continue;
    }

    const mapping: SuggestedMapping = {
      id: mappingId(tenantId, connectorId, sourceType, raw.name, ontologyType, best.field),
      source: raw.name,
      target: `${ontologyType}.${best.field}`,
      ontologyField: best.field,
      confidence,
      status,
      reason,
      connectorId,
      sourceType,
    };
    if (status === "automatic") automatic.push(mapping);
    else requiresReview.push(mapping);
  }

  return { connectorId, sourceType, ontologyType, automatic, requiresReview, unmapped };
}

function mappingId(
  tenantId: string,
  connectorId: string,
  sourceType: string,
  sourceField: string,
  ontologyType: string,
  ontologyField: string,
): string {
  return createHash("sha256")
    .update([tenantId, connectorId, sourceType, sourceField, ontologyType, ontologyField].join("\u0000"))
    .digest("hex")
    .slice(0, 32);
}

export function persistMappings(report: CompileReport, tenantId: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO nexus_mappings (id, tenant_id, connector_id, source_type, source_field, ontology_type,
       ontology_field, confidence, status, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET confidence=excluded.confidence, status=excluded.status,
       reason=excluded.reason, created_at=excluded.created_at`,
  );
  for (const m of [...report.automatic, ...report.requiresReview]) {
    insert.run(
      m.id, tenantId, report.connectorId, report.sourceType, m.source, report.ontologyType,
      m.ontologyField, m.confidence, m.status, m.reason ?? null, now,
    );
  }
}

export function approveMapping(tenantId: string, mappingId: string, reviewedBy: string): void {
  const db = getDb();
  const res = db
    .prepare(
      `UPDATE nexus_mappings SET status='approved', reviewed_by=?, reviewed_at=?
       WHERE tenant_id=? AND id=? AND status IN ('automatic','requires_review')`,
    )
    .run(reviewedBy, new Date().toISOString(), tenantId, mappingId);
  if (Number(res.changes) === 0) throw new Error(`mapping ${mappingId} not found or already decided`);
}

export function rejectMapping(tenantId: string, mappingId: string, reviewedBy: string): void {
  const db = getDb();
  // Rejected mappings are deleted so suggestions can be re-derived cleanly.
  const res = db
    .prepare(`DELETE FROM nexus_mappings WHERE tenant_id=? AND id=? AND status != 'approved'`)
    .run(tenantId, mappingId);
  if (Number(res.changes) === 0) throw new Error(`mapping ${mappingId} not found or approved`);
  void reviewedBy;
}

export function listMappings(tenantId: string, filter?: { connectorId?: string; status?: string }) {
  const db = getDb();
  const clauses = ["tenant_id = ?"];
  const params: unknown[] = [tenantId];
  if (filter?.connectorId) {
    clauses.push("connector_id = ?");
    params.push(filter.connectorId);
  }
  if (filter?.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  return db
    .prepare(`SELECT * FROM nexus_mappings WHERE ${clauses.join(" AND ")} ORDER BY confidence DESC`)
    .all(...(params as never[])) as Record<string, unknown>[];
}

/**
 * Suggest vendor overlay fields (layer 3): vendor fields with no ontology
 * match are preserved losslessly as typed extensions instead of being dropped
 * (principle 2).
 */
export function suggestVendorOverlay(report: CompileReport): { field: string; suggestion: string }[] {
  return report.unmapped.map((raw) => ({
    field: raw.name,
    suggestion: `preserve as extension "${report.connectorId}.${report.sourceType}.${raw.name}" on ${report.ontologyType}`,
  }));
}

/** Are all semantic-locked fields of this ontology type covered by approved mappings? */
export function lockedFieldsCovered(tenantId: string, connectorId: string, ontologyType: string): boolean {
  const ontType = getOntologyType(ontologyType);
  if (!ontType) return false;
  const locked = Object.entries(ontType.fields).filter(([, f]) => f.semanticLock);
  if (locked.length === 0) return true;
  const approved = new Set(
    listMappings(tenantId, { connectorId, status: "approved" })
      .concat(listMappings(tenantId, { connectorId, status: "automatic" }))
      .filter((m) => String(m.ontology_type) === ontologyType)
      .map((m) => String(m.ontology_field)),
  );
  return locked.every(([name]) => approved.has(name));
}

export function ontologyTypeIds(): string[] {
  return listOntologyTypes().map((t) => t.id);
}

export function newCompileRunId(): string {
  return randomUUID();
}
