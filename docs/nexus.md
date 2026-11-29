# Quillon Nexus

Nexus is the federated business-object layer: it presents every connected
system (ERP, CRM, accounting, …) as one governed ontology, keeps one
authoritative fact graph, and sends every consequential change through a single
transaction path. It is not a sync tool — the source systems stay the systems of
record; Nexus makes them answerable to one model, one history and one audit
trail.

## Model

```
connector schema ──compile──▶ ontology mapping ──review──▶ approved map
                                                               │
source records ──resolve entity──▶ cluster ──ingest facts──▶ bitemporal facts
                                                               │
agent intent ──attenuated grant──▶ transaction ──verify──▶ committed + evidence
                                        └──fail──▶ compensate ──▶ needs_review
```

Five invariants hold across the module:

1. **Ownership is by system class.** A field declares its owner as a system
   (`creditStatus → "erp"`), a connector declares which system it acts as
   (`manifest.system`), and only that system's writes are `authoritative`.
   Everyone else is `replicated` or `conflicting`. No connector can claim
   another system's authority, and an unregistered connector is its own system
   rather than inheriting one.
2. **The current view never shows a conflicting fact.** `readFactAt` orders
   per field with non-conflicting facts first and only then by transaction
   time, so a newer replica can never overwrite the authoritative value.
   Conflicts stay visible through `factHistory`.
3. **A breaking ontology change needs a human.** Removing or narrowing a field
   is refused unless the call carries an explicit `{decision: "approved"}`;
   an approved change retires the prior version so time-travel reads still see
   it. Republishing an identical definition adds no version.
4. **A repair cites evidence.** `markRepaired` only accepts a transaction that
   committed for the same tenant.
5. **No success claim without verification.** Every run is verified by reading
   the source back; a mismatch triggers compensation and the outcome is
   reported as `needs_review`, never as success. A read is verified by
   read-back *consistency*, so "record not found" is a committed outcome while
   a connector reporting data the source does not hold is caught.

## Ontology

Four layers in `nexus_ontology`, versioned per type:

| Layer | Meaning | Example |
| --- | --- | --- |
| 1 | Core, universal business objects | `core.party` |
| 2 | Domain extensions | `crm.customer`, `finance.invoice` |
| 3 | Vendor overlays (lossless vendor deltas) | `salesforce` field deltas |
| 4 | Tenant overlays | a tenant's own fields |

Each field carries type, required, classification (PUBLIC → INTERNAL →
CONFIDENTIAL → RESTRICTED) and, for write attempts, a sensitivity lock. Types
declare `identityFields` (what makes two records the same entity) and
`authoritativeFields` (which system owns which field).

The core vocabulary is seeded on boot (`ensureNexusBooted`), so a fresh install
has `core.party`, `crm.customer`, `crm.vendor`, `crm.contact`,
`finance.invoice`, `finance.payment` and `sales.order`.

## Semantic compiler

`compileMapping` maps a raw connector schema onto an ontology type with
explicit confidence, in three passes:

1. **Exact name** — `displayName` → `displayName`, confidence 1.
2. **Glossary** — the semantic dictionary (`FIELD_ALIASES`): `Account Name`,
   `Tax Identifier`, `Invoice No` and similar real-world spellings. Token
   overlap alone scores these at 0.5–0.67, below any usable threshold.
3. **Token similarity** — Dice coefficient over camel/snake-split tokens.

A mapping at or above `autoThreshold` (0.82) with a compatible type becomes
`automatic`. Between `reviewThreshold` (0.55) and the auto threshold, or for a
sensitive/locked field (`taxId`, `amount`, …), it becomes `requiresReview` with
a reason. Anything below stays `unmapped` and is kept as a lossless vendor
overlay suggestion — a vendor field is never silently dropped.

## Entity resolution

`resolveEntity` clusters records that describe the same real-world entity using
the type's identity fields and normalised identity values, with human
confirmation for ambiguous cases. `mergeClusters` unions two clusters only when
they agree on the ontology type; `unmergeMember` splits a record back out into
its own cluster without losing its fact history. Every member keeps its own
provenance (`connector_id`, `source_type`, `source_id`).

## Bitemporal facts

`nexus_facts` records `(cluster, field, value, ownership, source_system,
valid_from, transaction_at)`. `readFactAt(tenant, cluster, asOf)` returns the
state valid at that instant, so an audit can ask "what did we believe about
this customer on 3 March, and on what basis?". Ingest is append-only: a new
value never rewrites an old row.

## Authority and credentials

An agent never holds a credential and never holds a permission. It holds an
**attenuated grant** (`createGrant`/`attenuateGrant`/`revokeGrant`) that names
the permission, the scope (record refs, field refs, amount ceilings, currency),
an expiry and a maximum execution count. Attenuation only narrows: a caller can
never widen the classification ceiling or add to the scope. `executeCapability`
checks the grant, the classification ceiling and the approval gate before a
connector is touched; the broker resolves a credential *reference* from
`nexus_credentials` (a `credential_ref` into the deployment's secret store, plus
scopes — the table never holds secret material itself) and hands it to the
adapter for the duration of the call only. The reference is never returned to
the caller.

## Transactions

`executeCapability` is the only path that changes a system:

- **idempotency** — a retry with the same capability and input returns the
  recorded transaction instead of acting twice (capabilities are idempotent by
  default);
- **approval gate** — caps that `requiresHumanApproval` refuse to run without a
  human token;
- **verification** — the source is read back and compared; level 3 for a
  verified write, level 2 for a read;
- **compensation** — a failed verification runs the capability's compensating
  action and the transaction is reported `needs_review` with evidence;
- **evidence** — `nexus_evidence` rows record what was claimed, what was read
  back and when, so a report can be audited later.

Timeouts are never interpreted as success: an ambiguous upstream outcome is
`needs_review` with a compensation attempt recorded.

## Processes

A process template is a DAG of capability steps with inputs bound as
`$step.path`. `planProcess` compiles it into executable waves and reports
unsatisfied steps (missing capability, unmet dependency, cycle) before anything
runs; `runProcess` executes wave by wave and stops with an honest partial
result.

## Drift and reconciliation

`detectDrift` compares a replicating system's copy against the authoritative
one and records a `nexus_reconciliation` row per disagreement. Repair must go
through a transaction: `markRepaired` refuses a transaction id that did not
commit for the tenant, so a drift can never be closed with no effect behind it.

## HTTP API

`POST /api/nexus` with `{ "op": "...", "args": { ... } }`. Every response is
JSON; failures use `{ "error": { "code": "nexus_<status>", "message": "..." } }`.

| Group | Ops |
| --- | --- |
| Status | `status` |
| Ontology | `ontology-list` |
| Connectors | `connector-register`, `connector-list`, `connector-get`, `negotiate` |
| Compiler | `compile`, `mapping-list`, `mapping-approve`, `mapping-reject` |
| Resolution | `entity-resolve`, `cluster-merge`, `cluster-unmerge`, `cluster-history` |
| Facts / events | `event-ingest`, `event-list` |
| Authority | `grant-create`, `grant-list`, `grant-revoke` |
| Transactions | `tx-execute`, `tx-get`, `tx-list` |
| Processes | `template-save`, `template-list`, `template-get`, `template-plan`, `process-run` |
| Reconciliation | `reconcile-detect`, `reconcile-list`, `reconcile-repair` |

Example — compile a Salesforce schema and see what needs review:

```bash
curl -s http://127.0.0.1:3000/api/nexus -H 'content-type: application/json' -d '{
  "op": "compile",
  "args": {
    "connectorId": "salesforce-crm", "sourceType": "Account", "ontologyType": "crm.customer",
    "rawFields": [
      {"name": "accountName", "type": "string"},
      {"name": "emailAddress", "type": "email"},
      {"name": "taxIdentifier", "type": "string"}
    ]
  }
}'
```

`accountName` and `emailAddress` come back `automatic`; `taxIdentifier` comes
back `requiresReview` because `taxId` is a locked field.

## Agent tools

Nine tools in the unified registry (`src/lib/tool-registry.ts`), all
tenant-scoped and classed in `src/lib/nexus/classes.ts`:

`nx_connectors`, `nx_negotiate`, `nx_cluster_facts`, `nx_mappings`, `nx_drift`,
`nx_transactions`, `nx_process_plan`, `nx_events` — read; `nx_execute` — write,
bounded by the grant it is given and by the approval gate.

## Reference adapters

Four adapters (`src/lib/nexus/adapters.ts`) implement the connector SDK against
the published contracts, with fault injection for tests and demos:

| Adapter | System | Certification | Owns |
| --- | --- | --- | --- |
| `salesforce-crm` | crm | transaction | `crm.customer`, `crm.contact` |
| `netsuite-erp` | erp | transaction | `finance.invoice`, `finance.payment` |
| `quickbooks-accounting` | accounting | operational | accounting objects |
| `sap-s4` | erp | operational | ERP objects |

Certification is declared honestly: an adapter that has not been run against a
live tenant says `operational-certified`, not `transaction-certified`.

## Checks

```bash
npm run check:nexus     # 38 scenarios, isolated temp database
npx tsc --noEmit
```

The suite runs against its own `DATABASE_PATH` (set before any database module
is imported) and deletes the file on exit, so it can never write into
`.data/quillon.db`.

## Building a connector

The developer-facing documentation — architecture diagrams, the connector
declaration reference, grants, the saga, processes, the API and tools, testing
and troubleshooting — is in [nexus-sdk/README.md](nexus-sdk/README.md).
