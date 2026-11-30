# Troubleshooting

Every message below is thrown by this codebase; find yours, read the cause, fix
the declaration or the call. Errors fall into four families: declaration
(import time), authority (403), transaction (business outcome) and graph.

## Declaration errors — thrown by `defineConnector`

These fire at import, so they fail the test or the boot, never a request.

| Message | Cause | Fix |
| --- | --- | --- |
| `connector id "AcmeCRM" must be kebab-case` | Manifest id has capitals/underscores. | `acme-crm`. |
| `entity customer: missing ontologyType` | Entity has no ontology mapping. | Add `ontologyType: "crm.customer"` etc. |
| `entity customer: mapFromSource must be a function` | Declared but not implemented. | Implement it, or delete the entity. |
| `capability name "createInvoice" must be dotted business name (domain.object.verb)` | Two segments or no dots. | `finance.invoice.create`. |
| `capability x: missing permission` | No `permission`. | Add the permission string a grant will name. |
| `capability x: dataAuthority out of range` / `reliability out of range` | Values outside `[0,1]`. | Use `0.99`, not `99`. |
| `capability x: human-approved capabilities must declare compensation` | `requiresHumanApproval` without `compensation`. | Declare the reversing capability. |
| `generated connector "x" may not declare write capability "y"` | `generated: true` plus a write. | Review the package and set `generated: false`. |

## Authority errors — HTTP 403, `grant denied: …`

Thrown by `attenuateGrant`; the reason after the colon is the one that fired
first, so fix in order:

| Reason | Cause | Fix |
| --- | --- | --- |
| `grant not found or revoked` | Wrong id, or the grant was revoked. | Re-issue. |
| `grant issued to X, not Y` | `actorId` on the call ≠ grant's actor. | Use the grant's actor, or a grant for this actor. |
| `grant covers A, not B` | Permission mismatch. | Issue a grant for `B`. |
| `grant expired` | Past `expiresInSeconds`. | Shorter-lived grants are the point; re-issue. |
| `execution budget exhausted (3/3)` | `maxExecutions` spent. | Raise the budget deliberately, or investigate the loop. |
| `plan hash does not match the approved plan (re-planning invalidates the grant)` | The plan changed after approval. | Re-approve the new plan. |
| `record R outside grant scope` | Cluster/record not in `recordRefs`. | Add the record to the grant. |
| `field F outside grant scope` | Field not in `fields`. | Narrow the call or widen the grant. |
| `amount N exceeds ceiling M` | Monetary ceiling. | Raise the ceiling or split the write. |
| `data classification X exceeds grant ceiling Y` | Capability is classified above the grant. | Grant a higher ceiling, or use a lower-classification path. |

For graph writes the exception is `GraphWriteDeniedError` with a `code`:
`tenant_mismatch`, `not_admin`, `not_confirmed`, `reason_required`,
`token_required`, `token_invalid`, `token_replayed`, `authority_invalid`.
A `token_replayed` is not a bug in your code — ingestion tokens are single-use by
design; mint one per batch.

## Transaction outcomes — HTTP 200 with a status

A transaction that did not commit still answers 200. Branch on
`outcome.status`, and read `error`.

| Outcome | Meaning | What to do |
| --- | --- | --- |
| `committed`, level 0 | No `verify` declared; only acknowledged. | Declare `verify` if the write matters. |
| `committed`, level < advertised | `verify` returned a lower level than `verificationLevel`. | Fix `verify` or lower the advertisement. |
| `compensated` | Verification failed; reversal confirmed. | Investigate why verify failed; the effect is gone. |
| `needs_review` | Partial reversal, no compensation declared, or ambiguous timeout. | Read the evidence, then reconcile. |
| `failed` + `execution failed: …` | Hard error, or unknown capability, or contract violation. | The error string names the field or capability. |

`TransactionRejected` (HTTP 422) means the request could not be turned into a
transaction at all — invalid plan, no capability, no connector. It is distinct
from a transaction that ran and failed.

### Contract violations

```
input.amount is required
input.total must be number
```

These come from `validateAgainstContract` before `execute`. The path
(`input.amount`) tells you the exact field. Structural checks only: a range rule
(`amount > 0`) belongs in `preconditions`, not the schema.

## Planning errors — `planProcess`

| Message | Fix |
| --- | --- |
| `template has no steps` | Add at least one step. |
| `duplicate step id invoice` | Step ids are unique within a template. |
| `step x depends on unknown step y` | Fix `dependsOn`. |
| `cycle involving step x` | The dependency graph must be a DAG. |
| `template x not found` (at run time) | Save the template first (`template-save`). |

A plan with `unsatisfied: [{stepId, reason: "no registered capability satisfies
the requirement"}]` is not an error — it names the missing capability. Register
a connector that provides it, or relax the requirement.

## Reconciliation

| Message | Cause |
| --- | --- |
| `repair must cite a committed Nexus transaction (… is failed)` | The cited transaction did not commit. |
| `reconciliation x not found` | Wrong id, or a different tenant. |

Run the repair as a real `tx-execute`, then cite that transaction id.

## Graph and mapping

| Message | Cause |
| --- | --- |
| `cluster not found` | Wrong id or wrong tenant. |
| `entity type does not match the cluster's ontology type` | Writing a `crm.customer` into a `finance.invoice` cluster. |
| `cannot merge clusters of different ontology types` | Same as above, for merges. |
| `member not found in cluster` | Unmerge names a source record that is not in that cluster. |
| `mapping x not found or already decided` | Approving/rejecting a decided mapping. |
| `unknown ontology type finance.bill` | The type is not registered; use an existing type or add it with review. |
| `ontology change for x is breaking (…) and requires an explicit review decision` | Removing fields, changing types, adding `semanticLock`/identity fields. |

## Credentials

| Message | Cause |
| --- | --- |
| `credential broker not configured` | `configureCredentialBroker` was never called in this process. |
| `no credential registered for connector x` | No `nexus_credentials` row for the tenant + connector. |

## Operational gotchas

- **Context is not optional.** A write outside `runWithTenant` throws
  `tenant context missing`. The tenant is read from an `AsyncLocalStorage`, not
  from a parameter you can skip.
- **Boot before use.** Calling a read tool before `ensureNexusBooted()` resolves
  sees an empty registry. The route and tools await it; scripts must too.
- **A failed verify is not a thrown error.** If `verify` throws, the engine
  treats it as `passed: false`. If you meant "this is ambiguous", that is what
  timeouts are for.
- **Same value, no fact.** Re-ingesting an identical value inserts nothing (and
  that is `PASS`, not a missing write).
- **Timeout ≠ failure.** See [Transactions](07-transactions.md#1-a-timeout-is-not-a-failure).
- **Reverse relies on each capability's `compensation`.** Committed steps are
  reversed in reverse order on abort via their own declared compensation; a
  capability without one leaves the process in `needs_review`. See
  [Processes](09-processes.md#abort-and-reversal).

## Getting help from the suite

```bash
npm run check:nexus 2>&1 | grep FAIL -A 5
```

Each scenario name states the promise it checks; a failure message is usually
the assertion that tells you which promise broke.
