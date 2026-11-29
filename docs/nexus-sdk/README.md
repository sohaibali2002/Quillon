# Nexus SDK documentation

Quillon Nexus is the integration framework that turns each connected system —
ERP, CRM, accounting, ticketing — into a set of typed declarations that share
one business ontology, one fact graph and one transactional commit path.

This directory documents **Nexus from the connector developer's side**: how to
declare a connector, how the platform treats it, what guarantees it gets, and
how to prove those guarantees with tests. If you are operating Quillon rather
than extending it, start with [../nexus.md](../nexus.md), which describes the
platform surface (API, tools, workspace panel).

## What the SDK is for

A connector package declares — in TypeScript, with no runtime configuration —
six things:

| Declaration | Question it answers | Page |
| --- | --- | --- |
| **Manifest** | Who am I, what do I own, how trustworthy am I? | [Connector anatomy](02-connector-anatomy.md) |
| **Entities + mappings** | What do my records mean in the shared ontology? | [Ontology and mapping](03-ontology-and-mapping.md) |
| **Capabilities** | What consequences can I cause, and how are they verified? | [Capabilities](04-capabilities.md) |
| **Events + invariants** | What changes do I report, and what business rules gate writes? | [State fabric](05-events-and-invariants.md) |
| **Verification + compensation** | How do I prove a write landed, and how is it undone? | [Transactions](07-transactions.md) |
| **Policies** | What data classification, ACLs and grants apply? | [Authority](06-authority-and-grants.md) |

The platform then supplies the parts a connector must never implement itself:

- the **ontology** (versioned, four layers, review-gated breaking changes),
- the **semantic compiler** (schema → ontology mappings with confidence),
- **entity resolution** (identity keys, similarity, human-confirmed merges),
- the **bitemporal fact graph** (valid time + transaction time, per-fact ACLs),
- the **authority layer** (grants, attenuation, credential broker, ingestion tokens),
- the **transaction engine** (saga, verification, honest compensation),
- the **state fabric** (event ingestion, drift detection, reconciliation),
- the **process planner/runner** (cross-system sagas from declarative templates).

## Architecture

```mermaid
flowchart TB
  subgraph Connector["Your connector package (SDK surface)"]
    M[manifest]
    E[entities + mapFromSource]
    C[capabilities: execute / verify / compensate]
    EV[event definitions]
    INV[invariants]
  end

  SDK["defineConnector() — validated at import time"]
  M --> SDK
  E --> SDK
  C --> SDK
  EV --> SDK
  INV --> SDK

  SDK --> REG[(capability registry<br/>+ certification grades)]

  subgraph Platform["Nexus engine (you do not implement this)"]
    SEM[semantic compiler]
    ER[entity resolution]
    AUTH[authority + credential broker]
    TX[transaction engine]
    SF[state fabric]
    PROC[process planner / runner]
  end

  REG --> AUTH
  AUTH --> TX
  TX --> G[(bitemporal fact graph)]
  ER --> G
  SEM --> ER
  SF --> G
  PROC --> TX
  TX --> EV2[(evidence package)]
```

The single rule that shapes every page: **a connector declares intent; the
engine decides whether it is allowed and whether it is true.** A connector
never has ambient authority, never writes the fact graph directly, and never
gets to claim success. Those are engine decisions, made per call.

## The five invariants

Every page is an elaboration of one of these. Read them once; they explain
most of the API shape.

```mermaid
flowchart LR
  I1["1. One meaning<br/>no vendor dialect in the graph"]
  I2["2. The owner wins<br/>authoritative beats replicated"]
  I3["3. Nobody is ambient<br/>grants, attenuation, brokers"]
  I4["4. No false success<br/>verify, else compensate, else needs_review"]
  I5["5. Nothing disappears<br/>conflicts and refusals are recorded"]
```

1. **One meaning.** Vendor fields reach the graph only through an ontology
   mapping. Unmapped fields stay in a vendor overlay, never leak into a shared
   field.
2. **The owner wins.** Per ontology type, each field names an authoritative
   system. A non-owner write is stored as `replicated`; a disagreement opens a
   `conflicting` fact and a reconciliation row. Nothing is silently overwritten.
3. **Nobody is ambient.** An agent must hold a grant issued by a human, the
   engine attenuates it again at execution time, and the connector receives
   that attenuated grant plus a short-lived call token — never a stored secret.
4. **No false success.** A transaction commits only when verification passes.
   Failed verification compensates; ambiguous outcomes become `needs_review`.
   A failed reversal is `compensation_failed`, never "compensated".
5. **Nothing disappears.** Refused graph writes, conflicting values, failed
   grants and blocked invariants all leave a record (audit log, conflict row or
   evidence entry) with both sides of the disagreement.

## Reading paths

**I want to ship a connector this afternoon**
[Quickstart](01-quickstart.md) → [Connector anatomy](02-connector-anatomy.md) →
[Capabilities](04-capabilities.md) → [Testing](11-testing.md)

**I am mapping a messy ERP schema**
[Ontology and mapping](03-ontology-and-mapping.md) → [Identity and graph](08-identity-and-graph.md)
→ [State fabric](05-events-and-invariants.md)

**I am writing the safety argument for a write path**
[Authority](06-authority-and-grants.md) → [Transactions](07-transactions.md)
→ [Processes](09-processes.md)

**Something failed and I have an error string**
[Troubleshooting](12-troubleshooting.md) → [Reference](13-reference.md)

## Page index

1. [Quickstart](01-quickstart.md) — a working connector in five minutes, with real output.
2. [Connector anatomy](02-connector-anatomy.md) — `defineConnector`, every manifest field, validation rules.
3. [Ontology and mapping](03-ontology-and-mapping.md) — the four layers, field ownership, the semantic compiler, review.
4. [Capabilities](04-capabilities.md) — the contract, execution context, verification levels, negotiation.
5. [Events and invariants](05-events-and-invariants.md) — event definitions, ingestion, drift, invariants.
6. [Authority and grants](06-authority-and-grants.md) — grants, attenuation, credential broker, ingestion tokens.
7. [Transactions](07-transactions.md) — the saga state machine, outcomes, evidence.
8. [Identity and graph](08-identity-and-graph.md) — entity resolution, merges, bitemporal facts, ACLs.
9. [Processes](09-processes.md) — templates, the planner, the runner, and what is not automatic.
10. [API and tools](10-api-and-tools.md) — the HTTP ops and the `nx_*` agent tools.
11. [Testing](11-testing.md) — the reference fleet, fault injection, certification, `check:nexus`.
12. [Troubleshooting](12-troubleshooting.md) — real error strings and what they mean.
13. [Reference](13-reference.md) — every exported symbol and type, one line each.

## Conventions used here

- Code blocks are TypeScript run through the repository loader. Paths are
  relative to the repository root (`/vercel/sandbox/repo` in this workspace).
- "Engine" means `src/lib/nexus/transaction-engine.ts` unless named otherwise.
- Every claim about behaviour maps to a file; cited as `src/lib/nexus/<file>.ts`.
- Where a guarantee is declared but not yet enforced by code, the page says so
  under **Not automatic yet** instead of describing the intent as behaviour.

## Canonical sources

| Concern | File |
| --- | --- |
| Public SDK surface | `src/lib/nexus/sdk.ts`, `src/lib/nexus/index.ts` |
| Types | `src/lib/nexus/types.ts` |
| Ontology | `src/lib/nexus/ontology.ts` |
| Registry + negotiation | `src/lib/nexus/registry.ts` |
| Semantic compiler | `src/lib/nexus/semantic-compiler.ts` |
| Authority + broker | `src/lib/nexus/authority.ts` |
| Graph authority / ACL / ingest tokens | `src/lib/nexus/graph-authority.ts` |
| Entity resolution + facts | `src/lib/nexus/entity-resolution.ts` |
| Transaction engine | `src/lib/nexus/transaction-engine.ts` |
| State fabric | `src/lib/nexus/state-fabric.ts` |
| Processes | `src/lib/nexus/process.ts`, `src/lib/nexus/process-runner.ts` |
| Agent tools | `src/lib/nexus/tools.ts` |
| HTTP API | `src/app/api/nexus/route.ts` |
| Reference fleet | `src/lib/nexus/adapters.ts` |
| Regression suite | `scripts/check-nexus.mjs` |
