# Transactions: the saga engine

`executeCapability` is the only way a capability runs. It wraps every call in a
transaction that records what was attempted, what was proven, and what was
undone.

```ts
const outcome = await executeCapability({
  tenantId, actorId,
  capability: "finance.invoice.create",
  connectorId: "netsuite",          // optional: registry resolution otherwise
  input, grantId,
  humanApprovalToken,               // when the capability requires one
  idempotencyKey,                   // defaults to a hash of the input
  traceId,
  deadline,                         // default: now + 30 s
});
```

`TransactionOutcome`:

```ts
{
  transactionId: string,
  status: "committed" | "needs_review" | "compensated" | "failed",
  verificationLevel: 0..4,
  verificationName: string,
  output?: unknown,
  evidence: EvidenceEntry[],
  error?: string,
}
```

## The state machine

```mermaid
stateDiagram-v2
  [*] --> checking: tx row created
  checking --> failed: unknown capability /<br/>contract violation /<br/>grant denied /<br/>precondition failed
  checking --> executing: grant attenuated,<br/>invariants hold
  executing --> failed: hard error<br/>(throws TransactionRejected)
  executing --> compensating: timeout/abort<br/>and compensate declared
  executing --> verifying: output returned
  verifying --> committed: verify passed (or none declared)
  verifying --> compensating: verify failed<br/>(or verify threw)
  compensating --> compensated: compensated && !partial
  compensating --> needs_review: partial or<br/>no compensation declared
  failed --> [*]
  committed --> [*]
  compensated --> [*]
  needs_review --> [*]
```

Persisted transaction statuses, in the order the engine writes them
(`src/lib/nexus/transaction-engine.ts`): `checking`, `executing`, `verifying`,
`compensating`, then one terminal status — `committed`, `compensated`,
`needs_review` or `failed`. The public `status` on the outcome is those
terminal values. (`compensation_failed` exists on the compensation *step* row,
which is how a failed reversal is recorded inside a transaction that ends
`needs_review`.)

## The three hard rules

### 1. A timeout is not a failure

```mermaid
flowchart LR
  C["execute() throws"] --> K{"kind?"}
  K -->|"AbortError / timeout /<br/>connection reset"| A["needs_review<br/>'ambiguous outcome —<br/>the remote system may have applied it'"]
  K -->|"other error"| F["failed<br/>message recorded"]
```

Treating a timeout as failure invites exactly the wrong retry: the write may
have landed. When the capability declares `compensate`, an ambiguous outcome
runs the reversal immediately and ends `compensated` (reversal confirmed) or
`needs_review` (partial or none). Without a declared compensation there is
nothing honest to do but `failed` — which is the strongest practical argument
for declaring one on every non-idempotent write.

### 2. No false success

A transaction reaches `committed` only after the verification gate. If the
capability declares no `verify`, it commits at level 0 with
`details: { note: "no verify declared" }` — honest about being only an
acknowledgement.

### 3. No false compensation

```mermaid
flowchart TB
  F["verify failed"] --> C["compensate(input, output, ctx)"]
  C --> R{"result?"}
  R -->|"compensated && !partial"| OK["status compensated"]
  R -->|"partial === true"| NR["status needs_review<br/>partial reversal recorded"]
  R -->|"throws"| CF["status compensation_failed<br/>failure in evidence"]
  R -->|"no compensate declared"| NR2["status needs_review<br/>'irreversible effect'"]
```

"Compensated" is a claim about the world. The engine only makes it when the
connector says `compensated: true` and does not say `partial: true`.

## Evidence package

Every path writes an evidence entry; a failed transaction is as auditable as a
successful one:

```json
{
  "id": "beb14bc4-2f61-4b40-904c-a20977b922ed",
  "claim": "verification failed for finance.invoice.create",
  "verificationLevel": 2,
  "readback": { "readback": "not found" },
  "witnessedAt": "2026-11-29T21:20:51.040Z",
  "sourceConnector": "netsuite"
}
```

| Field | Meaning |
| --- | --- |
| `claim` | What was proven or refused — one sentence, past tense. |
| `verificationLevel` | The measured level at that moment. |
| `readback` | Whatever `verify` returned in `details`, verbatim. |
| `witnessedAt` | When the evidence was captured (not when the call started). |
| `sourceConnector` | Who was asked. |

The package is what you show a vendor that disputes the state of a record: it
contains the id the vendor returned and the exact read-back.

## Idempotency

The engine computes an idempotency key from
`(tenant, connector, capability, input)` when you do not pass one. It is
forwarded on `ctx.idempotencyKey` for the connector to send to the vendor, and
stored on the step. Combined with the grant budget, that gives you two
different protections:

- **grant budget** stops runaway loops (N calls, ever);
- **idempotency** stops accidental duplicates (same call twice = same effect).

It does not stop a legitimate second write with different input — that needs an
invariant (`invoice.number is unique`), and that is where such rules belong.

## Deadlines and cancellation

`deadline` defaults to 30 s. The engine also creates an `AbortSignal` on `ctx`
that fires when the caller disconnects. A connector that ignores both will
still return, but the outcome will be recorded as ambiguous if the connection
dropped, so the honest move is to honour them.

## Human approval

`requiresHumanApproval: true` on the capability, or
`requiresHumanApproval` in the grant scope, forces the approval gate:

```mermaid
sequenceDiagram
  participant Agent
  participant Engine
  participant Human
  Agent->>Engine: executeCapability(…, humanApprovalToken: undefined)
  Engine-->>Agent: failed — approval required (nexus.tx.denied)
  Human->>Agent: approval issued (token)
  Agent->>Engine: executeCapability(…, humanApprovalToken: token)
  Engine->>Engine: proceed
```

The denial is audited (`nexus.tx.denied`) with the capability and the reason, so
"the agent tried to pay an invoice without approval" is a queryable event.

## What each caller sees

| Situation | HTTP (route) | Outcome |
| --- | --- | --- |
| Grant denied | 403 `grant denied: …` | `failed`, `nexus.tx.denied` audit row |
| Invalid plan / template | 422 | `TransactionRejected` |
| Verification failed, reversal ok | 200 | `compensated` |
| Verification failed, partial reversal | 200 | `needs_review` |
| Timeout with declared compensation | 200 | `compensated` / `needs_review` |
| Timeout without compensation | 422 `execution failed: …` | `failed` |
| Unknown capability | 400/404 via `problem()` | `failed` |

Caveat for API clients: a *business* failure still returns 200 with
`status: "failed" | "needs_review" | "compensated"` — the HTTP status describes
the request, not the transaction. Clients must branch on `outcome.status`.
