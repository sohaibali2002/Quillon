# Events, ingestion and invariants

Events are how the graph learns what changed without being asked. This page
covers three related pieces of the state fabric: event *definitions* (what your
connector emits), *ingestion* (how rows become facts), and *invariants*
(business rules around writes). Drift detection and reconciliation round it out.

## Event definitions

```ts
events: [{
  sourceEvent: "customer.updated",
  normalizedEvent: "crm.customer.updated",
  async normalize(payload) {
    const p = payload;
    return {
      normalizedEvent: "crm.customer.updated",
      occurredAt: p.changedAt,
      entityType: "crm.customer",
      entityId: String(p.id),
      payload: { displayName: p.name, email: p.email, country: p.country },
    };
  },
}]
```

`EventDefinition` = `{ sourceEvent, normalizedEvent, normalize(payload) }`.
`NexusEvent` = `{ normalizedEvent, occurredAt, payload, entityType?, entityId? }`.

Rules that matter:

- `occurredAt` is **vendor time** (when it happened), not now. It becomes the
  fact's valid time.
- `payload` keys are ontology fields, exactly like `mapFromSource`.
- `entityId` is the vendor's id; resolution to a Nexus cluster happens during
  ingestion.

## Ingestion pipeline

Ingestion has two explicit stages, and the split matters: recording an event is
not the same as writing a fact.

```mermaid
sequenceDiagram
  participant Vendor
  participant SF as state fabric
  participant Log as nexus_events
  participant ER as entity resolution
  participant G as fact graph

  Vendor->>SF: webhook / poll / batch row
  SF->>SF: normalizeWith(definitions, sourceEvent, payload)
  SF->>Log: dedupe on (tenant, connector, sourceEventId)
  alt duplicate
    Log-->>SF: existing event, duplicate: true
  else new
    Log-->>SF: eventId, duplicate: false, clusterId: null
  end
  Note over SF,G: stage 2 — an explicit call, not automatic
  SF->>ER: resolveEntity(tenant, normalizedEntity)
  ER-->>SF: clusterId
  SF->>G: ingestFacts({ … }, writeContext)
  G-->>SF: { clusterId, written }
```

`ingestEvent(tenantId, ingested: IngestedEvent)` returns
`IngestResult { eventId, duplicate, clusterId }`. The dedupe key is
`(tenant, connector, sourceEventId)`; a replay returns the original row with
`duplicate: true` — which is what makes at-least-once webhook delivery safe.
On insert `clusterId` is `null` on purpose: an event is a record of what the
vendor said, not a fact.

Facts are written by `ingestFacts(input, ctx)` (after `resolveEntity`), which is
where ownership, ACL and conflict rules apply — see
[Identity and graph](08-identity-and-graph.md). Callers that want replay
semantics run both stages and accept the duplicate short-circuit as their
idempotent retry path.

Ingested rows are queryable via `listEvents(tenant, { connectorId,
normalizedEvent, limit })` and `event-list` on the API; the ingested event log
is the evidence trail for reconciliation.

## Facts carry two clocks

Every fact has **valid time** (when it was true in the world — `valid_from`,
`valid_to`) and **transaction time** (when Nexus learned it —
`transaction_at`). One read takes one `asOf`, applied to both clocks:

```ts
readFactAt(ctx, clusterId, asOf)
readFactAtScoped(ctx, clusterId, asOf)   // same, plus withheld fields and ACL notes
```

```mermaid
flowchart LR
  subgraph Valid["Valid time (world)"]
    A["Jan 1: creditLimit 10k"] --> B["Mar 1: creditLimit 25k"]
  end
  subgraph Tx["Transaction time (knowledge)"]
    C["Ingested Jan 2"] --> D["Ingested Mar 1"]
  end
  Q1["'What was the limit on Feb 1,<br/>as we knew it in April?'"] --> A
  Q1 --> D
```

A back-dated correction closes the prior fact's `validTo` and opens a new one;
the old value is still readable at its own `knownAt`. Nothing is updated in
place, so an audit cannot be rewritten by a later sync.

## Invariants

An invariant is a named, deterministic rule evaluated against a fact snapshot:

```ts
{
  name: "invoice.balance",
  description: "Invoice total equals the sum of its lines",
  severity: "critical",              // or "warning"
  evaluate(ctx) {                    // InvariantContext → { holds, detail }
    const total = Number(ctx.facts.find((f) => f.field === "total")?.value);
    const lines = ctx.facts.filter((f) => f.field.startsWith("line"));
    const sum = lines.reduce((s, f) => s + Number(f.value), 0);
    return { holds: Math.abs(total - sum) < 0.01, detail: `total ${total} vs lines ${sum}` };
  },
}
```

```mermaid
flowchart TB
  C["capability.invariants[]"] --> L["look up InvariantDefinition"]
  L --> CH["evaluate(InvariantContext)"]
  CH --> H{"holds?"}
  H -->|yes| P["continue"]
  H -->|"no, warning"| W["record in evidence,<br/>continue"]
  H -->|"no, critical"| X["abort transaction<br/>status failed<br/>reason in evidence"]
```

A `critical` failure aborts before commit — this is how "the invoice total must
equal its lines" prevents a corrupted payable, regardless of what the vendor
accepted. The engine records the failure as
`critical:<name>: <detail>` (or `warning:…`), and only the `critical:` prefix
aborts; a warning is evidence, not a veto.

## Drift detection

Drift is the difference between the owner's value and a replica's value for the
same field. `detectDrift(tenantId)` walks every cluster and, per field, compares
the current `authoritative` fact against the latest `replicated` (or
`conflicting`) fact:

```mermaid
flowchart TB
  C["every cluster in the tenant"] --> F["current facts per field"]
  F --> A["authoritative value"]
  F --> R["latest replicated / conflicting value"]
  A --> E{"equal?"}
  R --> E
  E -->|yes| N["no drift"]
  E -->|no| D{"already an open<br/>reconciliation row<br/>for (cluster, field)?"}
  D -->|yes| S["skip (no duplicate rows)"]
  D -->|no| W["insert reconciliation row:<br/>authoritative_value, drifted_value, drift_system"]
```

It returns `{ checkedClusters, drifts }` where each drift is
`{ clusterId, field, authoritativeValue, driftedValue, driftSystem }`, and it
writes one open row per `(cluster, field)` — re-running it while a row is open
does not spam duplicates. Conflicting facts count as drift by definition, which
is how invariant 2 (owner wins) becomes visible instead of silent.

## Reconciliation and repair

A reconciliation row is not free to close. `markRepaired(tenantId,
reconciliationId, transactionId)` requires a `transactionId` that is
**committed** and belongs to this tenant — otherwise it throws:

```
repair must cite a committed Nexus transaction (<id> is <status>)
reconciliation <id> not found
```

That rule is the whole point: a repair is a consequential write, so it has the
same evidence requirements as any other. Closing a reconciliation with "fixed
manually" would leave a hole in the audit trail, and invariant 5 (nothing
disappears) is about exactly this.

Typical repair flow:

1. `reconcile-detect` → open rows with both values and the drifting system.
2. Decide the correct value (usually: the owner is right).
3. Run `tx-execute` for the capability that sets it — this is the transaction
   you will cite.
4. `reconcile-repair` with that transaction id.

## What your connector must do

- Emit `occurredAt` from the vendor, never `new Date()`.
- Normalize payload keys to ontology names; extra vendor fields go nowhere in an
  event (events carry shared meaning only).
- Keep event ids stable across retries — that is the dedupe key.
- Prefer webhooks when the vendor has them, and back them with a poll for the
  window the webhook missed; the dedupe makes overlap free.
- Do not attempt to "fix" drift from the connector. Report facts; repair is a
  governed transaction.
