# HTTP API and agent tools

Two surfaces expose the same engine: a POST endpoint for the app and external
integrations, and nine `nx_*` tools for chat and agents. Neither surface can do
anything a grant does not allow; they differ only in how the caller is
authenticated.

## The HTTP endpoint

`POST /api/nexus` — one op-based endpoint, session-gated, tenant-scoped,
rate-limited.

```bash
curl -sS -X POST "$BASE/api/nexus" \
  -H "content-type: application/json" \
  -b "$SESSION_COOKIE" \
  -d '{"op":"status"}'
```

Request envelope:

```json
{ "op": "tx-execute", "args": { "capability": "finance.invoice.create", "grantId": "…", "input": { … } } }
```

- Auth: `guard(req, { role: "member" })` — an unauthenticated call gets the
  guard's 401 before any parsing.
- Tenant: `tenantScope()`; every op runs inside it. Cross-tenant ids are treated
  as not found.
- Rate limit: 30 requests / 60 s per subject, keyed `nexus`; over-limit returns
  the limiter's 429 with `Retry-After`.
- Errors: `{ error: { code: "nexus_<status>", message } }` with a real status
  code. `GrantDeniedError` → 403 `grant denied: …`; `TransactionRejected` → 422;
  invalid body → 400 `invalid request: …`.

### Ops

| Op | Class | Key args | Returns |
| --- | --- | --- | --- |
| `status` | read | — | connectors with certification, counts |
| `ontology-list` | read | — | ontology types with layers and fields |
| `connector-register` | admin-ish | `id` (bundled adapter id only) | re-registers a reference adapter |
| `connector-list` | read | — | manifests |
| `connector-get` | read | `id` | one manifest or 404 |
| `compile` | write | `connectorId`, `sourceType`, `ontologyType`, `rawFields` | `CompileReport` |
| `mapping-list` | read | `connectorId?`, `status?` | mappings |
| `mapping-approve` | write | `id` | decided mapping (aborts if already decided) |
| `mapping-reject` | write | `id` | decided mapping |
| `entity-resolve` | write | `connectorId`, `sourceType`, normalized entity | `ResolvedEntity` |
| `cluster-history` | read | `clusterId`, `field?`, `asOf?` | facts, scoped read, history |
| `cluster-merge` | write | `fromClusterId`, `intoClusterId` | merged cluster |
| `cluster-unmerge` | write | `clusterId`, `connectorId`, `sourceType`, `sourceId` | new cluster id |
| `ingestion-token` | admin | `connectorId`, TTL | `nxi.…` single-use token |
| `event-ingest` | write | `connectorId`, `sourceEventId`, `normalizedEvent`, payload | `IngestResult` |
| `event-list` | read | `connectorId?`, `normalizedEvent?`, `limit?` | ingested events |
| `reconcile-detect` | write | — | `{ checkedClusters, drifts }` written |
| `reconcile-list` | read | `openOnly?`, `limit?` | reconciliation rows |
| `reconcile-repair` | write | `id`, `transactionId` | repaired row (tx must be committed) |
| `grant-create` | write | `subject`, `actorId`, `permission`, `scope`, `createdBy` | `GrantRef` |
| `grant-revoke` | write | `id` | revoked grant |
| `grant-list` | read | `subject?` | grants |
| `tx-execute` | **write** | `capability`, `connectorId?`, `input`, `grantId`, `recordRefs/fields/amount/currency?`, `humanApprovalToken?`, `timeoutMs?` | `TransactionOutcome` |
| `tx-get` | read | `id` | transaction + steps + evidence |
| `tx-list` | read | `status?`, `limit?` | transactions |
| `template-save` | write | template body | saved template |
| `template-get` | read | `id` | template |
| `template-list` | read | — | templates |
| `template-plan` | read | `id`, `minDataAuthority?`, `minReliability?`, `minVerificationLevel?` | `ProcessPlan` |
| `process-run` | **write** | `templateId`, `grantId`, `inputs`, `scopeRequests?` | `RunProcessResult` |
| `negotiate` | read | `action`, `minDataAuthority?`, … | ranked candidates |

Every consequential op writes an audit entry (`nexus.tx.execute`,
`nexus.grant.create`, `nexus.mapping.approve`, `nexus.cluster.merge`,
`nexus.ingestion.token`, …) with the actor and the ids involved.

`connector-register` accepts only the four bundled adapter ids
(`salesforce-crm`, `netsuite-erp`, `quickbooks-accounting`, `sap-s4`) and
returns 404 with `custom connectors register via the SDK` otherwise. Functions
cannot travel over HTTP, and execution must resolve to code that exists in the
process — HTTP can re-register the reference fleet, not introduce new code.

## The agent tools

`unifiedToolset(conversationId)` adds nine tools, all closing over the caller's
tenant and actor:

| Tool | Class | Input | Purpose |
| --- | --- | --- | --- |
| `nx_connectors` | read | `{}` | Certified connectors, owned domains, capabilities |
| `nx_negotiate` | read | `action`, `minReliability?`, `requiresCompensation?` | Ranked candidates with reasons |
| `nx_cluster_facts` | read | `clusterId`, `field?`, `asOf?` | Current + time-travel read, withheld fields, history |
| `nx_mappings` | read | `connectorId?`, `status?` | Mapping review state |
| `nx_drift` | read | `detect?` | Run drift detection, then list open drifts |
| `nx_transactions` | read | `status?`, `limit?` | Transaction list |
| `nx_events` | read | `connectorId?`, `normalizedEvent?`, `limit?` | Ingested event log |
| `nx_process_plan` | read | `templateId`, thresholds | Compiled plan, unsatisfied steps, hash |
| `nx_execute` | **write** | `capability`, `connectorId?`, `input`, `recordRefs?`, `fields?`, `amount?` | Run one capability |

```mermaid
flowchart LR
  A["agent"] -->|nx_execute| G{"grant covers it?"}
  G -->|no| D["status: denied<br/>'ask a human to create one'"]
  G -->|yes| E["executeCapability<br/>same engine, same attenuation"]
  E --> R["outcome returned verbatim"]
```

Design rules baked into the toolset:

- **Read tools go straight to the engine**; only `nx_execute` is a write, and
  it is classified that way in `NX_TOOL_CLASSES` (`src/lib/nexus/classes.ts`),
  which the tool-manifest generator and the authority checks read.
- **`nx_execute` never invents a grant.** It looks for a grant for the calling
  subject and capability; if none exists it returns
  `{ status: "denied", reason: "no grant covers <capability> for subject <id>; ask a human to create one" }`
  instead of throwing — a model can relay that sentence to a user.
- **The tool cannot widen scope.** `recordRefs`, `fields`, `amount` in the tool
  input are *scope requests* layered on the grant; the engine intersects them
  with the grant and denies anything outside.
- **Denied reads are explainable.** `nx_cluster_facts` returns
  `withheld: [<field names>]`, so an agent can say "I can't see the tax id"
  rather than reporting the field as absent.

## Which surface to use

| Caller | Surface |
| --- | --- |
| The workspace UI | HTTP |
| External integration / cron | HTTP with a session or service principal |
| Chat / agent | `nx_*` tools |
| Tests and scripts | the SDK functions directly, in `runWithTenant` |

## Worked call: execute, then inspect

```bash
curl -sS -X POST "$BASE/api/nexus" -H "content-type: application/json" -b "$SESSION_COOKIE" \
  -d '{"op":"tx-execute","args":{"capability":"crm.customer.create","connectorId":"acme-crm","grantId":"'$GRANT'","input":{"name":"Globex","email":"ap@globex.example"}}}'
```

```json
{"transactionId":"…","status":"committed","verificationLevel":2,"verificationName":"state-verified","output":{"id":"A1"},"evidence":[…]}
```

```bash
curl -sS -X POST "$BASE/api/nexus" -H "content-type: application/json" -b "$SESSION_COOKIE" \
  -d '{"op":"tx-get","args":{"id":"…"}}'
```

A `status: "failed"` outcome still arrives with HTTP 200: branch on the
transaction status, not the HTTP code (see
[Transactions](07-transactions.md#what-each-caller-sees)).
