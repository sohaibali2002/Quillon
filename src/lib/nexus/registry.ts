// The Nexus capability registry: every capability every registered connector
// contributes, addressable by business name and negotiable by requirement.
// The registry is the only path from an agent, process template or transaction
// to a connector's execute function (principle 1).
import { getDb } from "@/lib/db";
import { ensureCoreOntology } from "./ontology";
import type {
  CapabilityDefinition,
  ConnectorManifest,
  EntityDefinition,
  EventDefinition,
  InvariantDefinition,
  NexusConnector,
} from "./types";

export interface RegisteredConnector {
  connector: NexusConnector;
  manifest: ConnectorManifest;
  registeredAt: string;
}

export interface CapabilityEntry {
  connectorId: string;
  capability: CapabilityDefinition;
}

export interface NegotiationRequirement {
  /** Capability suffix after the domain, e.g. "invoice.create" matches
   * finance.invoice.create. */
  action: string;
  minDataAuthority?: number;
  minReliability?: number;
  minVerificationLevel?: number;
  requiresCompensation?: boolean;
  classificationCeiling?: string;
}

export interface NegotiationCandidate {
  connectorId: string;
  capability: string;
  dataAuthority: number;
  reliability: number;
  verificationLevel: number;
  score: number;
  reasons: string[];
}

const registry = new Map<string, RegisteredConnector>();

export function registerConnector(connector: NexusConnector, tenantId = "system"): RegisteredConnector {
  ensureCoreOntology();
  const db = getDb();
  // Persist the registration decision so the marketplace surface can list it,
  // and so a published-but-untrusted connector is still auditable.
  db.prepare(
    `INSERT INTO nexus_connectors (id, tenant_id, version, label, protocol, certification, generated, owns, registered_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET version=excluded.version, label=excluded.label,
       protocol=excluded.protocol, certification=excluded.certification, generated=excluded.generated,
       owns=excluded.owns, registered_at=excluded.registered_at`,
  ).run(
    connector.manifest.id,
    tenantId,
    connector.manifest.version,
    connector.manifest.label,
    connector.manifest.protocol,
    connector.manifest.certification,
    connector.manifest.generated ? 1 : 0,
    JSON.stringify(connector.manifest.owns ?? []),
    new Date().toISOString(),
  );
  const registered: RegisteredConnector = {
    connector,
    manifest: connector.manifest,
    registeredAt: new Date().toISOString(),
  };
  registry.set(connector.manifest.id, registered);
  return registered;
}

export function unregisterConnector(connectorId: string): void {
  registry.delete(connectorId);
}

export function getConnector(connectorId: string): RegisteredConnector | undefined {
  return registry.get(connectorId);
}

export function listConnectors(): RegisteredConnector[] {
  return [...registry.values()].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
}

export function listCapabilities(): CapabilityEntry[] {
  const out: CapabilityEntry[] = [];
  for (const registered of listConnectors()) {
    for (const capability of registered.manifest.capabilities) {
      out.push({ connectorId: registered.manifest.id, capability });
    }
  }
  return out;
}

export function getCapability(name: string): CapabilityEntry | undefined {
  return listCapabilities().find((e) => e.capability.name === name);
}

export function listEntities(): { connectorId: string; entity: EntityDefinition }[] {
  const out: { connectorId: string; entity: EntityDefinition }[] = [];
  for (const registered of listConnectors()) {
    for (const entity of registered.manifest.entities) out.push({ connectorId: registered.manifest.id, entity });
  }
  return out;
}

export function listEvents(): { connectorId: string; event: EventDefinition }[] {
  const out: { connectorId: string; event: EventDefinition }[] = [];
  for (const registered of listConnectors()) {
    for (const event of registered.manifest.events ?? []) out.push({ connectorId: registered.manifest.id, event });
  }
  return out;
}

export function listInvariants(): { connectorId: string; invariant: InvariantDefinition }[] {
  const out: { connectorId: string; invariant: InvariantDefinition }[] = [];
  for (const registered of listConnectors()) {
    for (const invariant of registered.manifest.invariants ?? []) out.push({ connectorId: registered.manifest.id, invariant });
  }
  return out;
}

/**
 * Capability negotiation: given one business requirement, pick the best
 * contributing connector. A connector that OWNS the fact outranks one that
 * merely replicates it; beyond ownership the score weighs declared data
 * authority, reliability and verification level. Being in the marketplace
 * grants no trust — every requirement must still be met explicitly
 * (principle 13).
 */
export function negotiate(requirement: NegotiationRequirement): NegotiationCandidate[] {
  const candidates: NegotiationCandidate[] = [];
  for (const entry of listCapabilities()) {
    const cap = entry.capability;
    if (!cap.name.endsWith(`.${requirement.action}`) && cap.name !== requirement.action) continue;
    const reasons: string[] = [];
    if (requirement.minDataAuthority !== undefined && cap.dataAuthority < requirement.minDataAuthority) continue;
    if (requirement.minReliability !== undefined && cap.reliability < requirement.minReliability) continue;
    if (requirement.minVerificationLevel !== undefined && cap.verificationLevel < requirement.minVerificationLevel) continue;
    if (requirement.requiresCompensation && !cap.compensation) continue;
    const ownsFact = (getConnector(entry.connectorId)?.manifest.owns ?? []).some(
      (domain) => cap.name.startsWith(domain),
    );
    if (ownsFact) reasons.push("owns the fact domain");
    if (cap.compensation) reasons.push("compensating capability declared");
    if (cap.idempotent) reasons.push("idempotent");
    const score =
      (ownsFact ? 1 : 0) * 3 +
      cap.dataAuthority * 2 +
      cap.reliability +
      cap.verificationLevel * 0.25;
    candidates.push({
      connectorId: entry.connectorId,
      capability: cap.name,
      dataAuthority: cap.dataAuthority,
      reliability: cap.reliability,
      verificationLevel: cap.verificationLevel,
      score: Number(score.toFixed(4)),
      reasons,
    });
  }
  return candidates.sort((a, b) => b.score - a.score);
}
