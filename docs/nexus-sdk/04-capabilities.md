# Capabilities

A capability is the unit of consequence. Everything the platform guarantees —
authority, verification, compensation, idempotency, approval — is attached to a
capability, not to a connector.

```ts
{
  name: "finance.invoice.create",
  version: "1.2.0",
  summary: "Create a supplier invoice in the ERP",
  inputSchema, outputSchema,
  preconditions: ["vendor exists", "amount is positive"],
  invariants: ["invoice.total equals sum(lines)"],
  effects: ["a new payable exists"],
  permission: "finance.invoice.create",
  classification: "CONFIDENTIAL",
  idempotent: false,
  verificationLevel: 3,
  compensation: { name: "finance.invoice.void" },
  dataAuthority: 1,
  reliability: 0.995,
  requiresHumanApproval: true,
  execute, verify, compensate,
}
```

## The three functions

```mermaid
flowchart LR
  I["input"] --> V1["contract check"]
  V1 --> EX["execute(input, ctx)"]
  EX --> O["output / unknown"]
  O --> VF{"verify declared?"}
  VF -->|no| A0["level 0<br/>acknowledged<br/>(no claim of truth)"]
  VF -->|yes| V2["verify(input, output, ctx)"]
  V2 -->|passed| CM["committed"]
  V2 -->|failed| CP["compensate(input, output, ctx)"]
```

- **`execute`** performs the vendor call. It must be safe to receive the
  *validated* input and must not attempt its own authorization — the engine has
  already attenuated the grant before this runs, and the `ctx` it receives is
  the attenuated view.
- **`verify`** (optional) proves the effect happened by reading it back from the
  vendor. Its returned `level` is what the transaction records. Omitting it is
  legal and honest: the transaction commits at level 0 with
  `details: { note: "no verify declared" }` — a claim of acknowledgement, not
  of truth.
- **`compensate`** (optional, required with `requiresHumanApproval`) reverses
  the effect. It returns `{ compensated: boolean, partial?: boolean, details? }`.
  Reporting `partial: true` turns the transaction into `needs_review`; the
  engine will not print "compensated" over a half-reversal.

## Execution context

Every function receives `ExecutionContext`, and nothing in it is ambient:

| Field | What to do with it |
| --- | --- |
| `tenantId`, `actorId`, `agentId` | Attribute effects. Never trust these from input; they come from the call envelope. |
| `connectorId`, `capability` | For logs and the vendor's own audit trail. |
| `grant` | The **attenuated** grant: permission, classification ceiling, record/field scope, plan hash. Read-only; you cannot widen it. |
| `traceId` | Stable id for the whole call chain; put it in your own log lines. |
| `transactionId` | The engine's transaction. |
| `deadline` | ISO timestamp, default 30 s from start. Stop your own retries before it. |
| `idempotencyKey` | Deterministic for `(tenant, connector, capability, input)`; forward it as `Idempotency-Key` when the vendor supports it. |
| `signal` | `AbortSignal`, fired when the caller disconnects. Long calls should pass it to fetch. |
| `credentialBroker` | `acquire(connectorId, capability) → { token, expiresAt }`. A short-lived, narrowly scoped token — never the stored secret. |
| `audit` | `write(entry)`. Use it for decisions the vendor made that the evidence package cannot see (a dedupe hit, a rate-limit retry). |

## Verification levels

Levels are claims of increasing strength; declare the strongest level your
`verify` can actually reach, and return that same number from `verify`.

| Level | Name | What it means | Typical implementation |
| --- | --- | --- | --- |
| 0 | `acknowledged` | The system accepted the request. Nothing was proven. | No `verify`, or an HTTP 2xx. |
| 1 | `read-back` | The record exists at the vendor. | `GET` by the id the create returned. |
| 2 | `state-verified` | The specific fields you wrote are what you intended. | Re-read and compare the fields. |
| 3 | `cross-system-verified` | A second system agrees. | ERP read after CRM write, or a document reference that resolves in both. |
| 4 | `independently-reconciled` | A reconciliation pass found no drift. | `detectDrift` over ingested events; see [State fabric](05-events-and-invariants.md). |

`verificationLevel` on the capability is an advertisement (used by
`negotiate`); the number inside `verify`'s result is the measurement. They
should agree — a capability that advertises 3 and returns 1 will be found out by
the next audit, and the evidence row is what an auditor reads.

## Idempotency

`idempotent: true` means *repeating this call with the same input has the same
effect*, and the platform uses it in three places:

1. `negotiate` scores candidates partly on idempotency.
2. A retry after a timeout is only safe when it is true; the engine's ambiguous
   outcome path still prefers `needs_review` over blind retry.
3. The idempotency key on `ctx` is deterministic, so the vendor can dedupe even
   when the engine calls twice.

`ack-no-effect` is the failure mode this exists for: the vendor acknowledges,
then does nothing. Only `verify` catches it, which is why the reference fleet's
fault injection includes it.

## Preconditions and invariants

- `preconditions: string[]` are declared, human-readable conditions checked
  **before** execution. Their violation fails the transaction with `failed` and
  the reason in the evidence; `execute` never runs.
- `invariants: string[]` name invariant definitions (see
  [Events and invariants](05-events-and-invariants.md)) evaluated around the
  call. A `critical` invariant failure aborts; a `warning` is recorded and the
  transaction proceeds.

They are names, not code: the check lives in the `InvariantDefinition`, so the
same rule can gate several capabilities.

## Approval

`requiresHumanApproval: true` means the engine refuses to run `execute` without
a `humanApprovalToken` in the execution input; the denial is recorded as
`nexus.tx.denied` with the reason. `defineConnector` requires such a capability
to declare `compensation`, so an approved write is always reversible.

The token itself is opaque to the connector. Treat it as an approval reference
issued by a human-facing surface, not as a secret to validate in `execute`.

## Negotiation

`negotiate(requirement)` answers "which connector should I use for this
business action?" without hard-coding a vendor. It returns scored candidates:

```ts
negotiate({
  action: "finance.invoice.create",     // suffix match after the domain
  minDataAuthority: 0.7,
  minReliability: 0.95,
  minVerificationLevel: 2,
  requiresCompensation: true,
  classificationCeiling: "INTERNAL",
})
```

```mermaid
flowchart TB
  R["Requirement"] --> F["filter: name matches action suffix"]
  F --> F2["filter: dataAuthority ≥ min"]
  F2 --> F3["filter: reliability ≥ min"]
  F3 --> F4["filter: verificationLevel ≥ min"]
  F4 --> F5["filter: compensation declared if required"]
  F5 --> F6["filter: classification ≤ ceiling"]
  F6 --> S["score + reason per survivor"]
  S --> O["NegotiationCandidate[]<br/>highest score first"]
```

Every rejection is reported as a reason on the candidate, so an empty result
tells you *which* requirement nobody meets rather than just "no match". A
capability name matches an action when it equals it or ends with `.` + action —
so `action: "invoice.create"` matches both `finance.invoice.create` and
`ap.invoice.create`.

## Naming rules

Capability names are dotted with at least three segments: `domain.object.verb`.

```
finance.invoice.create        ✓
procurement.purchaseOrder.approve  ✓
createInvoice                 ✗ (not dotted)
finance.create                ✗ (two segments)
```

Verbs are business verbs, not HTTP verbs — `create`, `update`, `void`,
`approve`, `post`, `issue`, `apply`. A compensation names the reversing
capability, which must itself exist in the fleet (`finance.invoice.void`), so
the registry can check it at plan time.

## Writing a good `verify`

```ts
async verify(input, output) {
  const fresh = await this.get(output.id);                 // read back
  const passed = fresh && fresh.email === input.email;      // compare what you wrote
  return {
    level: 2,
    passed,
    details: { readback: fresh ?? null },                   // goes into the evidence package
  };
}
```

- Read back **by id**, not by search — a search-based verify proves existence,
  not that *your* write landed.
- Compare the fields you wrote, not the whole record; unrelated fields change
  constantly.
- Put the raw read-back in `details`. The evidence package is what an auditor
  reads when the vendor disagrees with you.
- Never `throw` to signal "verification failed" — return `passed: false`. A
  thrown error is treated as an ambiguous outcome and goes to `needs_review`
  instead of compensating.
