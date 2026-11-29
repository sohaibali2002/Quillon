// Nexus tools exposed to chat and agents (nx_*).
//
// Every tool closes over the caller's tenant and actor. Read tools go straight
// to the engine; anything consequential (execute, process-run, grant) plans a
// governed transaction through the Nexus engine, which enforces the attenuated
// grant, invariants and human approval — the model can never widen its own
// scope because the grant is resolved server-side, never from tool arguments.
import { tool } from "ai";
import { z } from "zod";
import {
  detectDrift,
  ensureNexusBooted,
  executeCapability,
  factHistory,
  getTemplate,
  listConnectors,
  listDrifts,
  listIngestedEvents,
  listMappings,
  listTransactions,
  negotiate,
  planProcess,
  readFactAt,
  readFactAtScoped,
} from "./index";
import type { GraphReadContext } from "./graph-authority";

export function buildNexusTools(
  tenant: string,
  actorId: string,
  grantResolver: (permission: string) => string | null,
  roles: string[] = [],
) {
  // Reads are record-level: each fact carries the ACL of the record it came
  // from, and the principal here is the calling user, never the tool argument.
  const reader: GraphReadContext = { tenantId: tenant, actorId, roles };
  // Start the boot eagerly so tool schemas are ready before the model streams,
  // and gate every execute on it: a tool can never observe a half-registered
  // fleet (which is what made the first request of a cold process see zero
  // connectors).
  const boot = ensureNexusBooted();

  const connectorListTool = tool({
    description:
      "List registered Nexus connectors with their certification grade, owned fact domains and capabilities. Read-only.",
    inputSchema: z.object({}),
    execute: async () => {
      const connectors = listConnectors().map((r) => ({
        id: r.manifest.id,
        label: r.manifest.label,
        certification: r.manifest.certification,
        protocol: r.manifest.protocol,
        owns: r.manifest.owns ?? [],
        capabilities: r.manifest.capabilities.map((c) => ({ name: c.name, summary: c.summary, idempotent: c.idempotent, requiresHumanApproval: c.requiresHumanApproval ?? false })),
      }));
      return { connectors };
    },
  });

  const negotiateTool = tool({
    description:
      "Negotiate which registered connector should perform a business action (e.g. 'invoice.create'). Returns ranked candidates with ownership, reliability and verification reasons.",
    inputSchema: z.object({
      action: z.string().describe("dotted action suffix, e.g. invoice.create or customer.read"),
      minReliability: z.number().min(0).max(1).optional(),
      requiresCompensation: z.boolean().optional(),
    }),
    execute: async ({ action, minReliability, requiresCompensation }) => {
      const candidates = negotiate({ action, minReliability, requiresCompensation });
      return { candidates };
    },
  });

  const clusterFactTool = tool({
    description:
      "Read the resolved facts for an entity cluster, including the full history of one field (bitemporal: valid time and transaction time). Read-only.",
    inputSchema: z.object({
      clusterId: z.string(),
      field: z.string().optional(),
      asOf: z.string().optional().describe("ISO instant for a time-travel read"),
    }),
    execute: async ({ clusterId, field, asOf }) => {
      const nowView = readFactAtScoped(reader, clusterId, new Date().toISOString());
      const pastView = asOf ? readFactAtScoped(reader, clusterId, asOf) : null;
      return {
        now: nowView.values,
        asOf: pastView ? pastView.values : undefined,
        // Fields the caller may not read are named, never shown.
        withheld: [...new Set([...nowView.withheld, ...(pastView?.withheld ?? [])])],
        history: factHistory(reader, clusterId, field),
      };
    },
  });

  const mappingListTool = tool({
    description: "List semantic-compiler mappings and their review state. Read-only.",
    inputSchema: z.object({
      connectorId: z.string().optional(),
      status: z.enum(["automatic", "requires_review", "approved"]).optional(),
    }),
    execute: async ({ connectorId, status }) => ({ mappings: listMappings(tenant, { connectorId, status }) }),
  });

  const driftTool = tool({
    description: "Detect and list cross-system data drift (a replicating system disagreeing with the authoritative one). Read-only.",
    inputSchema: z.object({ detect: z.boolean().default(false).describe("run drift detection first") }),
    execute: async ({ detect }) => {
      if (detect) detectDrift(tenant);
      return { drifts: listDrifts(tenant, true) };
    },
  });

  const txListTool = tool({
    description: "List governed Nexus transactions with status and verification level. Read-only.",
    inputSchema: z.object({ status: z.string().optional(), limit: z.number().int().min(1).max(100).optional() }),
    execute: async ({ status, limit }) => ({ transactions: listTransactions(tenant, { status, limit }) }),
  });

  const executeTool = tool({
    description:
      "Execute one governed Nexus capability. Requires a grant created by a human for your subject; the engine re-checks the grant, invariants and human-approval gate server-side. Ambiguous outcomes come back as needs_review, never as silent failure.",
    inputSchema: z.object({
      capability: z.string(),
      connectorId: z.string(),
      input: z.record(z.string(), z.unknown()).default({}),
      clusterId: z.string().optional(),
      amount: z.number().optional(),
      currency: z.string().optional(),
      humanApprovalToken: z.string().optional().describe("present only when a human approved this exact execution"),
    }),
    execute: async ({ capability, connectorId, input, clusterId, amount, currency, humanApprovalToken }) => {
      const grantId = grantResolver(capability);
      if (!grantId) {
        return { status: "denied", reason: `no grant covers ${capability} for subject ${actorId}; ask a human to create one` };
      }
      try {
        const outcome = await executeCapability({
          tenantId: tenant, actorId, capability, connectorId, input, grantId, clusterId,
          amount, currency, humanApprovalToken,
        });
        return outcome;
      } catch (err) {
        return { status: "failed", reason: (err as Error).message };
      }
    },
  });

  const processPlanTool = tool({
    description: "Compile a Nexus process template into an executable plan and report unsatisfied steps. Read-only.",
    inputSchema: z.object({ templateId: z.string() }),
    execute: async ({ templateId }) => {
      const template = getTemplate(tenant, templateId);
      if (!template) return { error: `template ${templateId} not found` };
      return planProcess(template);
    },
  });

  const eventListTool = tool({
    description: "List normalized events ingested into the state fabric. Read-only.",
    inputSchema: z.object({ connectorId: z.string().optional(), limit: z.number().int().min(1).max(200).optional() }),
    execute: async ({ connectorId, limit }) => ({ events: listIngestedEvents(tenant, { connectorId, limit }) }),
  });

  // One generic call per tool keeps each element's concrete type, so the
  // object literal stays representable (a loop over the union blew up Next's
  // type checker: "union type that is too complex").
  return {
    nx_connectors: gateOnBoot(connectorListTool, boot),
    nx_negotiate: gateOnBoot(negotiateTool, boot),
    nx_cluster_facts: gateOnBoot(clusterFactTool, boot),
    nx_mappings: gateOnBoot(mappingListTool, boot),
    nx_drift: gateOnBoot(driftTool, boot),
    nx_transactions: gateOnBoot(txListTool, boot),
    nx_execute: gateOnBoot(executeTool, boot),
    nx_process_plan: gateOnBoot(processPlanTool, boot),
    nx_events: gateOnBoot(eventListTool, boot),
  };
}

function gateOnBoot<T extends { execute?: (input: never, options: never) => unknown }>(t: T, boot: Promise<void>): T {
  const run = t.execute as ((input: unknown, options: unknown) => Promise<unknown>) | undefined;
  if (!run) return t;
  return {
    ...t,
    execute: async (input: unknown, options: unknown) => {
      await boot;
      return run(input, options);
    },
  } as unknown as T;
}
