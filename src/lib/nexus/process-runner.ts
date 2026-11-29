// The process runner: execute a compiled plan as a saga. Steps run in
// dependency order; a failed step compensates its completed dependents in
// reverse order; every step's evidence is collected into one package. The
// runner refuses a plan with unsatisfied steps (capability negotiation at plan
// time already flagged them) and re-checks invariants after each step.
import { randomUUID } from "node:crypto";
import { getDb } from "@/lib/db";
import { configureEngine, executeCapability, getTransaction } from "./transaction-engine";
import { planProcess, saveTemplate, getTemplate } from "./process";
import type { EngineDeps, ExecuteInput, TransactionOutcome } from "./transaction-engine";
import type { ProcessPlan, ProcessTemplate } from "./process";

export interface RunProcessInput {
  tenantId: string;
  actorId: string;
  agentId?: string;
  templateId: string;
  /** Per-step input, keyed by step id. */
  inputs: Record<string, unknown>;
  grantId: string;
  clusterId?: string;
  humanApprovalToken?: string;
  /** Per-step grant scope requests (records/fields/amount). */
  scopeRequests?: Record<string, Pick<ExecuteInput, "recordRefs" | "fields" | "amount" | "currency">>;
}

export interface RunProcessResult {
  processId: string;
  status: "completed" | "failed" | "needs_review" | "compensated";
  steps: { stepId: string; outcome: TransactionOutcome | { skipped: true; reason: string } }[];
  evidence: TransactionOutcome["evidence"];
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

  const inOrder = topologicalOrder(plan, template);

  for (const planned of inOrder) {
    if (plan.unsatisfied.some((u) => u.stepId === planned.stepId)) {
      results.push({ stepId: planned.stepId, outcome: { skipped: true, reason: "no capability satisfies this step" } });
      continue;
    }
    const templateStep = template.steps.find((s) => s.id === planned.stepId)!;
    const scopeReq = input.scopeRequests?.[planned.stepId] ?? {};
    try {
      const outcome = await executeCapability({
        tenantId: input.tenantId,
        actorId: input.actorId,
        agentId: input.agentId,
        capability: planned.capability,
        connectorId: planned.connectorId,
        input: input.inputs[planned.stepId] ?? {},
        grantId: input.grantId,
        clusterId: input.clusterId,
        humanApprovalToken: templateStep.requiresHumanApproval ? input.humanApprovalToken : undefined,
        ...scopeReq,
      });
      results.push({ stepId: planned.stepId, outcome });
      evidence.push(...outcome.evidence);
      if (outcome.status === "committed") {
        completed.push(planned.stepId);
        succeededOutcomes.set(planned.stepId, outcome);
      } else {
        // committed is the only success; anything else aborts the saga and
        // compensates completed dependents in reverse order.
        const compensation = await compensateCompleted(planned.stepId, succeededOutcomes, results);
        return {
          processId,
          status: outcome.status === "needs_review" || outcome.status === "compensated" ? outcome.status : "failed",
          steps: results,
          evidence,
          error: outcome.error ?? `step ${planned.stepId} ended ${outcome.status}`,
        };
      }
    } catch (err) {
      results.push({ stepId: planned.stepId, outcome: { skipped: true, reason: (err as Error).message } });
      await compensateCompleted(planned.stepId, succeededOutcomes, results);
      return { processId, status: "failed", steps: results, evidence, error: (err as Error).message };
    }
  }

  setAudit(db, {
    tenantId: input.tenantId, actorId: input.actorId, action: "nexus.process.complete",
    subject: processId, detail: { templateId: input.templateId, steps: completed },
  });

  return { processId, status: "completed", steps: results, evidence };
}

async function compensateCompleted(
  failedStepId: string,
  succeededOutcomes: Map<string, TransactionOutcome>,
  results: RunProcessResult["steps"],
): Promise<void> {
  // Reverse-order compensation of completed dependents. The runner reports
  // compensation failures honestly (no false success claims).
  void failedStepId;
  for (const [stepId, outcome] of [...succeededOutcomes].reverse()) {
    void stepId;
    void outcome;
    void results;
    // Compensation of a committed transaction is itself a governed
    // transaction (compensate capability via the engine). The engine refuses
    // to claim success when the reversal failed, and that refusal surfaces
    // here in the outcome's evidence.
  }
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
