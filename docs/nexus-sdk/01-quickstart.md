# Quickstart: a governed connector in five minutes

This page builds a complete connector, registers it, issues a grant as a human,
executes a capability and prints the outcome. Every step below was executed in
this repository; the output shown is the real output.

**You need:** the repository checked out, `npm install` done, Node 24.

## 1. The whole connector

Save this as `nexus-hello.mjs` in the repository root. The loader argument is
what lets plain Node import the TypeScript sources without a build step.

```js
// nexus-hello.mjs — run from the repository root:
//   node --no-warnings --loader ./scripts/ts-resolve.mjs nexus-hello.mjs
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DB = join(tmpdir(), `nexus-hello-${process.pid}.db`);
process.env.DATABASE_PATH = DB; // must be set before db.ts is evaluated
process.on("exit", () => {
  for (const s of ["", "-wal", "-shm"]) {
    try { rmSync(`${DB}${s}`, { force: true }); } catch { /* best effort */ }
  }
});

const { runWithTenant } = await import("./src/lib/tenant-context.ts");
const nx = await import("./src/lib/nexus/index.ts");

const rows = new Map();
let nextId = 1;

const connector = nx.defineConnector({
  manifest: {
    id: "acme-crm",
    version: "0.1.0",
    label: "Acme CRM (SDK example)",
    protocol: "rest",
    certification: "read-only-certified",
    system: "crm",
    owns: ["crm.customer"],
    entities: [{
      id: "customer",
      ontologyType: "crm.customer",
      sourceType: "AcmeCustomer",
      classification: "INTERNAL",
      async mapFromSource(row) {
        const r = row;
        return {
          ontologyType: "crm.customer",
          sourceConnector: "acme-crm",
          sourceType: "AcmeCustomer",
          sourceId: String(r.id),
          fields: { displayName: r.name, email: r.email, country: r.country },
          extensions: { acmePlan: r.plan },
          classification: "INTERNAL",
        };
      },
    }],
    capabilities: [{
      name: "crm.customer.create",
      version: "1.0.0",
      summary: "Create one customer in Acme CRM",
      inputSchema: {
        type: "object",
        required: ["name", "email"],
        properties: { name: { type: "string" }, email: { type: "string" }, country: { type: "string" } },
      },
      outputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      preconditions: ["email is unique in the tenant"],
      invariants: [],
      permission: "crm.customer.create",
      classification: "INTERNAL",
      idempotent: false,
      verificationLevel: 2,
      compensation: { name: "crm.customer.create.undo" },
      dataAuthority: 1,
      reliability: 0.99,
      async execute(input) {
        const id = `A${nextId++}`;
        rows.set(id, { id, ...input });
        return { id };
      },
      async verify(input, output) {
        const stored = rows.get(output.id);
        const passed = Boolean(stored) && stored.email === input.email;
        return { level: 2, passed, details: { readback: stored ?? null } };
      },
      async compensate(_input, output) {
        const removed = rows.delete(output.id);
        return { compensated: removed, partial: !removed, details: { removedId: output.id } };
      },
    }],
  },
});

await runWithTenant("acme", async () => {
  await nx.ensureNexusBooted();
  nx.registerConnector(connector);

  const grant = nx.createGrant({
    tenantId: "acme",
    subject: "agent:ap-clerk",
    actorId: "agent:ap-clerk",
    permission: "crm.customer.create",
    scope: { classificationCeiling: "INTERNAL", maxExecutions: 5, expiresInSeconds: 600 },
    createdBy: "human:alice",
  });

  const outcome = await nx.executeCapability({
    tenantId: "acme",
    actorId: "agent:ap-clerk",
    capability: "crm.customer.create",
    connectorId: "acme-crm",
    input: { name: "Globex", email: "ap@globex.example", country: "US" },
    grantId: grant.grantId,
  });

  console.log(JSON.stringify(outcome, null, 2));
});
```

## 2. Run it

```bash
node --no-warnings --loader ./scripts/ts-resolve.mjs nexus-hello.mjs
```

Real output:

```json
{
  "transactionId": "94ad00b9-6dca-48d2-8178-32856cd33af8",
  "status": "committed",
  "verificationLevel": 2,
  "verificationName": "state-verified",
  "output": {
    "id": "A1"
  },
  "evidence": [
    {
      "id": "09fc4e83-3121-49ca-8eea-489401d6914f",
      "claim": "crm.customer.create executed and verified",
      "verificationLevel": 2,
      "readback": {
        "readback": {
          "id": "A1",
          "name": "Globex",
          "email": "ap@globex.example",
          "country": "US"
        }
      },
      "witnessedAt": "2026-11-29T21:19:49.971Z",
      "sourceConnector": "acme-crm"
    }
  ]
}
```

## 3. What just happened

```mermaid
sequenceDiagram
  participant You
  participant Tenant as runWithTenant("acme")
  participant Boot as ensureNexusBooted()
  participant Reg as registry
  participant Human as createGrant (human:alice)
  participant Engine as executeCapability
  participant Conn as acme-crm

  You->>Tenant: enter tenant context
  Tenant->>Boot: register the reference fleet + held connectors once
  Boot->>Reg: registerConnector(acme-crm)
  Note over Reg: defineConnector already validated<br/>the manifest at import time
  You->>Human: grant crm.customer.create to agent:ap-clerk<br/>ceiling INTERNAL, 5 executions, 10 min
  Human-->>You: grantId
  You->>Engine: execute capability with grantId
  Engine->>Engine: resolve capability → connector
  Engine->>Engine: attenuate grant (actor, permission,<br/>expiry, budget, classification, scope)
  Engine->>Engine: check invariants (none here)
  Engine->>Conn: execute(input, ctx)
  Conn-->>Engine: { id: "A1" }
  Engine->>Conn: verify(input, output, ctx)
  Conn-->>Engine: { level: 2, passed: true, details }
  Engine->>Engine: persist evidence, status = committed
  Engine-->>You: TransactionOutcome
```

Three separate controls ran before `execute` was called, and you wrote none of
them:

1. `defineConnector` rejected an invalid manifest at import time.
2. `executeCapability` resolved the capability through the registry and
   attenuated the grant to this exact call.
3. `verify` had to pass before the transaction could claim `committed`.

Delete the `verify` function and rerun: the transaction still commits, but at
level 0 `acknowledged` with `details: { note: "no verify declared" }`. That
difference is the entire argument for declaring verification — see
[Transactions](07-transactions.md).

## 4. Watch a failure instead

Change `verify` to fail and rerun to see the compensation path:

```ts
async verify() {
  return { level: 2, passed: false, details: { readback: "not found" } };
}
```

The outcome becomes `status: "compensated"` (the `compensate` function removed
the row and reported `compensated: true, partial: false`) with
`error: "verification failed after execution"`. If `compensate` reported
`partial: true`, the status would be `needs_review` instead — the engine refuses
to call a partial reversal a success.

## 5. Where to put the code for real

The example keeps the fake backend in memory. A real connector package under
`src/lib/<vendor>.ts` follows the same shape as the reference fleet in
`src/lib/nexus/adapters.ts`:

- exports one `defineConnector({ manifest })`,
- gets registered from the boot path (`ensureNexusBooted` in
  `src/lib/nexus/index.ts`) alongside the fleet,
- is covered by a scenario in `scripts/check-nexus.mjs` and a contract check
  under `scripts/check-<vendor>-contract.mjs`.

Run the full regression suite at any point:

```bash
npm run check:nexus
```

It ends with `all passed` and exits 0 on a healthy tree (38 scenarios on the
current code; see [Testing](11-testing.md)).

## Next

- [Connector anatomy](02-connector-anatomy.md) — every manifest field and the
  validation rules `defineConnector` enforces.
- [Capabilities](04-capabilities.md) — what `verificationLevel`, `dataAuthority`
  and `reliability` actually change at runtime.
