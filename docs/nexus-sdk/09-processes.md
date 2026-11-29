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
| `steps[].compensationAction` | The reversing capability to run if the process aborts after this step (declared; see limits below). |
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

## Not automatic yet

Two declarations exist and are recorded but are not yet enforced by the runner;
know them before writing a safety argument:

1. **Reverse-order compensation across steps.** `ProcessStep.compensationAction`
   is in the template and `compensateCompleted` is called on abort, but it
   currently performs no work (each step's own transaction has already
   compensated itself if its verification failed). A step that committed and is
   later aborted by a sibling is **not** reversed automatically today.
2. **Template-level approval list.** `requiresHumanApproval` at the process
   level is carried into the plan; per-step approval is enforced through
   `templateStep.requiresHumanApproval`. A process-level token alone does not
   satisfy a step that has its own flag.

Anything that must be reversible across systems today should therefore be
modelled as a single capability whose `compensate` reverses the whole effect,
or orchestrated with explicit compensating capabilities in later steps.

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
- [ ] Each write step names a `compensationAction` even though the cascade is
      not automatic — it documents intent for the review flow.
- [ ] `planHash` from the plan is stored with the approval you hand to
      `executeCapability` when the grant carries one.
- [ ] `inputs` are provided per step id; the runner does not infer them.
