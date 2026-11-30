# Processes: templates, planning, running

A process is a business outcome that spans systems — "quote to cash", "hire to
onboard", "procure to pay". You declare the steps and their dependencies; the
planner resolves each step to a capability and connector; the runner executes
them as a saga.

## Template

```ts
const quoteToCash: ProcessTemplate = {
  id: "quote-to-cash",
  tenantId: "acme",
  name: "Quote to cash",
  description: "Create the sales order in the ERP and the invoice in accounting",
  steps: [
    { id: "order", action: "sales.order.create", dependsOn: [] },
    { id: "invoice", action: "finance.invoice.create", dependsOn: ["order"],
      contributes: ["amount"], requiresHumanApproval: true },
    { id: "notify", action: "crm.customer.update", dependsOn: ["order"] },
  ],
  invariants: ["sales.order.balance"],
  requiresHumanApproval: ["invoice"],
  createdBy: "human:alice",
};
```

| Field | Meaning |
| --- | --- |
| `id`, `tenantId`, `name`, `description` | Identity and display. |
| `steps[].id` | Unique within the template. Used in `inputs`, `dependsOn` and results. |
| `steps[].action` | Either an exact capability name (`sales.order.create`) or a bare action (`invoice.create`) resolved by negotiation. |
| `steps[].requirement` | Explicit `NegotiationRequirement` when the default derivation is too loose. |
| `steps[].dependsOn` | Step ids that must finish first. Empty = no ordering constraint. |
| `steps[].contributes` | Fields this step writes; used for the ownership gate. |
| `steps[].requiresHumanApproval` | Forces the approval token on that step. |
| `steps[].compensationAction` | Declared intent for the reversing capability (recorded on the plan; the runner reverses through each transaction's own declared `compensation` — see Abort and reversal). |
| `invariants[]` | Invariant names checked for the process. |
| `createdBy` | The human who owns the template. |

Templates persist with `saveTemplate(template)` / `getTemplate(tenantId, id)` /
`listTemplates(tenantId)`.

## Planning

`planProcess(template, options)` is pure with respect to connectors: it reads
the registry and produces a plan. It throws only on **structure** errors:

```
template has no steps
duplicate step id invoice
step invoice depends on unknown step order
cycle involving step invoice
```

```mermaid
flowchart TB
  T["template"] --> S1["structure: non-empty, unique ids,<br/>known deps, no cycles"]
  S1 --> E["each step → NegotiationRequirement<br/>(explicit, or action suffix)"]
  E --> N["negotiate(requirement + options)"]
  N --> C{"candidates?"}
  C -->|"none"| U["unsatisfied entry<br/>reason: no registered capability"]
  C -->|"≥1"| B["best: capability + connector +<br/>score + reasons"]
  B --> H["planHash = sha256(templateId,<br/>[stepId, capability, connector])"]
  U --> H
  H --> P["ProcessPlan"]
```

`ProcessPlan`:

```ts
{
  planId, templateId, steps, planHash,
  unsatisfied: [{ stepId, action, reason }],
  invariants, humanApprovalSteps,
}
```

An unsatisfied step makes the plan non-executable but does **not** throw — you
get the whole gap list at once, which is what you want when onboarding a new
tenant that has only half the systems.

`planHash` covers `(templateId, stepId→capability→connector)`. It is the value a
grant's `planHash` is compared against, so a plan that silently changed
connector no longer matches an approval made for the old one.

Options: `minDataAuthority`, `minReliability`, `minVerificationLevel` applied on
top of each step's requirement.

## Running

```ts
const run = await runProcess({
  tenantId, agentId, actorId, templateId, grantId,
  inputs: {
    order: { customerId: "C1", amount: 1200 },
    invoice: { orderId: "$order.id" },
  },
  humanApprovalToken,
  scopeRequests: { invoice: { recordRefs: ["order:O-1"] } },
});
```

```mermaid
sequenceDiagram
  participant Runner
  participant Planner
  participant Engine as executeCapability
  Runner->>Planner: planProcess(template)
  Planner-->>Runner: plan + hash
  loop topological order
    Runner->>Runner: unsatisfied step? → skipped
    Runner->>Engine: execute step (own transaction,<br/>same grant, per-step approval token)
    Engine-->>Runner: outcome
    alt committed
      Runner->>Runner: record completed, collect evidence
    else anything else
      Runner->>Runner: abort saga, compensate completed steps
      Runner-->>Runner: status from outcome
    end
  end
```

`RunProcessResult`:

```ts
{
  processId: string,
  status: "completed" | "failed" | "needs_review" | "compensated",
  steps: [{ stepId, outcome }],
  evidence: EvidenceEntry[],
}
```

Semantics that matter:

- **Each step is its own transaction.** It gets its own grant attenuation, its
  own verification and its own compensation on verification failure. The
  process is a composition of transactions, not one giant transaction.
- **`committed` is the only success.** `needs_review`, `compensated` and
  `failed` all abort the saga; the process status mirrors the offending step
  (`needs_review` and `compensated` pass through; `failed` becomes `failed`).
- **Unsatisfied steps are skipped, not failed**, with
  `{ skipped: true, reason: "no capability satisfies this step" }`, so you can
  see which steps never ran.
- **Evidence is concatenated**, so the process report contains every step's
  read-backs in one list in execution order.
- **Steps that depend on an aborted step never run** — the loop returns on the
  first non-committed outcome.

## Abort and reversal

When a step ends in `needs_review`, `compensated` or `failed`, or throws, the
runner calls `compensateCompleted`, which walks the steps that already returned
`committed` **in reverse order** and calls `reverseTransaction` on each one's
executed transaction. Every reversal writes a ledger row and evidence, and the
process reports one `ReversalOutcome` per reversed step:

- all reversals `reversed` → process status `compensated`
- any reversal not `reversed` → process status `needs_review` (something may
  still exist in a vendor system; never reported as cleanly undone)
- no completed step to reverse → the step's own terminal status passes through

A control check in `check-nexus.mjs` pins reverse order and cross-actor refusal
(a process run by one actor cannot reverse another actor's transaction).

Two things remain declared-only, so know them before writing a safety argument:

1. **`ProcessStep.compensationAction`** is recorded on the plan as intent, but
   the runner does not execute it. Reversal runs each transaction's own declared
   `compensation` through `reverseTransaction`; a committed step whose
   capability declared no compensation cannot be undone by the runner and
   leaves the process in `needs_review`.
2. **Template-level approval list.** `requiresHumanApproval` at the process
   level is carried into the plan; per-step approval is enforced through
   `templateStep.requiresHumanApproval`, and a verified approval token supplied
   for a step is forwarded to the engine (single use, bound to the grant and
   input). A process-level token alone does not satisfy a step that has its own
   flag.

Anything that must be reversible across systems should therefore be modelled as
a single capability whose `compensate` reverses the whole effect, or built from
steps whose capabilities each declare a compensation.

## When to use a process vs. one capability

| Situation | Use |
| --- | --- |
| One system, one effect, one verification | A capability |
| One effect that spans two systems atomically | A capability with cross-system `verify` (level 3) |
| Several effects, acceptable to stop half-way with evidence | A process |
| Several effects that must all reverse together | A capability with compensation, or a process whose steps are individually reversible **and** a human-owned repair flow |

## Checklist

- [ ] Every step's `action` is either an exact capability name or a bare verb
      you have checked resolves via negotiation.
- [ ] `dependsOn` reflects real data dependencies, not just desired order.
- [ ] Each write step's capability declares a `compensation`; the runner
      reverses committed steps in reverse order through it.
- [ ] `planHash` from the plan is stored with the approval you hand to
      `executeCapability` when the grant carries one.
- [ ] `inputs` are provided per step id; the runner does not infer them.
