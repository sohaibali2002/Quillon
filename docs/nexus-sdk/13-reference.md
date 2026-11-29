# Reference

One line per exported symbol. Signatures are condensed; the canonical source is
`src/lib/nexus/`. "Throws" lists the errors reachable from normal use.

## SDK — `src/lib/nexus/sdk.ts`

| Symbol | Signature | Notes |
| --- | --- | --- |
| `defineConnector` | `(connector: { manifest }) => NexusConnector` | Validates and returns; throws `NexusSdkError`. |
| `validateCapability` | `(cap) => string[]` | Empty array = valid. Used by `defineConnector`. |
| `validateAgainstContract` | `(value, schema, path?) => string[]` | Structural JSON-Schema check; `path` defaults to `"input"`. |
| `idempotencyKey` | `(args) => string` | Deterministic over (tenant, connector, capability, input). |
| `NexusSdkError` | `class extends Error` | All declaration errors. |

## Types — `src/lib/nexus/types.ts`

| Symbol | Notes |
| --- | --- |
| `ConnectorManifest` | id, version, label, protocol, certification, generated, system, owns, entities, capabilities, events, invariants |
| `EntityDefinition` | id, ontologyType, sourceType, classification, mapFromSource, acl? |
| `NormalizedEntity` | ontologyType, sourceConnector, sourceType, sourceId, fields, extensions, classification, acl? |
| `CapabilityDefinition` | name, version, summary, input/output Schema, preconditions, invariants, effects, permission, classification, idempotent, verificationLevel, compensation, dataAuthority, reliability, requiresHumanApproval, execute, verify?, compensate? |
| `ExecutionContext` | tenantId, actorId, agentId?, connectorId, capability, grant, traceId, transactionId, deadline, idempotencyKey, signal, credentialBroker, audit |
| `VerificationLevel` | `0 \| 1 \| 2 \| 3 \| 4` |
| `VERIFICATION_LEVEL_NAMES` | `0 acknowledged`, `1 read-back`, `2 state-verified`, `3 cross-system-verified`, `4 independently-reconciled` |
| `VerificationResult` | `{ level, passed, details? }` |
| `CompensationResult` | `{ compensated, partial?, details? }` |
| `FactOwnership` | `authoritative \| replicated \| derived \| unverified_claim \| conflicting` |
| `CapabilityGrantScope` | classificationCeiling, maxExecutions, expiresInSeconds, maximumAmount, currency, recordRefs, fields, requiresHumanApproval |
| `CredentialBroker` | `acquire(connectorId, capability) => { token, expiresAt }` |
| `DataClassification` | `PUBLIC \| INTERNAL \| CONFIDENTIAL \| RESTRICTED` |
| `EventDefinition` | `{ sourceEvent, normalizedEvent, normalize }` |
| `NexusEvent` | `{ normalizedEvent, occurredAt, payload, entityType?, entityId? }` |
| `InvariantDefinition` | `{ name, description, severity, evaluate(ctx) }` |
| `TransactionStatus` | `checking \| executing \| verifying \| committed \| compensating \| compensated \| needs_review \| failed` (`compensation_failed` is a step status) |

## Ontology — `src/lib/nexus/ontology.ts`

| Symbol | Signature | Notes |
| --- | --- | --- |
| `CORE_ONTOLOGY` | `OntologyTypeDef[]` | Layer 1–2 seed types. |
| `ensureCoreOntology` | `()` | Idempotent seed; called by boot. |
| `getOntologyType` | `(id, asOf?)` | Point-in-time lookup by id. |
| `listOntologyTypes` | `()` | All current types. |
| `ontologyTypeIds` | `()` | Just the ids. |
| `saveOntologyType` | `(def, review?)` | Throws on an unreviewed breaking change. |
| `classifyChange` | `(existing, next) => OntologyChange` | `{ type, typeDef, breaking, reasons }`. |
| `lockedFieldsCovered` | `(existing, next)` | Which `semanticLock` fields a change removes. |
| `maxClassification` | `(a, b)` | Raises-only combination. |
| `CLASSIFICATION_ORDER` | `PUBLIC < INTERNAL < CONFIDENTIAL < RESTRICTED` | |

Field ownership is read where it is used — `entity-resolution.ts` resolves
`ontType?.authoritativeFields?.[field]` at write time; there is no separate
`ontologyFieldOwner` export.

## Registry — `src/lib/nexus/registry.ts`

| Symbol | Signature | Notes |
| --- | --- | --- |
| `registerConnector` | `(c) => RegisteredConnector` | Replaces an entry with the same id. |
| `unregisterConnector` | `(id) => boolean` | |
| `getConnector` / `listConnectors` | by id / all | |
| `listCapabilities` / `getCapability` | all / by business name | |
| `listEntities`, `listInvariants` | | |
| `negotiate` | `(req) => NegotiationCandidate[]` | Filters then scores; reasons per candidate. |
| `NegotiationRequirement` | action, minDataAuthority, minReliability, minVerificationLevel, requiresCompensation, classificationCeiling | |
| `NegotiationCandidate` | connectorId, capability, score, reasons | |

## Semantic compiler — `src/lib/nexus/semantic-compiler.ts`

| Symbol | Signature | Notes |
| --- | --- | --- |
| `compileMapping` | `(args) => CompileReport` | `{ automatic, requiresReview, unmapped }`. |
| `approveMapping` | `(tenantId, mappingId, reviewedBy)` | Throws if already decided. |
| `rejectMapping` | `(tenantId, mappingId, reviewedBy?)` | |
| `listMappings` | `(tenantId, { connectorId?, status? })` | |
| `similarity` | `(a, b) => number` | Dice over token sets; exposed for tests. |
| `CompileOptions` | `autoThreshold`, `reviewThreshold` | |

## Authority — `src/lib/nexus/authority.ts`

| Symbol | Signature | Notes |
| --- | --- | --- |
| `createGrant` | `(GrantInput) => GrantRef` | Requires `createdBy` (a human). |
| `revokeGrant` | `(tenantId, grantId)` | Throws if already revoked. |
| `getGrant` / `listGrants` | | |
| `attenuateGrant` | `(args) => { grant, scope }` | Throws `GrantDeniedError`. |
| `refundExecution` | `(grantId)` | Manual refund; the engine does not auto-refund. |
| `GrantDeniedError` | `class extends Error` | `name === "GrantDeniedError"`. |
| `configureCredentialBroker` | `(config: BrokerConfig)` | Binds `resolveSecret` + `signingSecret`. |
| `defaultCredentialBroker` | `(tenantId) => CredentialBroker` | Reference + minted token. |
| `mintCallToken` | `(args) => { token, expiresAt }` | HMAC-derived, `nx.` prefix, 120 s default. |
| `verifyCallToken` | `(token) => boolean` | Shape check only. |
| `BrokerConfig` | `{ resolveSecret, signingSecret, defaultTtlSeconds? }` | |

## Graph authority — `src/lib/nexus/graph-authority.ts`

| Symbol | Signature | Notes |
| --- | --- | --- |
| `GraphWriteContext` | `{ tenantId, actorId, roles, authority, ingestionToken?, confirmed?, reason? }` | |
| `authorizeGraphWrite` | `(ctx, tenantId)` | Throws `GraphWriteDeniedError` with `code`. |
| `mintIngestionToken` | `(adminCtx, connectorId) => { token, expires_at, jti }` | Admin only; single use. |
| `normalizeAcl` | `(input, connectorId) => FactAcl` | Fail-closed. |
| `parseAcl` | `(raw) => FactAcl` | Column → ACL, malformed = restricted. |
| `canReadFact` | `(acl, ctx) => boolean` | Tenant ACL, elevated, or reader match. |
| `recordGraphConflict` | `(record: ConflictRecord)` | Keeps both values. |
| `listGraphConflicts` | `(ctx, clusterId, limit?)` | Scoped read. |
| `TENANT_ACL` | `FactAcl` | The tenant-wide default. |
| `GraphWriteDeniedError` | `class extends Error` | has `code`. |
| `GraphReadContext` | `{ tenantId, actorId, roles, elevated? }` | |

## Entity resolution — `src/lib/nexus/entity-resolution.ts`

| Symbol | Signature | Notes |
| --- | --- | --- |
| `identityKey` | `(ontologyType, fields) => string \| null` | 32-hex digest; null if a field is empty. |
| `resolveEntity` | `(tenantId, entity) => ResolvedEntity` | identity → member → ≥0.93 name → new. |
| `mergeClusters` | `(tenantId, from, into, mergedBy)` | Human-confirmed. |
| `unmergeMember` | `(tenantId, clusterId, connectorId, sourceType, sourceId) => string` | Returns the new cluster. |
| `ingestFacts` | `(input, ctx: GraphWriteContext)` | Ownership + ACL + conflicts. |
| `readFactAt` | `(ctx: GraphReadContext, clusterId, asOf)` | Values only. |
| `readFactAtScoped` | `(ctx, clusterId, asOf) => ScopedRead` | `{ values, withheld }`. |
| `factHistory` | `(ctx, clusterId, field?) => FactHistory[]` | |
| `MERGE_THRESHOLD` | `0.93` | |

## State fabric — `src/lib/nexus/state-fabric.ts`

| Symbol | Signature | Notes |
| --- | --- | --- |
| `ingestEvent` | `(tenantId, IngestedEvent) => IngestResult` | Dedupe on (tenant, connector, sourceEventId). |
| `normalizeWith` | `(defs, sourceEvent, payload) => NexusEvent` | Applies the connector's normalize. |
| `listEvents` | `(tenantId, { connectorId?, normalizedEvent?, limit? })` | Exported from the barrel as `listIngestedEvents`. |
| `detectDrift` | `(tenantId) => ReconciliationReport` | Writes one open row per (cluster, field). |
| `listDrifts` | `(tenantId, openOnly?)` | |
| `markRepaired` | `(tenantId, id, transactionId)` | Requires a committed transaction. |
| `IngestResult` | `{ eventId, duplicate, clusterId }` | |

## Transaction engine — `src/lib/nexus/transaction-engine.ts`

| Symbol | Signature | Notes |
| --- | --- | --- |
| `executeCapability` | `(ExecuteInput) => Promise<TransactionOutcome>` | The only execution path. |
| `getTransaction` | `(tenantId, id)` | Transaction + steps + evidence. |
| `listTransactions` | `(tenantId, { status?, limit? })` | |
| `configureEngine` / `configureNexusEngine` | `(EngineDeps)` | Override resolver / broker / audit for tests. |
| `TransactionRejected` | `class extends Error` | Route maps to 422. |
| `ExecuteInput` | tenantId, actorId, agentId?, capability, connectorId?, input, grantId, scope requests, humanApprovalToken?, idempotencyKey?, traceId?, deadline?, timeoutMs? | |
| `TransactionOutcome` | `{ transactionId, status, verificationLevel, verificationName, output?, evidence, error? }` | |

## Processes — `process.ts`, `process-runner.ts`

| Symbol | Signature | Notes |
| --- | --- | --- |
| `ProcessTemplate` | id, tenantId, name, description, steps, invariants, requiresHumanApproval, createdBy | |
| `saveTemplate` / `getTemplate` / `listTemplates` | tenant-scoped | |
| `planProcess` | `(template, options?) => ProcessPlan` | Throws only on structure. |
| `ProcessPlan` | planId, templateId, steps, planHash, unsatisfied, invariants, humanApprovalSteps | |
| `runProcess` | `(RunProcessInput) => Promise<RunProcessResult>` | Skipped / aborted semantics on the processes page. |
| `RunProcessInput` | tenantId, actorId, agentId?, templateId, inputs, grantId, clusterId?, humanApprovalToken?, scopeRequests? | |
| `RunProcessResult` | `{ processId, status, steps, evidence, error? }` | |

## Reference fleet — `src/lib/nexus/adapters.ts`

| Symbol | Notes |
| --- | --- |
| `createBackend` | In-memory simulated vendor with `fault` |
| `salesforceConnector(backend?)` | + `setFault(mode)` |
| `netsuiteConnector(backend?)` | + `setFault(mode)` |
| `quickbooksConnector(backend?)` | + `setFault(mode)` |
| `sapConnector(backend?)` | + `setFault(mode)` |
| `registerReferenceFleet` | Registers all four |
| `FaultMode` | `none \| timeout \| error \| ack-no-effect` |

## Tools and boot — `tools.ts`, `classes.ts`, `index.ts`

| Symbol | Notes |
| --- | --- |
| `buildNexusTools(opts)` | The nine `nx_*` tools |
| `NX_TOOL_CLASSES` | `read` for eight, `write` for `nx_execute` |
| `ensureNexusBooted` | Idempotent ontology seed + fleet registration; failed boot clears the promise |
| `listIngestedEvents` | Renamed `listEvents` from the state fabric |

## Errors at a glance

| Error | Layer | Status |
| --- | --- | --- |
| `NexusSdkError` | declaration | import/boot failure |
| `GrantDeniedError` | authority | 403 |
| `GraphWriteDeniedError` | graph | 403 (with `code`) |
| `TransactionRejected` | engine/plan | 422 |
| `Error("cluster not found")`, etc. | graph | 400/404 via `problem()` |
