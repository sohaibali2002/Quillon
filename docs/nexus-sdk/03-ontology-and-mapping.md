# Ontology and semantic mapping

The ontology is the reason two systems can disagree about a field and still be
comparable. It is a versioned, four-layer model; connectors map into it, never
around it.

## The four layers

```mermaid
flowchart TB
  L4["Layer 4 — tenant overlays<br/>your fields, never shared"]
  L3["Layer 3 — vendor overlays<br/>lossless per-vendor deltas"]
  L2["Layer 2 — domain extensions<br/>crm.*, finance.*, procurement.*"]
  L1["Layer 1 — core<br/>core.party, core.document, core.address …"]
  L1 --> L2 --> L3 --> L4
```

| Layer | Content | Who writes it |
| --- | --- | --- |
| 1 core | Universal objects every business has: party, document, address, money | Platform, release-gated |
| 2 domain | Extensions per domain: `crm.customer`, `finance.invoice`, `finance.payment`, `sales.order` | Platform, release-gated |
| 3 vendor | Vendor-specific deltas, preserved losslessly instead of squeezed into core | Connector authors, additive only |
| 4 tenant | Tenant-specific fields | The tenant, never exported |

Breaking changes (removing a type or field, changing a field's type or
ownership) require review; the regression suite asserts that an unreviewed
breaking change is refused (`scripts/check-nexus.mjs`, ontology versioning
scenario). Additive changes are accepted.

## Types and fields

Each ontology type declares:

```ts
{
  id: "crm.customer",
  layer: 2,
  label: "Customer",
  identityFields: ["displayName", "email"],      // used by entity resolution
  fields: { displayName: { type: "string", classification: "INTERNAL" }, … },
  authoritativeFields: { displayName: "crm", email: "crm", creditStatus: "accounting" },
}
```

`authoritativeFields` is the ownership table and the single most important
declaration on this page: it says **which system class** owns each field. The
graph uses it at write time (invariant 2):

- the owning system writes `authoritative`;
- every other system writes `replicated`;
- a replicated value that disagrees with the authoritative one is stored as
  `conflicting` plus a conflict row — the incumbent is never overwritten;
- a field with no declared owner is treated as authoritative for whoever
  writes it, which is correct only for genuinely single-source fields.

```mermaid
flowchart LR
  W["connector write<br/>(system: erp)"] --> Q{"field owner?"}
  Q -->|"erp"| A["authoritative fact"]
  Q -->|"crm"| R{"value equals<br/>current authoritative?"}
  R -->|yes| N["no-op<br/>(idempotent re-ingest)"]
  R -->|no| C["conflicting fact<br/>+ nexus_graph_conflicts row"]
  Q -->|"none declared"| A
```

Classification is per field, with a tenant-level ceiling applied by grants. An
entity can raise a field's classification but never lower it; the engine uses
`maxClassification` when the two disagree.

## The semantic compiler

`compileMapping` turns a raw vendor schema into proposed ontology mappings, so
nobody hand-maps 400 fields on day one. It applies three techniques in
priority order:

```mermaid
flowchart TB
  F["raw field<br/>name + type"] --> E{"exact name match<br/>(normalized)"}
  E -->|yes| M1["confidence 1.0<br/>auto"]
  E -->|no| G{"glossary match<br/>FIELD_ALIASES"}
  G -->|"exact alias"| M1
  G -->|"alias is substring"| M2["confidence 0.9<br/>auto"]
  G -->|no| S{"token similarity<br/>(Dice coefficient)"}
  S -->|"≥ autoThreshold"| M3["auto"]
  S -->|"≥ reviewThreshold"| M4["requires review"]
  S -->|below| U["unmapped<br/>stays vendor-local"]
  M1 & M2 & M3 --> T{"type compatible?"}
  T -->|no| M4
  T -->|yes| OK["accepted mapping row"]
```

- **Exact match** — normalized name equality after stripping punctuation and
  stop words (`the, a, an, of, id, no, num, code, field, value`).
- **Glossary** — a curated alias dictionary. This exists because token overlap
  alone scores `"Account Name"` against `displayName` at 0.50 and
  `"Tax Identifier"` against `taxId` at 0.67 — below any usable threshold — while
  a human would call them identical. The glossary recognises the real spellings
  (`account name`, `customer name`, `legal name`, `tin`, `ein`, `vat number`, …).
- **Similarity** — Dice coefficient over token sets, computed after
  camelCase/snake_case splitting. It is the weakest signal and runs last.

A type gate sits on top: a `string` source field can never auto-map to a
`number` ontology field, whatever the name says.

Public pieces:

```ts
compileMapping({ tenantId, connectorId, sourceType, ontologyType, rawFields, options? }): CompileReport
similarity(a: string, b: string): number   // 0..1, exported for tests
```

`CompileReport` splits the result three ways, and the split is the review
workflow:

| Bucket | Meaning | What happens next |
| --- | --- | --- |
| `automatic` | confident enough to accept | written as `approved` mapping rows |
| `requiresReview` | plausible but uncertain | queued for a human (`pending`) |
| `unmapped` | no usable candidate | field stays in the vendor overlay; no shared meaning |

Thresholds are `autoThreshold` and `reviewThreshold` in `CompileOptions`; the
defaults are tuned for the alias dictionary in `src/lib/nexus/semantic-compiler.ts`.

## Mapping governance

Mappings are rows, not config files, because they are decisions with an author:

```mermaid
stateDiagram-v2
  [*] --> pending: requires review
  [*] --> approved: automatic
  pending --> approved: mapping-approve (reviewedBy)
  pending --> rejected: mapping-reject
  approved --> [*]
  rejected --> [*]
```

- Approving or rejecting a decided mapping throws (`mapping … not found or
  already decided`); decisions are not silently re-decided.
- `mapping-list` returns every mapping with its confidence, technique and state,
  which is what an auditor reads.
- A generated connector whose mappings are still `pending` keeps its
  `generated: true` cap and therefore cannot declare writes. The two gates are
  the same gate: approved mappings plus a developer's review.

## Versioning rules the suite enforces

| Change | Allowed without review? |
| --- | --- |
| Add a type | yes |
| Add a field to an existing type | yes |
| Add a vendor overlay field | yes |
| Add a tenant overlay field | yes |
| Remove a field | **no** |
| Change a field's type | **no** |
| Add `semanticLock` to a field | **no** |
| Add an identity field | **no** |
| Change the parent type | **no** |

`classifyChange` is the function behind the table; `saveOntologyType(def, review)`
throws `ontology change for <id> is breaking (<reasons>) and requires an explicit
review decision` unless the review object says `approved`, and on approval the
previous version is retired rather than deleted, so point-in-time reads still see
it. Republishing an identical definition is a no-op (`reason: "no semantic
change"`) instead of a duplicate version.

Version bumps travel with the connector `manifest.version`; a connector release
that relies on a newer ontology layer will not load against an older one.

## Checklist for a new mapping

- [ ] Every `mapFromSource` output is keyed by **ontology** field name, not the
      vendor's.
- [ ] Vendor-only fields go in `extensions`, never into a shared field.
- [ ] Fields with a declared owner are not written by a non-owner except as
      replication (that is fine; it becomes `replicated`).
- [ ] `acl` is passed through when the source record is restricted, or it
      arrives tenant-wide.
- [ ] Compiler proposals were reviewed, not bulk-approved.
