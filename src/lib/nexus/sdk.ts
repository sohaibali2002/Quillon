// The Nexus Integration SDK: the developer-facing framework for building
// connectors. A connector package defines entities, capabilities, mappings,
// events, policies, verification and compensation as typed declarations; the
// SDK validates them and hands them to the capability registry. Nothing here
// executes a vendor call — the declared `execute` functions run inside the
// governed execution engine only (principle 1).
import { createHash } from "node:crypto";
import { assertWithinScope } from "./authority";
import type {
  CapabilityDefinition,
  ConnectorManifest,
  CredentialBroker,
  EntityDefinition,
  EventDefinition,
  ExecutionContext,
  InvariantDefinition,
  JsonSchema,
  MappingDefinition,
  NexusConnector,
  NormalizedEntity,
} from "./types";

export interface ConnectorPackageInput {
  manifest: Omit<ConnectorManifest, "entities" | "capabilities" | "events" | "invariants"> & {
    entities?: EntityDefinition[];
    capabilities?: CapabilityDefinition[];
    events?: EventDefinition[];
    invariants?: InvariantDefinition[];
  };
}

export class NexusSdkError extends Error {}

/** Validate a JSON-schema-shaped contract: object types need properties. */
export function validateContract(schema: JsonSchema, path = "schema"): string[] {
  const problems: string[] = [];
  if (!schema || typeof schema !== "object") return [`${path}: not an object`];
  if (schema.type === "object" && schema.properties && typeof schema.properties !== "object") {
    problems.push(`${path}: object with malformed properties`);
  }
  for (const [name, sub] of Object.entries(schema.properties ?? {})) {
    problems.push(...validateContract(sub, `${path}.${name}`));
  }
  if (schema.type === "array" && schema.items) problems.push(...validateContract(schema.items, `${path}[]`));
  return problems;
}

export function validateCapability(cap: CapabilityDefinition): string[] {
  const problems: string[] = [];
  if (!/^[a-z0-9]+(\.[a-z0-9]+){2,}$/.test(cap.name)) {
    problems.push(`capability name "${cap.name}" must be dotted business name (domain.object.verb)`);
  }
  if (!cap.permission) problems.push(`capability ${cap.name}: missing permission`);
  problems.push(...validateContract(cap.inputSchema, `${cap.name}.input`));
  problems.push(...validateContract(cap.outputSchema, `${cap.name}.output`));
  if (cap.dataAuthority < 0 || cap.dataAuthority > 1) problems.push(`capability ${cap.name}: dataAuthority out of range`);
  if (cap.reliability < 0 || cap.reliability > 1) problems.push(`capability ${cap.name}: reliability out of range`);
  if (cap.requiresHumanApproval && !cap.compensation) {
    problems.push(`capability ${cap.name}: human-approved capabilities must declare compensation`);
  }
  return problems;
}

/** Structural input validation against a capability contract before execution. */
export function validateAgainstContract(value: unknown, schema: JsonSchema, path = "input"): string[] {
  const problems: string[] = [];
  if (schema.type === "object" && typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    for (const req of schema.required ?? []) {
      if (!(req in obj)) problems.push(`${path}.${req}: required`);
    }
    for (const [name, sub] of Object.entries(schema.properties ?? {})) {
      if (name in obj) problems.push(...validateAgainstContract(obj[name], sub, `${path}.${name}`));
    }
  }
  if (schema.type === "string" && typeof value !== "string") problems.push(`${path}: expected string`);
  if (schema.type === "number" && typeof value !== "number") problems.push(`${path}: expected number`);
  if (schema.type === "boolean" && typeof value !== "boolean") problems.push(`${path}: expected boolean`);
  if (schema.type === "array" && !Array.isArray(value)) problems.push(`${path}: expected array`);
  return problems;
}

/**
 * Build a connector package. Generated packages (compiler output) are capped:
 * no write capability survives `generated: true` until a developer flips the
 * flag after review (principle 11).
 */
export function defineConnector(input: ConnectorPackageInput): NexusConnector {
  const manifest: ConnectorManifest = {
    ...input.manifest,
    entities: input.manifest.entities ?? [],
    capabilities: input.manifest.capabilities ?? [],
    events: input.manifest.events ?? [],
    invariants: input.manifest.invariants ?? [],
  };
  if (!/^[a-z][a-z0-9-]*$/.test(manifest.id)) {
    throw new NexusSdkError(`connector id "${manifest.id}" must be kebab-case`);
  }
  for (const entity of manifest.entities) {
    if (!entity.ontologyType) throw new NexusSdkError(`entity ${entity.id}: missing ontologyType`);
    if (typeof entity.mapFromSource !== "function") {
      throw new NexusSdkError(`entity ${entity.id}: mapFromSource must be a function`);
    }
  }
  for (const cap of manifest.capabilities) {
    const problems = validateCapability(cap);
    if (problems.length) throw new NexusSdkError(`capability ${cap.name}: ${problems.join("; ")}`);
  }
  if (manifest.generated) {
    const writeCaps = manifest.capabilities.filter((c) => !c.idempotent || /create|update|delete|post|issue/.test(c.name));
    if (writeCaps.length > 0) {
      throw new NexusSdkError(
        `generated connector ${manifest.id} declares write capabilities (${writeCaps.map((c) => c.name).join(", ")}) — review and set generated: false first`,
      );
    }
  }
  return {
    manifest,
    async health() {
      return { connectorId: manifest.id, healthy: true };
    },
  };
}

/** Build the per-call execution context a capability's execute() receives. */
export function buildExecutionContext(args: {
  tenantId: string;
  actorId: string;
  agentId?: string;
  connectorId: string;
  capability: string;
  grant: ExecutionContext["grant"];
  traceId?: string;
  transactionId?: string;
  timeoutMs?: number;
  credentialBroker: CredentialBroker;
  audit: ExecutionContext["audit"];
  signal?: AbortSignal;
}): ExecutionContext {
  const deadline = new Date(Date.now() + (args.timeoutMs ?? 30_000)).toISOString();
  return {
    tenantId: args.tenantId,
    actorId: args.actorId,
    agentId: args.agentId,
    connectorId: args.connectorId,
    capability: args.capability,
    grant: args.grant,
    traceId: args.traceId ?? createHash("sha256").update(`${args.tenantId}:${Date.now()}:${Math.random()}`).digest("hex").slice(0, 24),
    transactionId: args.transactionId,
    deadline,
    idempotencyKey: "",
    signal: args.signal ?? new AbortController().signal,
    guardScope: (request) => assertWithinScope(args.grant.scope, request),
    credentialBroker: args.credentialBroker,
    audit: args.audit,
  };
}

/** Deterministic idempotency key for one capability invocation. */
export function idempotencyKey(tenantId: string, connectorId: string, capability: string, input: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify([tenantId, connectorId, capability, input]))
    .digest("hex")
    .slice(0, 32);
}

export type { MappingDefinition, NormalizedEntity };
