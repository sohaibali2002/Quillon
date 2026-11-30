// Quillon Nexus — shared types for the semantic business interoperability and
// execution framework. A connector contributes connectivity, semantics,
// capabilities, state intelligence and execution guarantees to one shared,
// permission-aware operational model; nothing here talks to a vendor directly.
/** Structural JSON Schema (draft 2020-12 subset) for capability contracts. */
export type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  description?: string;
  additionalProperties?: boolean;
  [key: string]: unknown;
};

export type DataClassification = "PUBLIC" | "INTERNAL" | "CONFIDENTIAL" | "RESTRICTED";

export const CLASSIFICATION_ORDER: Record<DataClassification, number> = {
  PUBLIC: 0,
  INTERNAL: 1,
  CONFIDENTIAL: 2,
  RESTRICTED: 3,
};

export function maxClassification(a: DataClassification, b: DataClassification): DataClassification {
  return CLASSIFICATION_ORDER[a] >= CLASSIFICATION_ORDER[b] ? a : b;
}

export type FactOwnership =
  | "authoritative"
  | "replicated"
  | "derived"
  | "unverified_claim"
  | "conflicting";

export type VerificationLevel = 0 | 1 | 2 | 3 | 4;

/** How a capability may claim completion (see CapabilityDefinition). */
export type CompletionPolicy = "verify" | "acknowledge";

export const VERIFICATION_LEVEL_NAMES: Record<VerificationLevel, string> = {
  0: "acknowledged",
  1: "read-back",
  2: "state-verified",
  3: "cross-system-verified",
  4: "independently-reconciled",
};

export type CertificationGrade =
  | "experimental"
  | "read-only-certified"
  | "operational-certified"
  | "transaction-certified"
  | "enterprise-certified";

export interface ConnectorManifest {
  id: string;
  version: string;
  label: string;
  protocol: "rest" | "graphql" | "soap" | "odata" | "sql" | "webhook" | "simulated";
  /** Certification grade; generated connectors are capped at read-only. */
  certification: CertificationGrade;
  /** True when this connector package was compiler-generated and not yet
   * developer-approved; generated code never receives production writes. */
  generated?: boolean;
  /** Domains this connector owns facts for, e.g. ["crm.customer"]. */
  owns?: string[];
  /** System class this connector acts as ("erp", "crm", "accounting", …).
   * Ontology field ownership is declared per system class, so a connector
   * without a declared system is treated as its own system. */
  system?: string;
  entities: EntityDefinition[];
  capabilities: CapabilityDefinition[];
  events?: EventDefinition[];
  invariants?: InvariantDefinition[];
}

export interface NormalizedEntity {
  ontologyType: string;
  sourceConnector: string;
  sourceType: string;
  sourceId: string;
  fields: Record<string, unknown>;
  /** Vendor fields that do not fit the ontology, preserved as typed extensions. */
  extensions: Record<string, unknown>;
  classification: DataClassification;
  /**
   * The access restriction this record carries in its source system, copied
   * onto every fact so the graph never widens who can see it. Omitted means
   * tenant-wide.
   */
  acl?: { visibility?: string; readers?: string[]; writers?: string[] };
}

export interface EntityDefinition {
  id: string;
  ontologyType: string;
  sourceType: string;
  classification: DataClassification;
  mapFromSource(value: unknown): Promise<NormalizedEntity>;
  mapToSource?(value: NormalizedEntity): Promise<unknown>;
}

export interface MappingDefinition {
  source: string;
  target: string;
  confidence: number;
  status: "automatic" | "requires_review" | "approved" | "rejected";
  reason?: string;
  transform?: (value: unknown) => unknown;
}

export interface CapabilityDefinition {
  /** Dotted business name, e.g. "finance.invoice.create". */
  name: string;
  version: string;
  summary: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  /** Conditions that must hold before execution. */
  preconditions?: string[];
  /** Conditions that must remain true across systems. */
  invariants?: string[];
  /** State changes this capability may cause. */
  effects?: string[];
  /** Required authority name; checked against the grant, never bypassed. */
  permission: string;
  classification: DataClassification;
  idempotent: boolean;
  /** Verification performed by the connector; advertises the achievable level. */
  verificationLevel: VerificationLevel;
  compensation?: { name: string; inputSchema?: JsonSchema };
  /** Relative data authority 0..1 for negotiation (owner of the fact = 1). */
  dataAuthority: number;
  /** Relative reliability 0..1 for negotiation. */
  reliability: number;
  /** Human approval is mandatory before this capability executes. */
  requiresHumanApproval?: boolean;
  /**
   * How completion is judged. `verify` (the default) means the connector must
   * read the result back; `acknowledge` is an explicit, reviewed statement
   * that the upstream system offers no read-back, so an accepted
   * acknowledgement is the strongest evidence available. There is no third
   * value: a capability with neither a verifier nor this declaration can never
   * be reported as committed.
   */
  completionPolicy?: CompletionPolicy;
  execute(input: unknown, ctx: ExecutionContext): Promise<unknown>;
  verify?(input: unknown, output: unknown, ctx: ExecutionContext): Promise<VerificationResult>;
  compensate?(input: unknown, output: unknown, ctx: ExecutionContext): Promise<CompensationResult>;
}

export interface EventDefinition {
  sourceEvent: string;
  normalizedEvent: string;
  normalize(payload: unknown): Promise<NexusEvent>;
}

export interface NexusEvent {
  normalizedEvent: string;
  occurredAt: string;
  payload: Record<string, unknown>;
  entityType?: string;
  entityId?: string;
}

export interface InvariantDefinition {
  name: string;
  description: string;
  severity: "warning" | "critical";
  /** Evaluated against a fact snapshot; must be deterministic and pure. */
  evaluate(ctx: InvariantContext): InvariantResult;
}

export interface InvariantContext {
  tenantId: string;
  facts: FactSnapshot[];
  tx?: { id: string; capability: string; input: unknown };
}

export interface FactSnapshot {
  clusterId: string;
  ontologyType: string;
  field: string;
  value: unknown;
  ownership: FactOwnership;
  authoritySystem: string;
  validFrom: string;
  validTo: string | null;
  classification: DataClassification;
}

export interface InvariantResult {
  holds: boolean;
  detail?: string;
}

export interface VerificationResult {
  level: VerificationLevel;
  passed: boolean;
  details: Record<string, unknown>;
}

export interface CompensationResult {
  compensated: boolean;
  /** Never claim full compensation when a reversal failed. */
  partial: boolean;
  details: Record<string, unknown>;
}

export interface CapabilityGrantScope {
  /** Cluster or source-record refs the grant may touch. */
  recordRefs?: string[];
  fields?: string[];
  maximumAmount?: number;
  currency?: string;
  maxExecutions?: number;
  expiresInSeconds?: number;
  requiresHumanApproval?: boolean;
  /** Ceiling classification this grant may read or emit. */
  classificationCeiling?: DataClassification;
}

/** A scope check made at the connector boundary (`ctx.guardScope`). */
export interface GrantScopeRequest {
  recordRefs?: string[];
  fields?: string[];
  amount?: number;
  currency?: string;
  classification?: DataClassification;
}

export interface CredentialBroker {
  /** Narrowly-scoped, short-lived credential material for one call. The
   * connector never receives the stored secret itself. */
  acquire(connectorId: string, capability: string): Promise<{ token: string; expiresAt: string }>;
}

export interface AuditWriter {
  write(entry: Record<string, unknown>): Promise<void> | void;
}

export interface ExecutionContext {
  tenantId: string;
  actorId: string;
  agentId?: string;
  connectorId: string;
  capability: string;
  grant: GrantRef;
  traceId: string;
  transactionId?: string;
  deadline: string;
  idempotencyKey: string;
  signal: AbortSignal;
  /**
   * The scope guard for the *attenuated* grant this execution runs under:
   * a connector calls it before any effect it can describe (amount, currency,
   * record refs, fields, classification) and an out-of-scope request throws.
   */
  guardScope(request: GrantScopeRequest): void;
  credentialBroker: CredentialBroker;
  audit: AuditWriter;
}

export interface GrantRef {
  grantId: string;
  subject: string;
  actorId: string;
  tenantId: string;
  permission: string;
  scope: CapabilityGrantScope;
  classificationCeiling: DataClassification;
  /** Hash of the execution plan this grant authorizes; re-planning invalidates. */
  planHash?: string;
}

export interface HealthReport {
  connectorId: string;
  healthy: boolean;
  detail?: string;
}

export interface NexusConnector {
  manifest: ConnectorManifest;
  initialize?(ctx: { tenantId: string }): Promise<void>;
  health(): Promise<HealthReport>;
  shutdown?(): Promise<void>;
}
