# Testing a connector

The repository ships a regression suite that treats Nexus the way an auditor
would: it drives the SDK, injects the failure modes vendors actually produce,
and asserts the platform's promises hold. Your connector should get the same
treatment before it is allowed near production data.

```bash
npm run check:nexus
```

Output ends with `all passed` and exit code 0 on a healthy tree. Every scenario
prints `PASS <area>: <assertion>`; a failure prints `FAIL` with the assertion
diff and sets a non-zero exit.

## The four layers of testing

```mermaid
flowchart TB
  L1["1. Contract tests<br/>schema + declaration validity"]
  L2["2. Scenario tests<br/>one business case end to end"]
  L3["3. Fault injection<br/>timeout / error / ack-no-effect"]
  L4["4. Property checks<br/>the five invariants under repetition"]
  L1 --> L2 --> L3 --> L4
```

### 1. Contract tests

`validateCapability` and `defineConnector` already reject bad declarations at
import, so the contract layer is mostly free: import your module in a test and
a malformed manifest fails the test. Add a contract file per vendor, modelled on
`scripts/check-<vendor>-contract.mjs`:

- every capability name resolves through `negotiate` for its bare action;
- every `compensation` names a capability that exists in the same manifest or
  the fleet;
- every entity's `mapFromSource` output validates against the ontology type's
  fields (unknown field names fail);
- every event's `normalize` returns the declared `normalizedEvent`.

### 2. Scenario tests

One scenario per business outcome, in this shape:

```ts
await runWithTenant("test-tenant", async () => {
  await ensureNexusBooted();
  registerConnector(myConnector);

  const grant = createGrant({
    tenantId: "test-tenant", subject: "agent:t", actorId: "agent:t",
    permission: "finance.invoice.create",
    scope: { classificationCeiling: "INTERNAL", maxExecutions: 5, expiresInSeconds: 60 },
    createdBy: "human:test",
  });

  const outcome = await executeCapability({
    tenantId: "test-tenant", actorId: "agent:t",
    capability: "finance.invoice.create", connectorId: "my-vendor",
    input: { … }, grantId: grant.grantId,
  });

  assert.equal(outcome.status, "committed");
  assert.equal(outcome.verificationLevel, 2);
});
```

Scenarios worth having, at minimum:

| Scenario | Assert |
| --- | --- |
| Happy path | `committed`, expected level, output shape |
| Verify fails, reversal ok | `compensated`, effect really gone |
| Verify fails, reversal partial | `needs_review`, `partial: true` in evidence |
| Vendor times out | `needs_review` (or `compensated` with declared compensation), never `committed` |
| Vendor acknowledges, no effect | verification catches it — this is the `ack-no-effect` case |
| No grant | `GrantDeniedError`, no `execute` side effect |
| Grant with wrong classification | denied, reason names the ceiling |
| Grant budget exhausted | denied on the N+1 call |
| Approval required, no token | denied and audited |
| Re-ingesting the same record | no duplicate facts |

### 3. Fault injection

The reference fleet models four behaviours, and your adapter should expose the
same switch for its own tests:

```ts
type FaultMode = "none" | "timeout" | "error" | "ack-no-effect";
```

| Mode | Simulates | Expected platform behaviour |
| --- | --- | --- |
| `none` | healthy vendor | commit on verification |
| `timeout` | load balancer drop after the write landed | ambiguous → `needs_review` / compensate |
| `error` | 500 before any effect | `failed`, no compensation needed |
| `ack-no-effect` | 200 with no write | verification fails → compensate |

`ack-no-effect` is the mode to build first. It is the one that separates a
connector with a real `verify` from one that just trusts HTTP 200.

The reference adapters are in `src/lib/nexus/adapters.ts` — `salesforce`,
`netsuite`, `quickbooks`, `sap-s4` — each with a `setFault(mode)` helper used by
the suite.

### 4. Property checks

Repetition is where sagas break. Two properties are cheap to test and catch
most real bugs:

- **Idempotency** — execute the same call twice with the same idempotency key
  and assert one effect, one committed transaction, and a second outcome that
  does not create a duplicate record.
- **Budget monotonicity** — with `maxExecutions: 3`, the fourth call is denied
  regardless of how the first three ended.

## What the suite covers today

`scripts/check-nexus.mjs` runs 38 scenario checks across:

- ontology versioning (breaking change refused without review; additive allowed),
- semantic compilation and mapping review decisions,
- entity resolution (identity key, probabilistic attach above threshold, human
  merge, split),
- graph write authority (ingestion token single use, admin+elevated+reason),
- record ACL redaction with withheld names,
- grants (attenuation order, budget, expiry, record/field scope, classification
  ceiling),
- the saga (commit, verify fail → compensate, partial → needs_review, timeout
  ambiguity),
- drift detection and reconciliation repair requiring a committed transaction,
- process planning (unsatisfied steps, cycles, hash stability),
- boot (certification grades reported, tools gate on the boot promise, one
  registration for concurrent callers, a cold process sees the fleet).

Run a single area while iterating:

```bash
npm run check:nexus 2>&1 | grep -E "PASS (graph|grant|saga)"
```

## CI

`npm run check:nexus` is wired into the CI workflow (`.github/workflows/ci.yml`)
alongside the security checks. A connector that only passes by hand is not
merged.

## Checklist before shipping a connector

- [ ] `defineConnector` imports clean in a test.
- [ ] Contract test: names, compensations, mapping validity, event normalization.
- [ ] Ten scenarios from the table above.
- [ ] `ack-no-effect` covered.
- [ ] Idempotency and budget properties.
- [ ] `npm run check:nexus` green, plus your own scenario file.
- [ ] No secrets in the connector; credentials fetched through the broker.
