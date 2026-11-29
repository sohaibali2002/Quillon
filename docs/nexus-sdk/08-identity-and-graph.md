# Identity resolution and the fact graph

Two systems naming the same customer differently is the normal case, not the
exception. Nexus keeps them together with a **cluster** (the resolved entity)
and a **cluster member** per source record, then stores **facts** per field
with two clocks and a per-fact ACL.

```mermaid
erDiagram
  nexus_clusters ||--o{ nexus_cluster_members : "groups"
  nexus_clusters ||--o{ nexus_facts : "holds"
  nexus_facts ||--o{ nexus_graph_conflicts : "raises"
  nexus_clusters {
    string id
    string ontology_type
    string resolution
  }
  nexus_cluster_members {
    string connector_id
    string source_type
    string source_id
    string identity_key
    string matched_on
    real confidence
    string merged_by
  }
  nexus_facts {
    string field
    string value
    string ownership
    string authority_system
    string valid_from
    string valid_to
    string transaction_at
    string acl
    string classification
  }
```

## Resolution

`resolveEntity(tenantId, entity)` returns
`ResolvedEntity { clusterId, created, confidence, matchedOn }` and runs four
steps in a fixed order — cheapest and most certain first:

```mermaid
flowchart TB
  S["normalized entity"] --> K{"identity key<br/>computable?"}
  K -->|yes| K1{"cluster has a member<br/>with that key?"}
  K1 -->|yes| M1["attach → matchedOn: identity-key<br/>confidence 1"]
  K1 -->|no| S2
  K -->|"no (a required identity field is empty)"| S2{"same source record<br/>already a member?"}
  S2 -->|yes| M2["attach → existing-member<br/>(idempotent re-ingest)"]
  S2 -->|no| P{"displayName present?"}
  P -->|yes| P1{"any same-type cluster's<br/>displayName similarity ≥ 0.93?"}
  P1 -->|yes| M3["attach → probabilistic-display-name<br/>confidence = score"]
  P1 -->|no| N["new cluster<br/>resolution: deterministic"]
  P -->|no| N
```

**Identity key.** `identityKey(ontologyType, fields)` hashes the ontology type's
`identityFields` (lower-cased, trimmed, `|`-joined) to 32 hex chars. If any
identity field is missing or empty, the key is `null` and the deterministic step
is skipped — that is deliberate: a partial key is a wrong key.

**Similarity.** Token-set Dice coefficient over the two `displayName` values,
with camelCase/snake_case splitting and stop-word removal. The threshold is
`MERGE_THRESHOLD = 0.93`, which is high on purpose: `"Acme Corp"` and
`"Acme Corporation"` score above it; `"Acme East"` and `"Acme West"` do not.

**What is automated and what is not.** A *member* attach at ≥ 0.93 is automatic
and recorded (`matchedOn: probabilistic-display-name`, with the score). A
*cluster merge* — collapsing two clusters that were created separately — is
**never** automatic: `mergeClusters(tenantId, from, into, mergedBy)` requires a
human identity and records `merged_by`, `merged_at` and
`matched_on: human-confirmed-merge`. Merging across ontology types throws
(`cannot merge clusters of different ontology types`).

**Splits.** `unmergeMember(tenantId, clusterId, connectorId, sourceType,
sourceId)` moves one source record and that connector's facts into a fresh
cluster (`resolution: split`, `matched_on: human-confirmed-split`). The other
members stay where they were. Wrong predictions can therefore be corrected
without losing history.

## Writing facts

`ingestFacts(input, ctx)` writes one version per field:

```ts
await ingestFacts(
  { tenantId, clusterId, entity, validFrom, confidence },
  { tenantId, actorId, roles, authority: "ingestion", ingestionToken },
);
```

The write is gated by `authorizeGraphWrite` (see
[Authority](06-authority-and-grants.md#graph-write-authority)) — a connector
cannot skip it.

Per field:

```mermaid
flowchart TB
  F["field from NormalizedEntity"] --> O{"ontology field owner<br/>= this system?"}
  O -->|yes| A["ownership: authoritative"]
  O -->|no| R["ownership: replicated"]
  R --> C{"replicated value equals<br/>current authoritative?"}
  C -->|yes| SKIP["no new version<br/>(idempotent re-ingest)"]
  C -->|no| CF["ownership: conflicting<br/>+ recordGraphConflict<br/>(both values, both systems)"]
  A --> W["insert fact version<br/>validFrom / transactionAt / acl"]
  CF --> W
```

Rules the code enforces:

- **Idempotent re-ingest**: a write of the same value against the current
  authoritative fact inserts nothing.
- **Closing prior validity**: a new authoritative value sets the previous
  fact's `valid_to` to the new `valid_from`, so point-in-time reads see non-
  overlapping windows.
- **No overwrite of the owner**: a non-owner disagreeing produces a
  `conflicting` fact and a conflict row. The authoritative fact is untouched.
  This is the mechanism behind drift detection.
- **ACL travels with the fact**: each fact row stores the source record's ACL
  (`normalizeAcl`, fail-closed). Redaction happens at read time, per row, not
  by a later filter.

## Reading facts

```ts
const scoped = readFactAtScoped(ctx, clusterId, asOf);
// { values: { displayName: "Acme", creditLimit: 25000 }, withheld: ["taxId"] }
```

- One `asOf` applies to both clocks: `valid_from <= asOf` for validity and
  `transaction_at <= now` for knowledge — so a read is "as the business was at
  `asOf`, using what we know now".
- Precedence when several facts cover the same field: `authoritative` before
  `replicated` before `conflicting`; within a class, newest transaction first.
- ACL-denied fields are **returned in `withheld`**, never silently missing.
  `readFactAt` is the values-only variant.
- `factHistory(ctx, clusterId, field?)` returns every version the caller may
  see — values, ownership, authority system, both clocks, confidence — which is
  the view an auditor needs for "who changed this and when did we learn it".

## Conflicts

`recordGraphConflict(record)` writes a row with both systems and both values
(the incumbent, the challenger, the kind, and who reported it);
`listGraphConflicts(ctx, clusterId, limit)` reads them under the same record ACL
as the facts. There is no "dismiss" — a conflict is closed by a transaction (the
same rule as reconciliation repairs) or left open. Leaving it open is honest;
hiding it is not.

## Worked example: the same customer in two systems

```mermaid
sequenceDiagram
  participant CRM as salesforce
  participant ERP as netsuite
  participant ER as resolveEntity
  participant G as facts

  CRM->>ER: { email ap@acme.com, displayName "Acme Corp" }
  ER-->>G: new cluster C1 (salesforce member, identity-key on email)
  ERP->>ER: { email ap@acme.com, displayName "ACME Corporation" }
  Note over ER: identity key matches (email is an identity field) →<br/>same cluster, no fuzzy guess needed
  CRM-->>G: displayName "Acme Corp", email ap@acme.com
  ERP-->>G: creditStatus "on hold"
  Note over G: crm.customer declares email → crm,<br/>creditStatus → erp; displayName has no owner
  CRM-->>G: creditStatus "active"
  G-->>G: crm is not the creditStatus owner →<br/>replicated "active" vs authoritative "on hold"<br/>→ conflicting fact + conflict row
```

The lesson: identity fields do the heavy lifting. `crm.customer` uses
`identityFields: ["email", "identifiers"]` — an email or a tax id is stronger
than a name. Pick identity fields that are actually present in source data, and
the fuzzy path will almost never decide anything on its own.

## Checklist

- [ ] `identityFields` on the ontology type are actually present in your source
      data; a key that is always null means every record becomes a cluster.
- [ ] `displayName` is mapped — without it, the probabilistic step cannot run.
- [ ] `acl` is passed through for restricted source records.
- [ ] Facts are ingested with `authority: "ingestion"` and a token, not with an
      elevated bypass.
- [ ] Merges and splits are done by a named human, never by a scheduled job.
