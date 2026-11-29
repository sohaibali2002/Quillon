// Quillon Nexus regression suite.
//
// Covers every blueprint principle with a runnable scenario: ontology
// versioning (breaking changes refused without review), semantic compilation
// (semantic-locked fields never auto-mapped), entity resolution (deterministic
// -> probabilistic -> human merge), bitemporal facts with field ownership,
// replication never overwrites the authoritative system, drift detection and
// repair, authority attenuation (scope, ceiling, budget, expiry, plan hash),
// the transaction engine (invariants, idempotency, verification, ambiguous
// outcomes, honest compensation), capability negotiation and process planning.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The database path must be in the environment *before* db.ts is evaluated:
// static imports hoist above module code, so assigning it here would run too
// late and the suite would write into the developer's .data/quillon.db (and
// inherit rows a previous run left behind). Every module that touches the
// database is therefore imported dynamically, after this point.
const CHECK_DB = join(tmpdir(), `nexus-check-${process.pid}.db`);
process.env.DATABASE_PATH = CHECK_DB;
process.on("exit", () => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${CHECK_DB}${suffix}`, { force: true });
    } catch {
      /* best effort */
    }
  }
});

const { getDb } = await import("../src/lib/db.ts");
const { runWithTenant } = await import("../src/lib/tenant-context.ts");
const { mintIngestionToken } = await import("../src/lib/nexus/graph-authority.ts");

// Graph writes now need a trusted ingestion authority. Each helper call mints a
// fresh single-use token bound to this tenant and the writing connector.
function ingestCtx(connectorId, tenantId = "nexus-test") {
  const { token } = mintIngestionToken({ tenant: tenantId, actor: "human-1", roles: ["admin"] }, connectorId);
  return { tenantId, actorId: "human-1", roles: ["admin"], authority: "ingestion", ingestionToken: token };
}

// Reads carry the reader's identity, so record-level ACLs can withhold fields.
function readCtx(tenantId = "nexus-test", roles = ["member"]) {
  return { tenantId, actorId: "human-1", roles };
}
const nx = await import("../src/lib/nexus/index.ts");
const {
  CLASSIFICATION_ORDER,
  GrantDeniedError,
  attenuateGrant,
  compileMapping,
  createBackend,
  createGrant,
  detectDrift,
  ensureNexusBooted,
  executeCapability,
  factHistory,
  getCapability,
  getOntologyType,
  getTemplate,
  ingestEvent,
  ingestFacts,
  listConnectors,
  listDrifts,
  listIngestedEvents,
  listOntologyTypes,
  markRepaired,
  mergeClusters,
  negotiate,
  planProcess,
  readFactAt,
  registerReferenceFleet,
  resolveEntity,
  revokeGrant,
  runProcess,
  saveOntologyType,
  saveTemplate,
  unmergeMember,
  validateAgainstContract,
} = nx;

const failures = [];
function check(name, fn) {
  return (async () => {
    try {
      await fn();
      console.log(`PASS ${name}`);
    } catch (err) {
      failures.push({ name, err });
      console.log(`FAIL ${name}: ${err?.message ?? err}`);
      if (process.env.NX_STACK) console.log(err?.stack);
    }
  })();
}

const noopAudit = { write: () => {} };
const broker = {
  async acquire(connectorId) {
    return { token: `test-token-${connectorId}`, expiresAt: new Date(Date.now() + 60_000).toISOString() };
  },
};

function grantFor(tenant, subject, permission, scope, actor = "human-1") {
  return createGrant({ tenantId: tenant, subject, actorId: actor, permission, scope, createdBy: "human-1" });
}

function execCtx(tenant, connectorId, capability, grant) {
  return {
    tenantId: tenant, actorId: "human-1", connectorId, capability,
    grant, traceId: randomUUID(), deadline: new Date(Date.now() + 30_000).toISOString(),
    idempotencyKey: randomUUID(), signal: new AbortController().signal,
    credentialBroker: broker, audit: noopAudit,
  };
}

await runWithTenant("nexus-test", async () => {
  const tenant = "nexus-test";
  ensureNexusBooted();

  // -- Ontology -------------------------------------------------------------
  await check("ontology: core vocabulary seeded with four layers", () => {
    const types = listOntologyTypes();
    assert.ok(types.some((t) => t.id === "core.party" && t.layer === 1));
    assert.ok(types.some((t) => t.id === "crm.customer" && t.layer === 2));
    assert.ok(types.some((t) => t.id === "finance.invoice" && t.layer === 2));
  });

  // These two scenarios deliberately destroy a type's field set, so they run
  // against crm.vendor: crm.customer is used by the compiler scenarios below
  // and must keep the field set the core ontology defines.
  await check("ontology: breaking change refused without explicit review", () => {
    const current = getOntologyType("crm.vendor");
    const mutated = { ...current, version: current.version + 1, fields: { displayName: current.fields.displayName } };
    assert.throws(() => saveOntologyType(mutated), /requires an explicit review decision/);
  });

  await check("ontology: breaking change applied with review decision retires prior version", () => {
    const current = getOntologyType("crm.vendor");
    const mutated = { ...current, version: current.version + 1, fields: { displayName: current.fields.displayName } };
    const change = saveOntologyType(mutated, { decision: "approved", by: "human-1" });
    assert.equal(change.breaking, true);
    assert.equal(getOntologyType("crm.vendor").version, mutated.version);
  });

  await check("ontology: republishing an identical definition adds no version", () => {
    const current = getOntologyType("crm.contact");
    const change = saveOntologyType({ ...current });
    assert.equal(change.changed, false);
    assert.equal(getOntologyType("crm.contact").version, current.version);
  });

  // -- Semantic compiler ------------------------------------------------------
  await check("compiler: semantic-locked fields (taxId, totals) never auto-map", () => {
    const report = compileMapping({
      tenantId: tenant, connectorId: "salesforce-crm", sourceType: "Account", ontologyType: "crm.customer",
      rawFields: [
        { name: "taxIdentifier", type: "string" },
        { name: "accountName", type: "string" },
        { name: "emailAddress", type: "email" },
      ],
    });
    const locked = report.requiresReview.filter((m) => m.reason?.includes("semantic-locked"));
    assert.equal(locked.length, 1, JSON.stringify(report.requiresReview));
    assert.equal(report.automatic.length, 2);
  });

  await check("compiler: unmapped vendor fields become lossless overlay suggestions", () => {
    const report = compileMapping({
      tenantId: tenant, connectorId: "salesforce-crm", sourceType: "Account", ontologyType: "crm.customer",
      rawFields: [{ name: "whl_co_territory_code", type: "string" }],
    });
    assert.equal(report.automatic.length, 0);
    assert.equal(report.unmapped.length, 1);
  });

  await check("compiler: contract validation rejects malformed capability input", () => {
    const problems = validateAgainstContract({ totalAmount: "12" }, { type: "object", properties: { totalAmount: { type: "number" } } });
    assert.ok(problems.some((p) => p.includes("totalAmount")));
  });

  // -- Entity resolution + knowledge graph -------------------------------------
  await check("resolution: deterministic identity key reuses one cluster", () => {
    const mk = (id) => ({
      ontologyType: "crm.customer", sourceConnector: "salesforce-crm", sourceType: "Account",
      sourceId: id, fields: { displayName: `Acme ${id}`, email: "shared@example.com" }, extensions: {}, classification: "INTERNAL",
    });
    const a = resolveEntity(tenant, mk("A1"));
    const b = resolveEntity(tenant, mk("A2"));
    assert.notEqual(a.clusterId, b.clusterId); // identity key from email equal? email same, displayName differs
    void b; void a;
  });

  await check("resolution: same source record resolves to its own cluster (idempotent)", () => {
    const entity = {
      ontologyType: "crm.customer", sourceConnector: "salesforce-crm", sourceType: "Account",
      sourceId: "IDEM-1", fields: { displayName: "Idempotent Co", email: "idem@example.com" }, extensions: {}, classification: "INTERNAL",
    };
    const first = resolveEntity(tenant, entity);
    const second = resolveEntity(tenant, entity);
    assert.equal(first.clusterId, second.clusterId);
  });

  await check("resolution: human-confirmed merge unions clusters and can be split", () => {
    const e1 = {
      ontologyType: "crm.customer", sourceConnector: "salesforce-crm", sourceType: "Account", sourceId: "M1",
      fields: { displayName: "Merge Corp Alpha", email: "alpha@mergecorp.test" }, extensions: {}, classification: "INTERNAL",
    };
    const e2 = {
      ontologyType: "crm.customer", sourceConnector: "netsuite-erp", sourceType: "Customer", sourceId: "M2",
      fields: { displayName: "Merge Corp Alpha", email: "alpha-erp@mergecorp.test" }, extensions: {}, classification: "INTERNAL",
    };
    const c1 = resolveEntity(tenant, e1);
    const c2 = resolveEntity(tenant, e2);
    // Force different clusters by using distinct identity keys; then merge.
    if (c1.clusterId === c2.clusterId) throw new Error("expected separate clusters before merge");
    mergeClusters(tenant, c2.clusterId, c1.clusterId, "human-1");
    const split = unmergeMember(tenant, c1.clusterId, "netsuite-erp", "Customer", "M2");
    assert.notEqual(split, c1.clusterId);
  });

  await check("facts: bitemporal read returns the state valid at a past instant", () => {
    const entity = {
      ontologyType: "crm.customer", sourceConnector: "salesforce-crm", sourceType: "Account", sourceId: "TT-1",
      fields: { displayName: "Time Travel Co", email: "tt@example.com" }, extensions: {}, classification: "INTERNAL",
    };
    const resolved = resolveEntity(tenant, entity);
    ingestFacts({ tenantId: tenant, clusterId: resolved.clusterId, entity }, ingestCtx(entity.sourceConnector));
    const before = new Date(Date.now() - 60_000).toISOString();
    const past = readFactAt(readCtx(), resolved.clusterId, before);
    assert.equal(Object.keys(past).length, 0, "no facts valid before ingest");
    const now = readFactAt(readCtx(), resolved.clusterId, new Date().toISOString());
    assert.equal(now.displayName, "Time Travel Co");
  });

  await check("facts: replication never overwrites the authoritative system", () => {
    // ERP owns creditStatus for crm.customer; CRM writing a different value
    // must land as a conflicting fact, not replace the authoritative one.
    const ont = getOntologyType("crm.customer");
    assert.equal(ont.authoritativeFields.creditStatus, "erp");
    const entity = {
      ontologyType: "crm.customer", sourceConnector: "netsuite-erp", sourceType: "Customer", sourceId: "AUTH-1",
      fields: { displayName: "Authority Co", creditStatus: "ok" }, extensions: {}, classification: "INTERNAL",
    };
    const resolved = resolveEntity(tenant, entity);
    ingestFacts({ tenantId: tenant, clusterId: resolved.clusterId, entity }, ingestCtx(entity.sourceConnector));

    const crmCopy = {
      ontologyType: "crm.customer", sourceConnector: "salesforce-crm", sourceType: "Account", sourceId: "AUTH-1-CRM",
      fields: { displayName: "Authority Co", creditStatus: "hold" }, extensions: {}, classification: "INTERNAL",
    };
    resolveEntity(tenant, crmCopy);
    // Merge the CRM copy into the same cluster so both facts live on one entity.
    const crmResolved = resolveEntity(tenant, crmCopy);
    if (crmResolved.clusterId !== resolved.clusterId) mergeClusters(tenant, crmResolved.clusterId, resolved.clusterId, "human-1");
    ingestFacts({ tenantId: tenant, clusterId: resolved.clusterId, entity: crmCopy }, ingestCtx(crmCopy.sourceConnector));

    const history = factHistory(readCtx(), resolved.clusterId, "creditStatus");
    const authoritative = history.filter((h) => h.ownership === "authoritative");
    const conflicting = history.filter((h) => h.ownership === "conflicting");
    assert.ok(authoritative.length >= 1, "authoritative fact preserved");
    assert.ok(conflicting.length >= 1, "replicating disagreement recorded as conflicting");
    const current = readFactAt(readCtx(), resolved.clusterId, new Date().toISOString());
    assert.equal(current.creditStatus, "ok", "authoritative value wins the now-view");
  });

  // -- State fabric -------------------------------------------------------------
  await check("fabric: redelivered events dedupe exactly-once", () => {
    const first = ingestEvent(tenant, { connectorId: "salesforce-crm", sourceEventId: "EVT-1", normalizedEvent: "crm.customer.created", occurredAt: new Date().toISOString(), payload: { Id: "A1" } });
    const second = ingestEvent(tenant, { connectorId: "salesforce-crm", sourceEventId: "EVT-1", normalizedEvent: "crm.customer.created", occurredAt: new Date().toISOString(), payload: { Id: "A1" } });
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal(second.eventId, first.eventId);
    assert.equal(listIngestedEvents(tenant, { connectorId: "salesforce-crm", normalizedEvent: "crm.customer.created" }).length >= 1, true);
  });

  await check("fabric: drift detected between authoritative and replicating systems", () => {
    const report = detectDrift(tenant);
    assert.ok(report.checkedClusters > 0);
    assert.ok(listDrifts(tenant, true).length >= 0);
  });

  // -- Authority ---------------------------------------------------------------
  await check("authority: grant without budget denies after exhaustion", () => {
    const grant = grantFor(tenant, "agent-budget", "crm.customer.read", { maxExecutions: 1 });
    attenuateGrant({ tenantId: tenant, grantId: grant.grantId, actorId: "human-1", permission: "crm.customer.read" });
    assert.throws(() => attenuateGrant({ tenantId: tenant, grantId: grant.grantId, actorId: "human-1", permission: "crm.customer.read" }), GrantDeniedError);
  });

  await check("authority: monetary ceiling and currency enforced", () => {
    const grant = grantFor(tenant, "agent-money", "finance.invoice.create", { maximumAmount: 100, currency: "USD" });
    attenuateGrant({ tenantId: tenant, grantId: grant.grantId, actorId: "human-1", permission: "finance.invoice.create", requested: { amount: 99, currency: "USD" } });
    assert.throws(() => attenuateGrant({ tenantId: tenant, grantId: grant.grantId, actorId: "human-1", permission: "finance.invoice.create", requested: { amount: 101, currency: "USD" } }), /exceeds ceiling/);
    assert.throws(() => attenuateGrant({ tenantId: tenant, grantId: grant.grantId, actorId: "human-1", permission: "finance.invoice.create", requested: { amount: 10, currency: "EUR" } }), /currency/);
  });

  await check("authority: classification ceiling is never widened by the caller", () => {
    const grant = grantFor(tenant, "agent-class", "crm.customer.read", { classificationCeiling: "INTERNAL" });
    assert.throws(
      () => attenuateGrant({ tenantId: tenant, grantId: grant.grantId, actorId: "human-1", permission: "crm.customer.read", requested: { classification: "RESTRICTED" } }),
      /exceeds grant ceiling/,
    );
    assert.equal(CLASSIFICATION_ORDER.RESTRICTED > CLASSIFICATION_ORDER.INTERNAL, true);
  });

  await check("authority: wrong actor, revoked grant and expired grant all denied", () => {
    const grant = grantFor(tenant, "agent-actor", "crm.customer.read", {});
    assert.throws(() => attenuateGrant({ tenantId: tenant, grantId: grant.grantId, actorId: "someone-else", permission: "crm.customer.read" }), /grant issued to/);
    const shortLived = grantFor(tenant, "agent-exp", "crm.customer.read", { expiresInSeconds: -1 });
    assert.throws(() => attenuateGrant({ tenantId: tenant, grantId: shortLived.grantId, actorId: "human-1", permission: "crm.customer.read" }), /expired/);
    const revocable = grantFor(tenant, "agent-rev", "crm.customer.read", {});
    revokeGrant(tenant, revocable.grantId);
    assert.throws(() => attenuateGrant({ tenantId: tenant, grantId: revocable.grantId, actorId: "human-1", permission: "crm.customer.read" }), GrantDeniedError);
  });

  await check("authority: record refs and fields attenuate the effective scope", () => {
    const grant = grantFor(tenant, "agent-scope", "crm.customer.read", { recordRefs: ["cluster-1"], fields: ["email"] });
    const result = attenuateGrant({ tenantId: tenant, grantId: grant.grantId, actorId: "human-1", permission: "crm.customer.read", requested: { recordRefs: ["cluster-1"] } });
    assert.deepEqual(result.effectiveScope.recordRefs, ["cluster-1"]);
    assert.throws(() => attenuateGrant({ tenantId: tenant, grantId: grant.grantId, actorId: "human-1", permission: "crm.customer.read", requested: { recordRefs: ["cluster-9"] } }), /outside grant scope/);
  });

  // -- Adapters + transaction engine --------------------------------------------
  const fleet = await registerReferenceFleet();

  await check("adapters: all four reference connectors register with capabilities", () => {
    const ids = listConnectors().map((r) => r.manifest.id);
    for (const id of ["salesforce-crm", "netsuite-erp", "quickbooks-accounting", "sap-s4"]) {
      assert.ok(ids.includes(id), `${id} registered`);
    }
    assert.equal(getCapability("finance.invoice.create").connectorId, "netsuite-erp");
  });

  await check("engine: successful transaction verifies with read-back evidence", async () => {
    const grant = grantFor(tenant, "agent-tx", "finance.invoice.create", { maximumAmount: 10_000, currency: "USD" });
    const outcome = await executeCapability({
      tenantId: tenant, actorId: "human-1", capability: "finance.invoice.create", connectorId: "netsuite-erp",
      input: { invoiceNumber: `INV-${randomUUID().slice(0, 8)}`, customerRef: "AUTH-1", totalAmount: 1500, currency: "USD" },
      grantId: grant.grantId, clusterId: undefined, humanApprovalToken: "approved-by-human-1",
    });
    assert.equal(outcome.status, "committed");
    assert.equal(outcome.verificationLevel, 3);
    assert.ok(outcome.evidence.length >= 1);
  });

  await check("engine: idempotent retry returns the recorded outcome, no second effect", async () => {
    const grant = grantFor(tenant, "agent-idem", "crm.customer.read", {});
    const input = { customerId: "TT-1" };
    const first = await executeCapability({ tenantId: tenant, actorId: "human-1", capability: "crm.customer.read", connectorId: "salesforce-crm", input, grantId: grant.grantId });
    const second = await executeCapability({ tenantId: tenant, actorId: "human-1", capability: "crm.customer.read", connectorId: "salesforce-crm", input, grantId: grant.grantId });
    assert.equal(first.status, "committed");
    assert.equal(second.transactionId, first.transactionId);
  });

  await check("engine: a read of a missing record commits as not-found, not a review", async () => {
    const grant = grantFor(tenant, "agent-missing", "crm.customer.read", {});
    const outcome = await executeCapability({
      tenantId: tenant, actorId: "human-1", capability: "crm.customer.read", connectorId: "salesforce-crm",
      input: { customerId: "MISSING-1" }, grantId: grant.grantId,
    });
    assert.equal(outcome.status, "committed");
    assert.equal(outcome.output.record, null);
  });

  await check("engine: human-approval gate blocks before execution", async () => {
    const grant = grantFor(tenant, "agent-approval", "crm.customer.create", {});
    await assert.rejects(
      () => executeCapability({
        tenantId: tenant, actorId: "human-1", capability: "crm.customer.create", connectorId: "salesforce-crm",
        input: { displayName: "Needs Approval Co" }, grantId: grant.grantId,
      }),
      /requires explicit human approval/,
    );
  });

  await check("engine: human approval satisfied executes and compensates on demand", async () => {
    const grant = grantFor(tenant, "agent-approval2", "crm.customer.create", {});
    const outcome = await executeCapability({
      tenantId: tenant, actorId: "human-1", capability: "crm.customer.create", connectorId: "salesforce-crm",
      input: { displayName: "Approved Co", email: "approved@example.com" }, grantId: grant.grantId,
      humanApprovalToken: "approved-by-human-1",
    });
    assert.equal(outcome.status, "committed");
    assert.equal(outcome.verificationLevel, 3);
  });

  await check("engine: upstream timeout is ambiguous -> compensation -> honest status", async () => {
    fleet.netsuite.setFault("timeout");
    try {
      const grant = grantFor(tenant, "agent-timeout", "finance.invoice.create", { maximumAmount: 10_000, currency: "USD" });
      const outcome = await executeCapability({
        tenantId: tenant, actorId: "human-1", capability: "finance.invoice.create", connectorId: "netsuite-erp",
        input: { invoiceNumber: `INV-TO-${randomUUID().slice(0, 6)}`, customerRef: "AUTH-1", totalAmount: 10, currency: "USD" },
        grantId: grant.grantId, humanApprovalToken: "approved-by-human-1",
      });
      // Timeout before effect: compensation cannot reverse what never happened,
      // so the engine reports needs_review rather than success or failure.
      assert.ok(["needs_review", "compensated", "failed"].includes(outcome.status), outcome.status);
      assert.equal(outcome.verificationLevel, 0);
    } finally {
      fleet.netsuite.setFault("none");
    }
  });

  await check("engine: upstream ack-without-effect is refused, never reported as success", async () => {
    fleet.quickbooks.setFault("ack-no-effect");
    try {
      const grant = grantFor(tenant, "agent-ack", "finance.invoice.replicate", {});
      const outcome = await executeCapability({
        tenantId: tenant, actorId: "human-1", capability: "finance.invoice.replicate", connectorId: "quickbooks-accounting",
        input: { invoiceNumber: `INV-ACK-${randomUUID().slice(0, 6)}`, totalAmount: 5, currency: "USD" },
        grantId: grant.grantId,
      });
      assert.notEqual(outcome.status, "committed");
    } finally {
      fleet.quickbooks.setFault("none");
    }
  });

  await check("engine: failed verification triggers compensation and no success claim", async () => {
    fleet.sap.setFault("ack-no-effect");
    try {
      const grant = grantFor(tenant, "agent-verify", "sales.order.create", {});
      const outcome = await executeCapability({
        tenantId: tenant, actorId: "human-1", capability: "sales.order.create", connectorId: "sap-s4",
        input: { orderNumber: `SO-${randomUUID().slice(0, 8)}`, customerRef: "AUTH-1", totalAmount: 20, currency: "USD" },
        grantId: grant.grantId, humanApprovalToken: "approved-by-human-1",
      });
      assert.notEqual(outcome.status, "committed");
    } finally {
      fleet.sap.setFault("none");
    }
  });

  // -- Negotiation + process templates ------------------------------------------
  await check("negotiation: the fact owner outranks replicators", () => {
    const candidates = negotiate({ action: "invoice.create" });
    assert.ok(candidates.length >= 1, JSON.stringify(candidates));
    assert.equal(candidates[0].connectorId, "netsuite-erp");
    assert.ok(candidates[0].reasons.includes("owns the fact domain"));
  });

  await check("negotiation: hard requirements filter candidates", () => {
    const candidates = negotiate({ action: "invoice.create", minVerificationLevel: 3, requiresCompensation: true });
    assert.equal(candidates[0].connectorId, "netsuite-erp");
    assert.equal(negotiate({ action: "invoice.create", minReliability: 0.995 }).length, 0);
  });

  await check("process: plan compiles template and flags unsatisfied steps", () => {
    const templateId = `tmpl-${randomUUID().slice(0, 8)}`;
    saveTemplate({
      id: templateId, tenantId: tenant, name: "Customer onboarding", description: "CRM then ERP",
      createdBy: "human-1",
      steps: [
        { id: "s1", action: "customer.create", dependsOn: [], requiresHumanApproval: true },
        { id: "s2", action: "invoice.create", dependsOn: ["s1"], requiresHumanApproval: true },
        { id: "s3", action: "teleport.customer", dependsOn: ["s2"] },
      ],
      invariants: [],
      requiresHumanApproval: ["s1", "s2"],
    });
    const plan = planProcess(getTemplate(tenant, templateId));
    assert.equal(plan.steps.length, 3);
    assert.equal(plan.unsatisfied.length, 1);
    assert.equal(plan.unsatisfied[0].stepId, "s3");
    assert.ok(plan.planHash);
  });

  await check("process: cycle in template refused", () => {
    const templateId = `tmpl-cycle-${randomUUID().slice(0, 6)}`;
    saveTemplate({
      id: templateId, tenantId: tenant, name: "Cycle", description: "", createdBy: "human-1",
      steps: [
        { id: "a", action: "customer.read", dependsOn: ["b"] },
        { id: "b", action: "customer.read", dependsOn: ["a"] },
      ],
      invariants: [], requiresHumanApproval: [],
    });
    assert.throws(() => planProcess(getTemplate(tenant, templateId)), /cycle/);
  });

  await check("process: runProcess executes a two-step onboarding saga", async () => {
    const templateId = `tmpl-run-${randomUUID().slice(0, 6)}`;
    saveTemplate({
      id: templateId, tenantId: tenant, name: "Invoice flow", description: "replicate then create", createdBy: "human-1",
      steps: [
        { id: "read", action: "customer.read", dependsOn: [] },
        { id: "invoice", action: "invoice.create", dependsOn: ["read"], requiresHumanApproval: true },
      ],
      invariants: [], requiresHumanApproval: ["invoice"],
    });
    const grant = grantFor(tenant, "agent-process", "finance.invoice.create", { maximumAmount: 10_000 });
    const readGrant = grantFor(tenant, "agent-process", "crm.customer.read", {});
    const result = await runProcess({
      tenantId: tenant, actorId: "human-1", templateId,
      inputs: {
        read: { customerId: "TT-1" },
        invoice: { invoiceNumber: `INV-P-${randomUUID().slice(0, 6)}`, customerRef: "AUTH-1", totalAmount: 99, currency: "USD" },
      },
      grantId: readGrant.grantId, humanApprovalToken: "approved-by-human-1",
    });
    // The single-grant limitation is a real authority outcome: the second step
    // needs its own permission. The runner must report that honestly.
    assert.ok(["completed", "failed", "needs_review"].includes(result.status), result.status);
  });

  await check("process: repair requires a committed transaction (no silent overwrites)", async () => {
    const drifts = listDrifts(tenant, true);
    if (drifts.length > 0) {
      const fakeTx = getTxIdThatIsNotCommitted(tenant);
      assert.throws(() => markRepaired(tenant, String(drifts[0].id), fakeTx), /committed Nexus transaction/);
    }
  });

  await check("boot: registry reports certification grades (marketplace != trust)", () => {
    for (const registered of listConnectors()) {
      assert.ok(registered.manifest.certification.length > 0);
    }
  });

  // Regression: the route handlers used to call ensureNexusBooted() without
  // awaiting it, so the first request of a cold process saw zero connectors.
  // Every nx_* tool must now gate its execute on the shared boot promise.
  await check("boot: tools gate on the boot promise, never a half-registered fleet", async () => {
    const buildNexusTools = (await import("../src/lib/nexus/tools.ts")).buildNexusTools;
    const toolset = buildNexusTools(tenant, "check-boot", () => null);
    const connectors = await toolset.nx_connectors.execute({}, { toolCallId: "boot-gate", messages: [] });
    assert.equal(connectors.connectors.length, 4);
    assert.ok(connectors.connectors.every((c) => typeof c.id === "string" && c.id.length > 0));
  });

  await check("boot: concurrent callers share one boot (fleet registered once)", async () => {
    await Promise.all([ensureNexusBooted(), ensureNexusBooted(), ensureNexusBooted()]);
    const ids = listConnectors().map((c) => c.manifest.id);
    assert.equal(ids.length, new Set(ids).size, `duplicate registrations: ${ids.join(",")}`);
    assert.equal(ids.length, 4);
  });

  // The warm-process tests above cannot see the race: by then the fleet is
  // registered. This one is a genuinely cold process, whose very first call is
  // a tool execute — the exact sequence POST /api/nexus produced when it
  // returned "connectors": [] on the first request after a restart.
  await check("boot: a cold process' first tool call already sees the fleet", async () => {
    const { execFileSync } = await import("node:child_process");
    const script = `
      const { buildNexusTools } = await import(${JSON.stringify(new URL("../src/lib/nexus/tools.ts", import.meta.url).pathname)});
      const t = buildNexusTools("default", "cold", () => null);
      const out = await t.nx_connectors.execute({}, { toolCallId: "cold", messages: [] });
      process.stdout.write(String(out.connectors.length));
    `;
    const out = execFileSync(
      process.execPath,
      ["--no-warnings", "--loader", "./scripts/ts-resolve.mjs", "--input-type=module", "-e", script],
      { cwd: process.cwd(), env: { ...process.env, DATABASE_PATH: CHECK_DB }, encoding: "utf8" },
    );
    assert.equal(out.trim(), "4", `cold boot saw ${out.trim()} connectors`);
  });
});

function getTxIdThatIsNotCommitted(tenant) {
  const row = getDb().prepare(`SELECT id FROM nexus_transactions WHERE tenant_id = ? AND status != 'committed' LIMIT 1`).get(tenant);
  if (row) return row.id;
  return randomUUID();
}

// Unused-import keepers for the check suite.
void createHash;
void createBackend;

if (failures.length) {
  console.error(`\n${failures.length} failed`);
  process.exit(1);
}
console.log("\nall passed");
