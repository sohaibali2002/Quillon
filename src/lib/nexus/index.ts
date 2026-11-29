// Nexus module barrel: everything the API route, tools and tests need.
// registry.listEvents (event *definitions*) is renamed away from the barrel —
// state-fabric.listEvents (ingested rows) is the surface that keeps the name.
export * from "./types";
export * from "./ontology";
export * from "./sdk";
export {
  registerConnector,
  unregisterConnector,
  getConnector,
  listConnectors,
  listCapabilities,
  getCapability,
  listEntities,
  listInvariants,
  negotiate,
} from "./registry";
export type { RegisteredConnector, CapabilityEntry, NegotiationRequirement, NegotiationCandidate } from "./registry";
export * from "./semantic-compiler";
export * from "./entity-resolution";
export * from "./graph-authority";
export {
  ingestEvent,
  detectDrift,
  listDrifts,
  markRepaired,
  normalizeWith,
} from "./state-fabric";
export { listEvents as listIngestedEvents } from "./state-fabric";
export type { IngestResult, IngestedEvent, DriftEntry, ReconciliationReport } from "./state-fabric";
export * from "./authority";
export * from "./transaction-engine";
export * from "./process";
export * from "./process-runner";
export * from "./adapters";
export type { SalesforceNexusWithFault, NetSuiteNexusWithFault } from "./adapters";
export { buildNexusTools } from "./tools";

import { ensureCoreOntology } from "./ontology";
import { registerReferenceFleet } from "./adapters";

let bootPromise: Promise<void> | null = null;

/**
 * Idempotent module boot: ontology seed + reference fleet registration.
 *
 * Callers must await it. Concurrent callers share one promise so the fleet is
 * registered exactly once, and a failed boot clears the promise so a later
 * request can retry instead of running against a half-built registry.
 */
export function ensureNexusBooted(): Promise<void> {
  bootPromise ??= (async () => {
    ensureCoreOntology();
    (globalThis as { __nexusRegistry?: unknown }).__nexusRegistry = await import("./registry");
    await registerReferenceFleet();
  })().catch((err: unknown) => {
    bootPromise = null;
    throw err;
  });
  return bootPromise;
}
