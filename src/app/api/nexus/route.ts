// Quillon Nexus API.
//
// One tenant-scoped surface for the interoperability engine: ontology,
// connectors, semantic compilation and mapping review, entity resolution and
// the knowledge graph, event ingestion, reconciliation, authority (grants),
// the transaction engine, process templates and runs, and capability
// negotiation. The guard authenticates and applies RBAC before any handler
// runs; every mutation is audited; every read is filtered by tenant.
import { z } from "zod";
import { guard, audit } from "@/lib/guard";
import { principalForSession } from "@/lib/rbac";
import { enforceRateLimit } from "@/lib/rate-limit";
import { tenantScope } from "@/lib/tenant-context";
import {
  approveMapping,
  compileMapping,
  createGrant,
  createBackend,
  detectDrift,
  ensureNexusBooted,
  factHistory,
  getConnector,
  getTransaction,
  GrantDeniedError,
  ingestEvent,
  ingestFacts,
  listConnectors,
  listDrifts,
  listGraphConflicts,
  listIngestedEvents,
  listGrants,
  listMappings,
  listTransactions,
  markRepaired,
  mergeClusters,
  mintIngestionToken,
  negotiate,
  planProcess,
  persistMappings,
  readFactAt,
  readFactAtScoped,
  registerConnector,
  rejectMapping,
  resolveEntity,
  revokeGrant,
  runProcess,
  saveTemplate,
  getTemplate,
  listTemplates,
  lockedFieldsCovered,
  salesforceConnector,
  netsuiteConnector,
  quickbooksConnector,
  sapConnector,
  unmergeMember,
} from "@/lib/nexus";
import { listOntologyTypes } from "@/lib/nexus/ontology";

export const maxDuration = 60;

const opSchema = z.enum([
  "status",
  "ontology-list",
  "connector-register",
  "connector-list",
  "connector-get",
  "compile",
  "mapping-approve",
  "mapping-reject",
  "mapping-list",
  "entity-resolve",
  "cluster-history",
  "ingestion-token",
  "cluster-merge",
  "cluster-unmerge",
  "event-ingest",
  "event-list",
  "reconcile-detect",
  "reconcile-list",
  "reconcile-repair",
  "grant-create",
  "grant-revoke",
  "grant-list",
  "tx-execute",
  "tx-get",
  "tx-list",
  "template-save",
  "template-get",
  "template-list",
  "template-plan",
  "process-run",
  "negotiate",
]);

const stringArray = z.array(z.string()).optional();

const bodySchema = z.object({
  op: opSchema,
  args: z.record(z.string(), z.unknown()).default({}),
});

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

function problem(message: string, status = 400, extra?: Record<string, unknown>): Response {
  return Response.json({ error: { code: `nexus_${status}`, message, ...extra } }, { status });
}

export async function POST(req: Request) {
  const gate = await guard(req, { role: "member" });
  if (gate instanceof Response) return gate;
  const limit = enforceRateLimit(gate.sub ?? "anon", "nexus", 30, 60_000);
  if (limit) return limit;

  let parsed: z.infer<typeof bodySchema>;
  try {
    parsed = bodySchema.parse(await req.json());
  } catch (err) {
    return problem(`invalid request: ${(err as Error).message}`, 400);
  }

  const tenant = tenantScope();
  const principal = principalForSession(gate);
  const actorId = gate.sub ?? principal.owner;
  await ensureNexusBooted();

  const args = parsed.args;
  const str = (key: string, required = true): string => {
    const value = args[key];
    if (required && (typeof value !== "string" || !value)) throw new Error(`args.${key} is required`);
    return typeof value === "string" ? value : "";
  };
  const num = (key: string): number | undefined => (typeof args[key] === "number" ? (args[key] as number) : undefined);

  try {
    switch (parsed.op) {
      case "status": {
        const connectors = listConnectors().map((r) => ({
          id: r.manifest.id,
          version: r.manifest.version,
          label: r.manifest.label,
          certification: r.manifest.certification,
          protocol: r.manifest.protocol,
          generated: r.manifest.generated ?? false,
          owns: r.manifest.owns ?? [],
          capabilities: r.manifest.capabilities.map((c) => ({
            name: c.name, permission: c.permission, idempotent: c.idempotent,
            verificationLevel: c.verificationLevel, dataAuthority: c.dataAuthority,
            requiresHumanApproval: c.requiresHumanApproval ?? false,
          })),
        }));
        return json({ tenant, connectors, ontologyTypes: listOntologyTypes().map((t) => t.id) });
      }

      case "ontology-list": {
        return json({ types: listOntologyTypes() });
      }

      case "connector-register": {
        // Reference fleet re-registration: only the bundled adapters may be
        // registered through the API; arbitrary code registration happens in
        // the server-side SDK, not over HTTP.
        const id = str("id");
        const fleet: Record<string, () => ReturnType<typeof salesforceConnector>> = {
          "salesforce-crm": () => salesforceConnector(createBackend()),
          "netsuite-erp": () => netsuiteConnector(createBackend()),
          "quickbooks-accounting": () => quickbooksConnector(createBackend()) as unknown as ReturnType<typeof salesforceConnector>,
          "sap-s4": () => sapConnector(createBackend()) as unknown as ReturnType<typeof salesforceConnector>,
        };
        const factory = fleet[id];
        if (!factory) return problem(`unknown reference connector ${id}; custom connectors register via the SDK`, 404);
        const registered = registerConnector(factory());
        audit(req, gate, "nexus.connector.register", "nexus", { connector: id });
        return json({ connector: { id: registered.manifest.id, label: registered.manifest.label } });
      }

      case "connector-list": {
        return json({
          connectors: listConnectors().map((r) => ({
            id: r.manifest.id, label: r.manifest.label, certification: r.manifest.certification,
            capabilities: r.manifest.capabilities.length,
          })),
        });
      }

      case "connector-get": {
        const registered = getConnector(str("id"));
        if (!registered) return problem("connector not found", 404);
        return json({
          manifest: {
            ...registered.manifest,
            entities: registered.manifest.entities.map((e) => ({ id: e.id, ontologyType: e.ontologyType, sourceType: e.sourceType })),
            capabilities: registered.manifest.capabilities.map((c) => ({
              name: c.name, version: c.version, summary: c.summary, permission: c.permission,
              idempotent: c.idempotent, verificationLevel: c.verificationLevel,
              dataAuthority: c.dataAuthority, requiresHumanApproval: c.requiresHumanApproval ?? false,
              preconditions: c.preconditions ?? [], compensation: c.compensation?.name ?? null,
            })),
          },
        });
      }

      case "compile": {
        const report = compileMapping({
          tenantId: tenant,
          connectorId: str("connectorId"),
          sourceType: str("sourceType"),
          ontologyType: str("ontologyType"),
          rawFields: (args.rawFields as { name: string; type?: string; description?: string }[]) ?? [],
        });
        persistMappings(report, tenant);
        return json(report);
      }

      case "mapping-approve": {
        approveMapping(tenant, str("id"), actorId);
        audit(req, gate, "nexus.mapping.approve", "nexus", { mapping: str("id") });
        return json({ ok: true });
      }

      case "mapping-reject": {
        rejectMapping(tenant, str("id"), actorId);
        audit(req, gate, "nexus.mapping.reject", "nexus", { mapping: str("id") });
        return json({ ok: true });
      }

      case "mapping-list": {
        return json({
          mappings: listMappings(tenant, {
            connectorId: typeof args.connectorId === "string" ? args.connectorId : undefined,
            status: typeof args.status === "string" ? args.status : undefined,
          }),
        });
      }

      case "entity-resolve": {
        const entity = args.entity as {
          ontologyType: string; sourceType: string; sourceId: string;
          fields: Record<string, unknown>; extensions?: Record<string, unknown>;
          classification?: string;
        };
        if (!entity?.ontologyType || !entity.sourceType || !entity.sourceId) {
          return problem("entity.ontologyType, entity.sourceType and entity.sourceId are required");
        }
        const normalized = {
          ontologyType: entity.ontologyType,
          sourceConnector: str("connectorId"),
          sourceType: entity.sourceType,
          sourceId: entity.sourceId,
          fields: entity.fields ?? {},
          extensions: entity.extensions ?? {},
          classification: (entity.classification ?? "INTERNAL") as "INTERNAL",
          // The source record's restriction travels with the fact. Absent
          // means tenant-wide, as before; present means every read is filtered.
          ...(args.acl && typeof args.acl === "object" ? { acl: args.acl as { visibility?: string; readers?: string[] } } : {}),
        };
        const resolved = resolveEntity(tenant, normalized);
        // Writing the graph needs trusted ingestion or an elevated, confirmed
        // human action; a refused write is recorded, not silently dropped.
        const written = ingestFacts(
          { tenantId: tenant, clusterId: resolved.clusterId, entity: normalized },
          {
            tenantId: tenant,
            actorId,
            roles: gate.roles ?? [],
            authority: args.writeAuthority === "elevated" ? "elevated" : "ingestion",
            ingestionToken: typeof args.ingestionToken === "string" ? args.ingestionToken : undefined,
            confirmed: args.confirmed === true,
            reason: typeof args.reason === "string" ? args.reason : undefined,
          },
        );
        audit(req, gate, "nexus.entity.resolve", "nexus", {
          cluster: resolved.clusterId,
          matchedOn: resolved.matchedOn,
          authority: args.writeAuthority === "elevated" ? "elevated" : "ingestion",
          written: written.written,
        });
        return json({ ...resolved, factsWritten: written.written });
      }

      case "cluster-history": {
        const clusterId = str("clusterId");
        const asOf = typeof args.asOf === "string" ? args.asOf : undefined;
        const reader = { tenantId: tenant, actorId, roles: gate.roles ?? [] };
        const nowView = readFactAtScoped(reader, clusterId, new Date().toISOString());
        const pastView = asOf ? readFactAtScoped(reader, clusterId, asOf) : null;
        return json({
          now: nowView.values,
          asOf: pastView ? pastView.values : undefined,
          withheld: [...new Set([...nowView.withheld, ...(pastView?.withheld ?? [])])],
          history: factHistory(reader, clusterId, typeof args.field === "string" ? args.field : undefined),
          conflicts: listGraphConflicts(reader, clusterId),
        });
      }

      case "ingestion-token": {
        const minted = mintIngestionToken(
          { tenant, actor: actorId, roles: gate.roles ?? [] },
          str("connectorId"),
          { ttlMs: typeof args.ttlSeconds === "number" ? args.ttlSeconds * 1000 : undefined },
        );
        audit(req, gate, "nexus.ingestion.token", "nexus", { connector: str("connectorId"), expires: minted.expires_at });
        return json(minted);
      }

      case "cluster-merge": {
        mergeClusters(tenant, str("fromClusterId"), str("intoClusterId"), actorId);
        audit(req, gate, "nexus.cluster.merge", "nexus", { from: str("fromClusterId"), into: str("intoClusterId") });
        return json({ ok: true });
      }

      case "cluster-unmerge": {
        const newClusterId = unmergeMember(tenant, str("clusterId"), str("connectorId"), str("sourceType"), str("sourceId"));
        audit(req, gate, "nexus.cluster.unmerge", "nexus", { cluster: str("clusterId"), newCluster: newClusterId });
        return json({ clusterId: newClusterId });
      }

      case "event-ingest": {
        const result = ingestEvent(tenant, {
          connectorId: str("connectorId"),
          sourceEventId: str("sourceEventId"),
          normalizedEvent: str("normalizedEvent"),
          occurredAt: typeof args.occurredAt === "string" ? args.occurredAt : new Date().toISOString(),
          payload: (args.payload as Record<string, unknown>) ?? {},
        });
        return json(result);
      }

      case "event-list": {
        return json({
          events: listIngestedEvents(tenant, {
            connectorId: typeof args.connectorId === "string" ? args.connectorId : undefined,
            normalizedEvent: typeof args.normalizedEvent === "string" ? args.normalizedEvent : undefined,
            limit: num("limit"),
          }),
        });
      }

      case "reconcile-detect": {
        const report = detectDrift(tenant);
        audit(req, gate, "nexus.reconcile.detect", "nexus", { drifts: report.drifts.length });
        return json(report);
      }

      case "reconcile-list": {
        return json({ drifts: listDrifts(tenant, args.openOnly !== false) });
      }

      case "reconcile-repair": {
        // Repair is only ever recorded against a committed transaction id: the
        // fix itself must have gone through the engine (no silent overwrites).
        const txId = str("transactionId");
        const tx = getTransaction(tenant, txId);
        if (!tx || tx.transaction.status !== "committed") {
          return problem("repair requires a committed Nexus transaction id", 409);
        }
        markRepaired(tenant, str("id"), txId);
        audit(req, gate, "nexus.reconcile.repair", "nexus", { id: str("id"), tx: txId });
        return json({ ok: true });
      }

      case "grant-create": {
        const grant = createGrant({
          tenantId: tenant,
          subject: str("subject"),
          actorId: str("actorId"),
          permission: str("permission"),
          scope: (args.scope ?? {}) as Record<string, never>,
          createdBy: actorId,
        });
        audit(req, gate, "nexus.grant.create", "nexus", { grant: grant.grantId, subject: grant.subject, permission: grant.permission });
        return json({ grant });
      }

      case "grant-revoke": {
        revokeGrant(tenant, str("id"));
        audit(req, gate, "nexus.grant.revoke", "nexus", { grant: str("id") });
        return json({ ok: true });
      }

      case "grant-list": {
        return json({ grants: listGrants(tenant, typeof args.subject === "string" ? args.subject : undefined) });
      }

      case "tx-execute": {
        try {
          const outcome = await import("@/lib/nexus/transaction-engine").then((m) =>
            m.executeCapability({
              tenantId: tenant,
              actorId,
              agentId: typeof args.agentId === "string" ? args.agentId : undefined,
              capability: str("capability"),
              connectorId: str("connectorId"),
              input: args.input ?? {},
              grantId: str("grantId"),
              clusterId: typeof args.clusterId === "string" ? args.clusterId : undefined,
              recordRefs: stringArray.parse(args.recordRefs ?? undefined),
              fields: stringArray.parse(args.fields ?? undefined),
              amount: num("amount"),
              currency: typeof args.currency === "string" ? args.currency : undefined,
              humanApprovalToken: typeof args.humanApprovalToken === "string" ? args.humanApprovalToken : undefined,
              timeoutMs: num("timeoutMs"),
            }),
          );
          audit(req, gate, "nexus.tx.execute", "nexus", { tx: outcome.transactionId, status: outcome.status, capability: str("capability") });
          return json(outcome);
        } catch (err) {
          if (err instanceof GrantDeniedError) return problem(`grant denied: ${err.message}`, 403);
          if ((err as Error).name === "TransactionRejected") return problem((err as Error).message, 422, { rejected: true });
          throw err;
        }
      }

      case "tx-get": {
        const tx = getTransaction(tenant, str("id"));
        if (!tx) return problem("transaction not found", 404);
        return json(tx);
      }

      case "tx-list": {
        return json({
          transactions: listTransactions(tenant, {
            status: typeof args.status === "string" ? args.status : undefined,
            limit: num("limit"),
          }),
        });
      }

      case "template-save": {
        const saved = saveTemplate({
          id: str("id"),
          tenantId: tenant,
          name: str("name"),
          description: typeof args.description === "string" ? args.description : "",
          steps: (args.steps as never) ?? [],
          invariants: (args.invariants as string[]) ?? [],
          requiresHumanApproval: (args.requiresHumanApproval as string[]) ?? [],
          createdBy: actorId,
        });
        audit(req, gate, "nexus.template.save", "nexus", { template: saved.id });
        return json({ template: saved });
      }

      case "template-get": {
        const template = getTemplate(tenant, str("id"));
        if (!template) return problem("template not found", 404);
        return json({ template });
      }

      case "template-list": {
        return json({ templates: listTemplates(tenant) });
      }

      case "template-plan": {
        const template = getTemplate(tenant, str("id"));
        if (!template) return problem("template not found", 404);
        const plan = planProcess(template, {
          minDataAuthority: num("minDataAuthority"),
          minReliability: num("minReliability"),
          minVerificationLevel: num("minVerificationLevel"),
        });
        return json(plan);
      }

      case "process-run": {
        const result = await runProcess({
          tenantId: tenant,
          actorId,
          agentId: typeof args.agentId === "string" ? args.agentId : undefined,
          templateId: str("templateId"),
          inputs: (args.inputs as Record<string, unknown>) ?? {},
          grantId: str("grantId"),
          clusterId: typeof args.clusterId === "string" ? args.clusterId : undefined,
          humanApprovalToken: typeof args.humanApprovalToken === "string" ? args.humanApprovalToken : undefined,
          scopeRequests: (args.scopeRequests as never) ?? undefined,
        });
        audit(req, gate, "nexus.process.run", "nexus", { process: result.processId, status: result.status, template: str("templateId") });
        return json(result);
      }

      case "negotiate": {
        const candidates = negotiate({
          action: str("action"),
          minDataAuthority: num("minDataAuthority"),
          minReliability: num("minReliability"),
          minVerificationLevel: num("minVerificationLevel"),
          requiresCompensation: args.requiresCompensation === true,
        });
        return json({ candidates });
      }

      default:
        return problem(`unsupported op ${String(parsed.op)}`, 400);
    }
  } catch (err) {
    const message = (err as Error).message ?? "unexpected error";
    if (message.includes("is required") || message.includes("invalid") || message.includes("unknown")) {
      return problem(message, 400);
    }
    if (message.includes("not found")) return problem(message, 404);
    return problem(message, 500);
  }
}

export async function GET(req: Request) {
  const gate = await guard(req, { role: "viewer" });
  if (gate instanceof Response) return gate;
  const tenant = tenantScope();
  await ensureNexusBooted();
  return json({
    module: "nexus",
    tenant,
    connectors: listConnectors().map((r) => r.manifest.id),
    capabilities: listConnectors().flatMap((r) => r.manifest.capabilities.map((c) => c.name)).length,
    lockedFieldsCovered: lockedFieldsCovered(tenant, "salesforce-crm", "crm.customer"),
  });
}

// Tests exercise grant attenuation and the ontology through `@/lib/nexus/*`
// directly. A route module may only export route handlers, so nothing here is
// re-exported for tests.
