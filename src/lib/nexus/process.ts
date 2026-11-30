// Process templates and the planner: declarative cross-system business
// processes compiled into governed sagas. A template names the business
// outcome, the capabilities involved, their order and parallelism, the
// invariants that must hold across systems, and where a human must approve.
// The planner checks that every step is covered by a contributed capability
// (capability negotiation at plan time), and produces a plan the engine can
// execute step by step with per-step grants and evidence.
import { createHash, randomUUID } from "node:crypto";
import { getDb } from "@/lib/db";
import { negotiate } from "./registry";
import type { NegotiationRequirement } from "./registry";

export interface ProcessStep {
  id: string;
  /** Capability name or negotiation requirement. */
  action: string;
  /** Negotiation requirement when the exact capability is not pinned. */
  requirement?: NegotiationRequirement;
  dependsOn: string[];
  /** Fields this step contributes (field ownership gate). */
  contributes?: string[];
  requiresHumanApproval?: boolean;
  /** Compensation to run if this step's failure aborts the process. */
  compensationAction?: string;
}

export interface ProcessTemplate {
  id: string;
  tenantId: string;
  name: string;
  description: string;
  steps: ProcessStep[];
  invariants: string[];
  requiresHumanApproval: string[];
  createdBy: string;
}

export interface PlannedStep {
  stepId: string;
  capability: string;
  connectorId: string;
  dependsOn: string[];
  negotiation: { score: number; reasons: string[] } | null;
}

export interface ProcessPlan {
  planId: string;
  templateId: string;
  steps: PlannedStep[];
  planHash: string;
  /** Steps no connector can satisfy — the plan is not executable until fixed. */
  unsatisfied: { stepId: string; action: string; reason: string }[];
  invariants: string[];
  humanApprovalSteps: string[];
}

export interface PlanOptions {
  minDataAuthority?: number;
  minReliability?: number;
  minVerificationLevel?: number;
}

/**
 * The business requirement a step's action implies. The last two segments are
 * kept (`crm.customer.create` → `customer.create`) so negotiation cannot
 * confuse one business object's verb with another's: `customer.create` and
 * `invoice.create` stay distinct requirements.
 */
export function businessAction(action: string): string {
  const parts = action.split(".").filter(Boolean);
  return parts.slice(-2).join(".");
}

/** Compile a template into a plan; throws only on template structure errors. */
export function planProcess(template: ProcessTemplate, options: PlanOptions = {}): ProcessPlan {
  if (!template.steps.length) throw new Error("template has no steps");
  const seen = new Set<string>();
  for (const step of template.steps) {
    if (seen.has(step.id)) throw new Error(`duplicate step id ${step.id}`);
    seen.add(step.id);
  }
  for (const step of template.steps) {
    for (const dep of step.dependsOn) {
      if (!seen.has(dep)) throw new Error(`step ${step.id} depends on unknown step ${dep}`);
    }
  }
  // Cycle detection (DFS).
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (stepId: string): void => {
    if (done.has(stepId)) return;
    if (visiting.has(stepId)) throw new Error(`cycle involving step ${stepId}`);
    visiting.add(stepId);
    const step = template.steps.find((s) => s.id === stepId)!;
    for (const dep of step.dependsOn) visit(dep);
    visiting.delete(stepId);
    done.add(stepId);
  };
  for (const step of template.steps) visit(step.id);

  const steps: PlannedStep[] = [];
  const unsatisfied: ProcessPlan["unsatisfied"] = [];
  for (const step of template.steps) {
    const requirement = step.requirement ?? { action: businessAction(step.action) };
    const merged: NegotiationRequirement = {
      ...requirement,
      minDataAuthority: options.minDataAuthority ?? requirement.minDataAuthority,
      minReliability: options.minReliability ?? requirement.minReliability,
      minVerificationLevel: options.minVerificationLevel ?? requirement.minVerificationLevel,
    };
    const candidates = negotiate(merged);
    if (candidates.length === 0) {
      unsatisfied.push({ stepId: step.id, action: step.action, reason: "no registered capability satisfies the requirement" });
      steps.push({ stepId: step.id, capability: step.action, connectorId: "", dependsOn: step.dependsOn, negotiation: null });
      continue;
    }
    const best = candidates[0];
    steps.push({
      stepId: step.id,
      capability: best.capability,
      connectorId: best.connectorId,
      dependsOn: step.dependsOn,
      negotiation: { score: best.score, reasons: best.reasons },
    });
  }

  const planId = randomUUID();
  const planHash = createHash("sha256").update(JSON.stringify({ templateId: template.id, steps: steps.map((s) => [s.stepId, s.capability, s.connectorId]) })).digest("hex").slice(0, 32);
  return {
    planId,
    templateId: template.id,
    steps,
    planHash,
    unsatisfied,
    invariants: template.invariants,
    humanApprovalSteps: template.steps.filter((s) => s.requiresHumanApproval).map((s) => s.id),
  };
}

export function saveTemplate(template: Omit<ProcessTemplate, "tenantId"> & { tenantId?: string }): ProcessTemplate {
  const db = getDb();
  const tenantId = template.tenantId ?? "system";
  db.prepare(
    `INSERT INTO nexus_templates (id, tenant_id, name, description, steps, invariants, requires_human_approval, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description,
       steps=excluded.steps, invariants=excluded.invariants, requires_human_approval=excluded.requires_human_approval`,
  ).run(
    template.id, tenantId, template.name, template.description,
    JSON.stringify(template.steps), JSON.stringify(template.invariants),
    JSON.stringify(template.requiresHumanApproval), template.createdBy, new Date().toISOString(),
  );
  return { ...template, tenantId };
}

export function getTemplate(tenantId: string, id: string): ProcessTemplate | undefined {
  const row = getDb().prepare(`SELECT * FROM nexus_templates WHERE tenant_id = ? AND id = ?`).get(tenantId, id) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return {
    id: String(row.id),
    tenantId,
    name: String(row.name),
    description: String(row.description ?? ""),
    steps: JSON.parse(String(row.steps)) as ProcessStep[],
    invariants: JSON.parse(String(row.invariants ?? "[]")) as string[],
    requiresHumanApproval: JSON.parse(String(row.requires_human_approval ?? "[]")) as string[],
    createdBy: String(row.created_by),
  };
}

export function listTemplates(tenantId: string): ProcessTemplate[] {
  const rows = getDb().prepare(`SELECT id FROM nexus_templates WHERE tenant_id = ? ORDER BY created_at`).all(tenantId) as { id: string }[];
  return rows.map((r) => getTemplate(tenantId, r.id)!);
}
