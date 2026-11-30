// The process runner: execute a compiled plan as a saga. Steps run in
// dependency order, their inputs bind to earlier outputs ($stepId.path), and a
// failed step reverses every completed step — through the governed reversal
// path, one ledger transaction per reversal — before the runner reports. A plan
// with unsatisfied steps is refused before anything executes, so a dependent
// operation can never run without its prerequisite. The runner reports
// partial or failed compensation honestly; it never claims a clean rollback it
// did not achieve.
import { randomUUID } from "node:crypto";
import { getDb } from "@/lib/db";
import { configureEngine, executeCapability, reverseTransaction } from "./transaction-engine";
import { planProcess, getTemplate } from "./process";
import type { EngineDeps, ExecuteInput, TransactionOutcome } from "./transaction-engine";
import type { ProcessPlan, ProcessTemplate } from "./process";
import type { ReversalOutcome } from "./transaction-engine";

export interface RunProcessInput {
  tenantId: string;
  actorId: string;
  agentId?: string;
  templateId: string;
  /** Per-step input, keyed by step id. Values may reference earlier outputs as "$stepId.path". */
  inputs: Record<string, unknown>;
  /** Grant covering every step (use when one grant's permission covers the process). */
  grantId: string;
  /** Per-step grants, overriding grantId for a step (each permission is distinct). */
  grantIds?: Record<string, string>;
  clusterId?: string;
  /** Verified human approvals keyed by step id (each token is single-use). */
  humanApprovalTokens?: Record<string, string>;
  /** Per-step grant scope requests (records/fields/amount). */
  scopeRequests?: Record<string, Pick<ExecuteInput, "recordRefs" | "fields" | "amount" | "currency">>;
}

export interface RunProcessResult {
  processId: string;
  status: "completed" | "failed" | "needs_review" | "compensated";
  steps: { stepId: string; outcome: TransactionOutcome | { skipped: true; reason: string } }[];
  evidence: TransactionOutcome["evidence"];
  /** One entry per reversal attempt, in the order they ran (reverse execution order). */
  compensations: ReversalOutcome[];
  error?: string;
}

export async function runProcess(input: RunProcessInput): Promise<RunProcessResult> {
  const db = getDb();
  const template = getTemplateSafe(input.tenantId, input.templateId);
  if (!template) throw new Error(`template ${input.templateId} not found`);
  const plan: ProcessPlan = planProcess(template);

  const processId = randomUUID();
  const results: RunProcessResult["steps"] = [];
  const evidence: TransactionOutcome["evidence"] = [];
  const completed: string[] = [];
  const succeededOutcomes = new Map<string, TransactionOutcome>();

  // A plan that cannot satisfy every requirement is refused whole: executing
  // the satisfiable half would produce writes with no dependent follow-through.
  if (plan.unsatisfied.length > 0) {
    const detail = plan.unsatisfied.map((u) => `${u.stepId} (${u.action}): ${u.reason}`).join("; ");
    setAudit(db, {
      tenantId: input.tenantId, actorId: input.actorId, action: "nexus.process.refused",
      subject: processId, detail: { templateId: input.templateId, unsatisfied: plan.unsatisfied },
    });
    return {
      processId,
      status: "failed",
      steps: plan.unsatisfied.map((u) => ({ stepId: u.stepId, outcome: { skipped: true as const, reason: u.reason } })),
      evidence,
      compensations: [],
      error: `plan refused: unsatisfiable steps — ${detail}`,
    };
  }

  const inOrder = topologicalOrder(plan, template);

  for (const planned of inOrder) {
    const scopeReq = input.scopeRequests?.[planned.stepId] ?? {};
    try {
      const outcome = await executeCapability({
        tenantId: input.tenantId,
        actorId: input.actorId,
        agentId: input.agentId,
        capability: planned.capability,
        connectorId: planned.connectorId,
        input: bindInput(input.inputs[planned.stepId] ?? {}, succeededOutcomes),
        grantId: input.grantIds?.[planned.stepId] ?? input.grantId,
        clusterId: input.clusterId,
        planHash: plan.planHash,
        // A token is forwarded whenever the caller supplied one for this step:
        // approval may be required by the template or by the capability itself,
        // and the engine is the authority that verifies and consumes it.
        humanApprovalToken: input.humanApprovalTokens?.[planned.stepId],
        ...scopeReq,
      });
      results.push({ stepId: planned.stepId, outcome });
      evidence.push(...outcome.evidence);
      if (outcome.status === "committed") {
        completed.push(planned.stepId);
        succeededOutcomes.set(planned.stepId, outcome);
      } else {
        // committed is the only success; anything else aborts the saga and
        // reverses everything that already committed.
        const compensations = await compensateCompleted(input, planned.stepId, completed, succeededOutcomes, results);
        return {
          processId,
          status: compensationStatus(outcome.status, compensations),
          steps: results,
          evidence,
          compensations,
          error: outcome.error ?? `step ${planned.stepId} ended ${outcome.status}`,
        };
      }
    } catch (err) {
      results.push({ stepId: planned.stepId, outcome: { skipped: true, reason: (err as Error).message } });
      const compensations = await compensateCompleted(input, planned.stepId, completed, succeededOutcomes, results);
      return {
        processId, status: compensationStatus("failed", compensations),
        steps: results, evidence, compensations, error: (err as Error).message,
      };
    }
  }

  setAudit(db, {
    tenantId: input.tenantId, actorId: input.actorId, action: "nexus.process.complete",
    subject: processId, detail: { templateId: input.templateId, steps: completed, planHash: plan.planHash },
  });

  return { processId, status: "completed", steps: results, evidence, compensations: [] };
}

function compensationStatus(
  failedStatus: TransactionOutcome["status"],
  compensations: ReversalOutcome[],
): RunProcessResult["status"] {
  if (compensations.length === 0) {
    return failedStatus === "needs_review" || failedStatus === "compensated" ? failedStatus : "failed";
  }
  const clean = compensations.every((c) => c.status === "reversed");
  if (clean) return "compensated";
  // Something remains in a system: never call this failed-and-reversed.
  return "needs_review";
}

async function compensateCompleted(
  input: RunProcessInput,
  failedStepId: string,
  completed: string[],
  succeededOutcomes: Map<string, TransactionOutcome>,
  results: RunProcessResult["steps"],
): Promise<ReversalOutcome[]> {
  const compensations: ReversalOutcome[] = [];
  void results;
  for (const stepId of [...completed].reverse()) {
    const outcome = succeededOutcomes.get(stepId);
    if (!outcome) continue;
    try {
      const reversal = await reverseTransaction({
        tenantId: input.tenantId,
        actorId: input.actorId,
        transactionId: outcome.transactionId,
        reason: `process ${failedStepId} failed; reversing completed step ${stepId}`,
      });
      compensations.push(reversal);
    } catch (err) {
      compensations.push({
        transactionId: outcome.transactionId,
        status: "failed",
        details: { error: (err as Error).message },
      });
    }
  }
  return compensations;
}

/**
 * Bind a step's declared input to earlier outputs: a string of the form
 * "$stepId.path.to.value" resolves against that step's committed output;
 * objects and arrays are walked. Unresolvable bindings resolve to `undefined`
 * so the contract check rejects the step instead of writing a placeholder.
 */
function bindInput(raw: unknown, outputs: Map<string, TransactionOutcome>): unknown {
  if (typeof raw === "string" && raw.startsWith("$")) {
    const [stepId, ...path] = raw.slice(1).split(".");
    const outcome = outputs.get(stepId);
    if (!outcome) return undefined;
    let value: unknown = outcome.output;
    for (const key of path) {
      if (value === null || value === undefined) return undefined;
      if (Array.isArray(value)) {
        value = /^\d+$/.test(key) ? value[Number(key)] : undefined;
      } else if (typeof value === "object") {
        value = (value as Record<string, unknown>)[key];
      } else {
        return undefined;
      }
    }
    return value;
  }
  if (Array.isArray(raw)) return raw.map((item) => bindInput(item, outputs));
  if (raw && typeof raw === "object") {
    return Object.fromEntries(Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, bindInput(v, outputs)]));
  }
  return raw;
}

function topologicalOrder(plan: ProcessPlan, template: ProcessTemplate): ProcessPlan["steps"] {
  const order: ProcessPlan["steps"] = [];
  const visited = new Set<string>();
  const visit = (stepId: string): void => {
    if (visited.has(stepId)) return;
    visited.add(stepId);
    const planned = plan.steps.find((s) => s.stepId === stepId)!;
    for (const dep of planned.dependsOn) visit(dep);
    order.push(planned);
  };
  for (const step of template.steps) visit(step.id);
  return order;
}

function getTemplateSafe(tenantId: string, id: string): ProcessTemplate | undefined {
  return getTemplate(tenantId, id);
}

function setAudit(db: ReturnType<typeof getDb>, entry: { tenantId: string; actorId: string; action: string; subject?: string; detail?: unknown }): void {
  db.prepare(
    `INSERT INTO nexus_audit (tenant_id, actor_id, action, subject, detail, trace_id, at)
     VALUES (?, ?, ?, ?, ?, NULL, ?)`,
  ).run(entry.tenantId, entry.actorId, entry.action, entry.subject ?? null, JSON.stringify(entry.detail ?? {}), new Date().toISOString());
}

export function configureNexusEngine(deps: Partial<EngineDeps>): void {
  configureEngine(deps);
}
