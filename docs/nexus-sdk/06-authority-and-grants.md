# Authority: grants, attenuation, credentials

Nexus assumes every caller is an agent until a human says otherwise. Authority
is three separate mechanisms that must all agree:

```mermaid
flowchart LR
  H["humans"] -->|createGrant| G[(nexus_grants)]
  G -->|attenuateGrant<br/>per call| A["attenuated grant"]
  A -->|ExecutionContext.grant| C["connector execute()"]
  B["credential broker"] -->|mintCallToken<br/>120 s| T["opaque call token"]
  T --> C
  W["ingestion / elevated context"] -->|authorizeGraphWrite| GF[(fact graph)]
```

1. **Grants** say *who may do what, how much, until when.*
2. **Attenuation** re-checks and narrows the grant at the moment of execution.
3. **Credentials** are never handed to the connector; it receives a minted,
   short-lived, capability-scoped token.

The fact graph has a fourth, separate gate (`authorizeGraphWrite`) described at
the end of this page.

## Grants

```ts
const grant = createGrant({
  tenantId: "acme",
  subject: "agent:ap-clerk",          // who this grant is *about*
  actorId: "agent:ap-clerk",          // who may actually use it
  permission: "finance.invoice.create",
  scope: {
    classificationCeiling: "CONFIDENTIAL",
    maxExecutions: 20,
    expiresInSeconds: 3600,
    maximumAmount: 25_000,
    currency: "USD",
    recordRefs: ["vendor:acme-001"],
    fields: ["total", "vendor"],
    requiresHumanApproval: true,
  },
  createdBy: "human:alice",
});
```

`createGrant` returns a `GrantRef` and writes one row. `classificationCeiling`
defaults to `RESTRICTED` when the scope does not name one (fail closed).

Scope fields:

| Field | Effect when set |
| --- | --- |
| `classificationCeiling` | The highest data classification the grant may touch. |
| `maxExecutions` | Hard budget, spent atomically at attenuation. |
| `expiresInSeconds` | Grant dies after this long, measured from `created_at`. |
| `maximumAmount` / `currency` | Monetary ceiling for calls that declare an `amount`. |
| `recordRefs` | Allowlist of clusters or source-record refs. |
| `fields` | Allowlist of fields the call may read or write. |
| `requiresHumanApproval` | Forces the approval gate on every use. |

`revokeGrant(tenantId, id)` sets `revoked_at`; revoking twice throws
(`grant <id> not found or already revoked`). `listGrants(tenantId, subject?)`
is what a reviewer reads.

## Attenuation — the check that actually counts

`attenuateGrant` runs on **every** execution, inside the engine, after the
capability has been resolved. Order matters because the first failure is the one
reported:

```mermaid
flowchart TB
  S["executeCapability(grantId)"] --> G1{"grant exists<br/>and not revoked?"}
  G1 -->|no| D1["grant not found or revoked"]
  G1 -->|yes| G2{"grant.actorId<br/>= caller?"}
  G2 -->|no| D2["grant issued to X, not Y"]
  G2 -->|yes| G3{"permission equals<br/>capability name<br/>or a prefix of it?"}
  G3 -->|no| D3["grant covers A, not B"]
  G3 -->|yes| G4{"expired?"}
  G4 -->|yes| D4["grant expired"]
  G4 -->|no| G5{"execution budget left?"}
  G5 -->|no| D5["execution budget exhausted (n/m)"]
  G5 -->|yes| G6{"plan hash matches<br/>when both are set?"}
  G6 -->|no| D6["plan hash does not match<br/>the approved plan"]
  G6 -->|yes| G7{"recordRefs / fields<br/>inside scope?"}
  G7 -->|no| D7["record R outside grant scope"]
  G7 -->|yes| G8{"amount ≤ ceiling<br/>and currency matches?"}
  G8 -->|no| D8["amount N exceeds ceiling M"]
  G8 -->|yes| G9{"classification<br/>≤ ceiling?"}
  G9 -->|no| D9["data classification X exceeds<br/>grant ceiling Y"]
  G9 -->|yes| SP["spend 1 execution<br/>(atomic UPDATE … WHERE used < max)"]
  SP --> OK["effectiveScope handed to connector"]
```

Every denial throws `GrantDeniedError`, which the route turns into HTTP 403 with
`grant denied: <reason>` and the engine records as `nexus.tx.denied` in the
audit log. The transaction is marked `failed` with the reason in its evidence;
`execute` is never called.

Two behaviours that surprise people, both deliberate:

- **The budget is spent at attenuation, not at success.** A call that fails
  verification still consumed an execution. `refundExecution(grantId)` exists
  for a caller that decides a specific failure should be refunded; the engine
  does not refund automatically, because a failing call is exactly what a
  budgeted grant is protecting against.
- **Re-planning invalidates approval.** A grant created for a plan carries
  `planHash`; changing the plan changes the hash and the grant stops matching
  (`plan hash does not match the approved plan`). An approved plan is not an
  approved class of plans.

## Credentials

The connector never sees the stored secret:

```ts
const call = await ctx.credentialBroker.acquire("finance", "finance.invoice.create");
// { token: "nx.…", expiresAt: "2026-11-29T21:31:00.000Z" }
```

Behind `acquire`:

1. `nexus_credentials` holds a **reference**, not a secret
   (`credential_ref`).
2. `configureCredentialBroker({ resolveSecret, signingSecret, defaultTtlSeconds })`
   binds the broker to the platform's secret store. `resolveSecret` is how a real
   deployment reaches a KMS; nothing in the SDK stores the value.
3. `mintCallToken` derives `sha256(tenant|connector|capability|expires)` keyed
   by HMAC-`sha256(signingSecret)` and returns an `nx.`-prefixed token with a
   default 120 s TTL.
4. The default broker (`defaultCredentialBroker(tenantId)`) resolves the
   reference and mints on demand; a tenant with no registered credential gets
   `no credential registered for connector <id>`.

**What the token is and is not.** It is a bearer capability: short-lived and
scoped to one tenant, one connector and one capability. It is HMAC-signed with
the broker's signing secret and `verifyCallToken(token, expectation)` checks the
signature (`safeEqual` over the MAC), the expiry, and that the token's tenant,
connector and capability match what the caller is about to do — a token minted
for `invoice.create` is rejected at `customer.create`. It is *derived* from the
secret, so leaking it does not leak the secret and revoking the credential
invalidates nothing already minted (it expires within the TTL). It is not a
vendor-signed credential: a third-party endpoint cannot verify it without the
broker's signing secret, so do not build a vendor-side authorization decision on
it — verify it in the connector process that holds the secret.

## Graph write authority

The fact graph is not writable through a grant. A graph write must carry a
`GraphWriteContext` whose `authority` is one of two things:

```mermaid
flowchart TB
  W["ingestFacts / graph write"] --> A{"ctx.authority"}
  A -->|"ingestion"| T["verify nxi.<payload>.<sig><br/>tenant + connector + expiry<br/>+ single use (jti)"]
  A -->|"elevated"| E1{"role includes admin?"}
  E1 -->|no| X1["not_admin"]
  E1 -->|yes| E2{"confirmed === true?"}
  E2 -->|no| X2["not_confirmed"]
  E2 -->|yes| E3{"reason ≥ 8 chars?"}
  E3 -->|no| X3["reason_required"]
  E3 -->|yes| OK["write proceeds, actor recorded"]
  T --> OK
  A -->|"anything else"| X4["authority_invalid"]
  W -->|"tenant mismatch"| X5["tenant_mismatch"]
```

- **Ingestion tokens** — `mintIngestionToken({ tenant, actor, roles }, connectorId)`
  requires the `admin` role, names exactly one connector, and produces
  `nxi.<payload>.<signature>` (HMAC-SHA256 over `{jti, tenant, connector, issue,
  exp}` with `QUILLON_GRAPH_SECRET`). The payload is consumed **once**: a
  replayed token is refused. This is how a connector pipelines source records
  without a human in the loop, while a stolen token dies on first use.
- **Elevated writes** — for a human operator fixing the graph directly. Needs
  the `admin` role, `confirmed: true`, and a written `reason` of at least eight
  characters. The actor and reason are recorded.

Every refusal throws `GraphWriteDeniedError` with a machine-readable `code`
(`tenant_mismatch`, `not_admin`, `token_required`, `token_invalid`,
`token_replayed`, `reason_required`, …) so callers can map it to a 403 without
string matching. Refused writes and conflicting values are recorded
(`recordGraphConflict`), never dropped.

## Record-level access control

A fact carries the ACL of the source record it came from:

```ts
FactAcl = { visibility: "tenant" | "restricted", readers: string[], writers: string[], source: string }
```

`normalizeAcl(input, connectorId)` runs at write time. Its rule is the safest
possible default: **an unrecognised declaration is a restriction, not a
licence.**

| Input from the connector | Stored ACL |
| --- | --- |
| nothing / not an object | tenant-wide |
| `visibility: "restricted"` with `readers` | restricted to those readers |
| malformed JSON in the column | restricted, no readers (never widened) |
| a reader/writer list without `visibility` | treated as restricted |

Reads go through `readFactAtScoped(ctx, clusterId, asOf)`, which returns a
`ScopedRead` with `values`, the `withheld` field names and the reason. Withheld
fields are **named, not silently dropped**, so an agent knows the difference
between "no value" and "not allowed to see this value". `ctx.elevated` is a
break-glass read and the caller must record why.

`canReadFact` matches a subject against a reader entry by exact id or role, so
`role:admin` in `readers` grants every admin.

## Checklist

- [ ] Every write capability has a grant path; no "internal" bypass.
- [ ] Seeded grants are seeded in a test, not in production.
- [ ] `maxExecutions` and `expiresInSeconds` are set for anything an agent
      drives unattended.
- [ ] The tag/field scope matches what the capability actually touches.
- [ ] Credentials live in `nexus_credentials` as references only.
- [ ] Ingestion pipelines use `mintIngestionToken`, not elevated writes.
