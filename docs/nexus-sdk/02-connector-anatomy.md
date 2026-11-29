# Connector anatomy

A connector is a plain object produced by `defineConnector`. Nothing is
registered, connected or fetched at definition time — the call only validates
the declaration and returns it. Everything else (registration, health, grants,
execution) happens later, through the engine.

```ts
import { defineConnector } from "@/lib/nexus/sdk";

export const acmeCrm = defineConnector({
  manifest: {
    id: "acme-crm",
    version: "0.1.0",
    label: "Acme CRM",
    protocol: "rest",
    certification: "read-only-certified",
    system: "crm",
    owns: ["crm.customer", "crm.contact"],
    entities: [/* … */],
    capabilities: [/* … */],
    events: [/* … */],
    invariants: [/* … */],
  },
});
```

## The shape

```mermaid
classDiagram
  class NexusConnector {
    manifest: ConnectorManifest
    health(): HealthReport
  }
  class ConnectorManifest {
    id: string
    version: string
    label: string
    protocol: Protocol
    certification: CertificationGrade
    generated?: boolean
    system?: string
    owns?: string[]
    entities: EntityDefinition[]
    capabilities: CapabilityDefinition[]
    events?: EventDefinition[]
    invariants?: InvariantDefinition[]
  }
  NexusConnector *-- ConnectorManifest
  ConnectorManifest *-- EntityDefinition
  ConnectorManifest *-- CapabilityDefinition
```

## Manifest fields

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `id` | string | yes | Kebab-case identity key. Must match `/^[a-z][a-z0-9-]*$/` or `defineConnector` throws. Appears in every fact's `authoritySystem`, every transaction step and the API. |
| `version` | string | yes | Package version. Release versions of a connector together with ontology versions; see [Ontology](03-ontology-and-mapping.md). |
| `label` | string | yes | Human name shown in the workspace and `status`. |
| `protocol` | `rest` \| `graphql` \| `soap` \| `odata` \| `sql` \| `webhook` \| `simulated` | yes | Transport class. The engine does not act on it; it is used for display, negotiation caveats and test diagnostics. |
| `certification` | `experimental` \| `read-only-certified` \| `operational-certified` \| `transaction-certified` \| `enterprise-certified` | yes | Trust label reported by the registry and `status`. Declare it honestly — an adapter not run against a live tenant is `operational-certified`, never `transaction-certified`. Grants and human approval are what actually gate writes; the label is not authority. |
| `generated` | boolean | no | Set by compiler-generated packages. While true, `defineConnector` refuses to load the package if it declares any write capability (`!idempotent` or a name matching `create\|update\|delete\|post\|issue`). A developer must review and set `generated: false`. |
| `system` | string | no | System class the connector acts as: `erp`, `crm`, `accounting`, `procurement`, … Field ownership in the ontology is declared per **system class**, so a connector without `system` is treated as its own private system and never wins an authority comparison. |
| `owns` | string[] | no | Ontology domains this connector is authoritative for (`crm.customer`). Used by negotiation to score "owns the fact domain", and by nothing else — ownership of a *field* is declared in the ontology, not here. |
| `entities` | `EntityDefinition[]` | defaults `[]` | Records this connector maps into the ontology. |
| `capabilities` | `CapabilityDefinition[]` | defaults `[]` | Consequential actions this connector exposes. |
| `events` | `EventDefinition[]` | defaults `[]` | Vendor events and their normalization. |
| `invariants` | `InvariantDefinition[]` | defaults `[]` | Business rules checked around writes. |

## What `defineConnector` validates

The constructor is deliberately strict: a bad declaration fails at import, not
in production. It throws `NexusSdkError` for:

- a manifest `id` that is not kebab-case (`connector id "AcmeCRM" must be kebab-case`);
- an entity without `ontologyType` (`entity customer: missing ontologyType`);
- an entity whose `mapFromSource` is not a function;
- any capability that fails `validateCapability` (see below);
- a `generated: true` package with write capabilities, naming each offending
  capability in the message.

`validateCapability` rejects:

| Rule | Error text |
| --- | --- |
| Name must be a dotted business name with at least three segments (`domain.object.verb`) | `capability name "createCustomer" must be dotted business name (domain.object.verb)` |
| `permission` must be present | `capability x: missing permission` |
| `inputSchema` / `outputSchema` must be structurally valid JSON Schema objects | `capability x.input: …` |
| `dataAuthority` in `[0,1]` | `… dataAuthority out of range` |
| `reliability` in `[0,1]` | `… reliability out of range` |
| `requiresHumanApproval` requires a declared `compensation` | `… human-approved capabilities must declare compensation` |

The last rule is the SDK encoding of invariant 4: if a human has to approve a
write, the write must be reversible, or it can never be honestly reported as
failed-and-fixed.

The same contract is enforced at runtime. Before `execute`, the engine calls
`validateAgainstContract(input, inputSchema)`; a mismatch fails the transaction
at status `failed` with the contract problems in the step's `error` column and
`execute` is never called. Structural checks only: `required`, primitive types,
nested objects. Ranges, formats and cross-field rules belong in
`preconditions` and `invariants`, which the engine checks separately.

```ts
export function validateAgainstContract(value: unknown, schema: JsonSchema, path = "input"): string[];
```

## The connector object

`defineConnector` returns `{ manifest, health }`. `health()` resolves
`{ connectorId, healthy: true }` by default; override it in the returned object
if the vendor has a cheap ping endpoint. The engine does not call `health()`
during execution — a failing health check never blocks a transaction, it only
feeds `status` reporting.

## Registration and boot

`registerConnector(connector)` adds it to the process-wide registry. The server
does this once, lazily, behind `ensureNexusBooted()` in
`src/lib/nexus/index.ts`:

```mermaid
sequenceDiagram
  participant Caller as first tool/route call
  participant Boot as ensureNexusBooted()
  participant Fleet as registerReferenceFleet()
  participant Reg as registry
  Caller->>Boot: await ensureNexusBooted()
  alt already booted
    Boot-->>Caller: resolved promise
  else first call
    Boot->>Fleet: register salesforce, netsuite, quickbooks, sap-s4
    Fleet->>Reg: registerConnector(×4)
    Boot-->>Caller: resolved
  end
  Note over Boot: a failed boot clears the promise,<br/>so a later call retries instead of<br/>seeing a half-registered fleet
```

Registering the same connector id twice replaces its entry, which is what lets
a test drive the same id with different behaviour in one process.

To add your own connector at runtime (scripts, tests, self-hosted deployments),
register it inside a tenant context after boot:

```ts
import { ensureNexusBooted, registerConnector } from "@/lib/nexus";
await ensureNexusBooted();
registerConnector(acmeCrm);
```

Do not register from module top level inside `src/lib`: it runs before
migrations on a cold database and on every module reload.

## Entities (one paragraph; details on page 3)

An `EntityDefinition` declares one source record shape: `id`, `ontologyType`,
`sourceType`, `classification`, and `mapFromSource(row)`. `mapFromSource` must
return a `NormalizedEntity` — ontology type, source coordinates, `fields` keyed
by **ontology field name**, `extensions` for vendor-only fields, a
classification, and optionally the source record's `acl`. Returning raw vendor
field names is the most common mapping bug; the compiler's review step catches
it, but the connector is wrong until fixed.

## Where the reference implementations live

`src/lib/nexus/adapters.ts` holds four complete connectors: `salesforce` (CRM,
OData-ish), `netsuite` (ERP), `quickbooks` (SMB accounting), `sap-s4` (enterprise
ERP, OData). Each declares entities, read and write capabilities, verification
and compensation, and each can be switched into a fault mode
(`none | timeout | error | ack-no-effect`) for testing. Read `sap-s4` last — it
is the fullest example.
