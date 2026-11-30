// Reference connector adapters for the SDK: Salesforce (CRM), NetSuite (ERP),
// QuickBooks (SMB accounting) and SAP S/4HANA (enterprise ERP). These are the
// SDK's worked examples: each one declares entities, capabilities, events and
// invariants against a vendor-shaped *simulated* backend so the whole engine
// is testable without live vendor credentials. A live deployment swaps the
// `call` function for real HTTP; every declaration stays identical.
import { defineConnector } from "./sdk";
import type {
  CapabilityDefinition,
  EntityDefinition,
  EventDefinition,
  InvariantDefinition,
  InvariantResult,
  NexusConnector,
  NormalizedEntity,
  VerificationResult,
} from "./types";

// ---------------------------------------------------------------------------
// Simulated vendor backends with fault injection
// ---------------------------------------------------------------------------

export type FaultMode = "none" | "timeout" | "error" | "ack-no-effect";

export interface SimulatedBackend {
  store: Map<string, Record<string, unknown>>;
  /** Sequence: every POST creates an id the backend echoes back. */
  seq: number;
  fault: FaultMode;
  /** Deliver the ack but perform no effect — the dangerous ambiguity case. */
  ackWithoutEffect: boolean;
  calls: { op: string; at: number }[];
}

export function createBackend(seed: Record<string, Record<string, unknown>> = {}): SimulatedBackend {
  return {
    store: new Map(Object.entries(seed)),
    seq: Object.keys(seed).length,
    fault: "none",
    ackWithoutEffect: false,
    calls: [],
  };
}

export type VendorCallResult =
  | { ok: true; data: unknown }
  | { ok: false; kind: "timeout" | "error"; message: string };

/** Simulated vendor HTTP call with fault injection and record latency. */
export async function vendorCall(backend: SimulatedBackend, op: string, fn: () => unknown): Promise<VendorCallResult> {
  backend.calls.push({ op, at: Date.now() });
  if (backend.fault === "timeout") return { ok: false, kind: "timeout", message: `upstream timeout after 30000ms (${op})` };
  if (backend.fault === "error") return { ok: false, kind: "error", message: `upstream 500 (${op})` };
  if (backend.fault === "ack-no-effect") {
    backend.seq += 1;
    return { ok: true, data: { id: `gen-${backend.seq}`, ack: true, effect: false } };
  }
  return { ok: true, data: fn() };
}

function requireEffect(result: unknown, backend: SimulatedBackend): unknown {
  // An ack that says "no effect" is NOT success: treat as ambiguous upstream.
  if (backend.ackWithoutEffect) throw new Error("upstream acknowledged without effect (ambiguous outcome)");
  return result;
}

// ---------------------------------------------------------------------------
// Shared capability plumbing
// ---------------------------------------------------------------------------

interface CapArgs {
  name: string;
  summary: string;
  permission: string;
  classification: "PUBLIC" | "INTERNAL" | "CONFIDENTIAL" | "RESTRICTED";
  dataAuthority: number;
  reliability?: number;
  idempotent?: boolean;
  verificationLevel?: 0 | 1 | 2 | 3;
  compensation?: CapabilityDefinition["compensation"];
  inputSchema: CapabilityDefinition["inputSchema"];
  outputSchema: CapabilityDefinition["outputSchema"];
  preconditions?: string[];
  requiresHumanApproval?: boolean;
  completionPolicy?: CapabilityDefinition["completionPolicy"];
  run(input: Record<string, unknown>, backend: SimulatedBackend): Promise<unknown>;
  verify?(input: Record<string, unknown>, output: unknown, backend: SimulatedBackend): Promise<VerificationResult>;
  compensate?(input: Record<string, unknown>, output: unknown, backend: SimulatedBackend): Promise<{ compensated: boolean; partial: boolean; details: Record<string, unknown> }>;
}

function makeCapability(backend: SimulatedBackend, args: CapArgs): CapabilityDefinition {
  return {
    name: args.name,
    version: "1.0.0",
    summary: args.summary,
    inputSchema: args.inputSchema,
    outputSchema: args.outputSchema,
    preconditions: args.preconditions,
    permission: args.permission,
    classification: args.classification,
    idempotent: args.idempotent ?? true,
    verificationLevel: args.verificationLevel ?? 1,
    dataAuthority: args.dataAuthority,
    reliability: args.reliability ?? 0.97,
    requiresHumanApproval: args.requiresHumanApproval,
    compensation: args.compensation,
    completionPolicy: args.completionPolicy,
    async execute(input, ctx) {
      // Deadline awareness: a connector must respect the engine's deadline.
      if (Date.now() > new Date(ctx.deadline).getTime()) {
        throw new Error(`deadline exceeded before ${args.name} could run`);
      }
      // Boundary scope check: the connector refuses an effect outside the
      // attenuated grant before it touches the vendor system.
      const record = (input ?? {}) as Record<string, unknown>;
      ctx.guardScope({
        amount: typeof record.amount === "number" ? record.amount
          : typeof record.totalAmount === "number" ? record.totalAmount : undefined,
        currency: typeof record.currency === "string" ? record.currency : undefined,
      });
      const result = await args.run(record, backend);
      return requireEffect(result, backend);
    },
    async verify(input, output) {
      if (!args.verify) {
        // No verifier and no explicit acknowledgement-only declaration: the
        // engine treats this as unverified, so say so instead of claiming.
        return {
          level: 0,
          passed: false,
          details: { error: `${args.name} declares no verifier; acknowledgement alone is not verification` },
        };
      }
      return args.verify((input ?? {}) as Record<string, unknown>, output, backend);
    },
    async compensate(input, output) {
      if (!args.compensate) return { compensated: false, partial: true, details: { note: "no compensation declared" } };
      return args.compensate((input ?? {}) as Record<string, unknown>, output, backend);
    },
  };
}

const money = (n: number): string => n.toFixed(2);

function entityDef(args: {
  id: string;
  ontologyType: string;
  sourceType: string;
  classification: NormalizedEntity["classification"];
  map: (raw: Record<string, unknown>) => { fields: Record<string, unknown>; extensions: Record<string, unknown> };
}): EntityDefinition {
  return {
    id: args.id,
    ontologyType: args.ontologyType,
    sourceType: args.sourceType,
    classification: args.classification,
    async mapFromSource(value) {
      const raw = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
      const { fields, extensions } = args.map(raw);
      return {
        ontologyType: args.ontologyType,
        sourceConnector: "",
        sourceType: args.sourceType,
        sourceId: String(raw.Id ?? raw.id ?? raw.ID ?? ""),
        fields,
        extensions,
        classification: args.classification,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Salesforce connector (CRM: owns customer/contact facts)
// ---------------------------------------------------------------------------

export interface SalesforceNexus extends NexusConnector {
  backend: SimulatedBackend;
  setFault(fault: FaultMode): void;
}

export function salesforceConnector(backend = createBackend()): SalesforceNexus {
  const setFault = (fault: FaultMode) => { backend.fault = fault; };

  const customerEntity = entityDef({
    id: "sf-account",
    ontologyType: "crm.customer",
    sourceType: "Account",
    classification: "INTERNAL",
    map: (raw) => ({
      fields: {
        displayName: raw.Name,
        email: raw.PersonEmail ?? raw.Email__c,
        creditStatus: "unknown",
        billingAddress: raw.BillingAddress ?? null,
      },
      extensions: { sfOwnerId: raw.OwnerId, sfIndustry: raw.Industry, sfRegion: raw.Region__c },
    }),
  });

  const contactEntity = entityDef({
    id: "sf-contact",
    ontologyType: "crm.contact",
    sourceType: "Contact",
    classification: "CONFIDENTIAL",
    map: (raw) => ({
      fields: {
        displayName: raw.Name,
        email: raw.Email,
        phone: raw.Phone,
        customerRef: raw.AccountId,
      },
      extensions: { sfDepartment: raw.Department },
    }),
  });

  const capabilities: CapabilityDefinition[] = [
    makeCapability(backend, {
      name: "crm.customer.read",
      summary: "Read a customer record from Salesforce by id or email",
      permission: "crm.customer.read",
      classification: "INTERNAL",
      dataAuthority: 1,
      verificationLevel: 2,
      inputSchema: { type: "object", properties: { customerId: { type: "string" } }, required: [] },
      outputSchema: { type: "object", properties: { record: { type: "object" } }, required: [] },
      async run(input) {
        const result = await vendorCall(backend, "query:Account", () => {
          const id = String(input.customerId ?? "");
          const hit = backend.store.get(`Account:${id}`);
          return hit ?? null;
        });
        if (!result.ok) throw new Error(result.message);
        return { record: result.data };
      },
      async verify(input, output) {
        const record = backend.store.get(`Account:${String(input.customerId ?? "")}`) ?? null;
        const reported = (output as { record?: unknown } | undefined)?.record ?? null;
        // A read is verified by reading the source again and comparing: "not
        // found" is a valid committed outcome (the source really holds no such
        // record), while a mismatch means the connector reported something the
        // source does not hold.
        return {
          level: 2,
          passed: JSON.stringify(record) === JSON.stringify(reported),
          details: { found: Boolean(record), readBack: record },
        };
      },
    }),
    makeCapability(backend, {
      name: "crm.customer.create",
      summary: "Create a customer in Salesforce (CRM owns customer identity)",
      permission: "crm.customer.create",
      classification: "CONFIDENTIAL",
      dataAuthority: 1,
      idempotent: false,
      verificationLevel: 3,
      inputSchema: {
        type: "object",
        properties: { displayName: { type: "string" }, email: { type: "string" }, billingAddress: { type: "object" } },
        required: ["displayName"],
      },
      outputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      requiresHumanApproval: true,
      compensation: { name: "crm.customer.create.undo" },
      async run(input) {
        const result = await vendorCall(backend, "sobject:Account:create", () => {
          backend.seq += 1;
          const id = `ACC-${backend.seq}`;
          backend.store.set(`Account:${id}`, { Id: id, Name: input.displayName, PersonEmail: input.email, BillingAddress: input.billingAddress });
          return { id };
        });
        if (!result.ok) throw new Error(result.message);
        return result.data;
      },
      async verify(input, output) {
        const id = (output as { id?: string })?.id;
        const record = backend.store.get(`Account:${String(id ?? "")}`);
        const matches = Boolean(record) && (record as Record<string, unknown>).Name === input.displayName;
        return { level: 3, passed: matches, details: { id, readBack: record ?? null } };
      },
      async compensate(_input, output) {
        const id = (output as { id?: string })?.id;
        if (!id || !backend.store.has(`Account:${id}`)) {
          return { compensated: false, partial: true, details: { reason: "created record not found; manual reversal required" } };
        }
        backend.store.delete(`Account:${id}`);
        return { compensated: true, partial: false, details: { deleted: id } };
      },
    }),
    makeCapability(backend, {
      name: "crm.contact.create",
      summary: "Create a contact in Salesforce linked to a customer",
      permission: "crm.contact.create",
      classification: "CONFIDENTIAL",
      dataAuthority: 1,
      idempotent: false,
      verificationLevel: 3,
      inputSchema: {
        type: "object",
        properties: { displayName: { type: "string" }, email: { type: "string" }, phone: { type: "string" }, customerRef: { type: "string" } },
        required: ["displayName", "email"],
      },
      outputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      requiresHumanApproval: true,
      compensation: { name: "crm.contact.create.undo" },
      async run(input) {
        const result = await vendorCall(backend, "sobject:Contact:create", () => {
          backend.seq += 1;
          const id = `CON-${backend.seq}`;
          backend.store.set(`Contact:${id}`, { Id: id, Name: input.displayName, Email: input.email, Phone: input.phone, AccountId: input.customerRef });
          return { id };
        });
        if (!result.ok) throw new Error(result.message);
        return result.data;
      },
      async verify(_input, output) {
        const id = (output as { id?: string })?.id;
        return { level: 3, passed: Boolean(id && backend.store.has(`Contact:${id}`)), details: { id } };
      },
      async compensate(_input, output) {
        const id = (output as { id?: string })?.id;
        if (!id || !backend.store.has(`Contact:${id}`)) return { compensated: false, partial: true, details: { reason: "nothing to reverse" } };
        backend.store.delete(`Contact:${id}`);
        return { compensated: true, partial: false, details: { deleted: id } };
      },
    }),
  ];

  const events: EventDefinition[] = [
    {
      sourceEvent: "Account.Created",
      normalizedEvent: "crm.customer.created",
      async normalize(payload) {
        const p = (payload ?? {}) as Record<string, unknown>;
        return { normalizedEvent: "crm.customer.created", occurredAt: String(p.eventDate ?? new Date().toISOString()), payload: p, entityType: "crm.customer", entityId: String(p.Id ?? "") };
      },
    },
    {
      sourceEvent: "Contact.Updated",
      normalizedEvent: "crm.contact.updated",
      async normalize(payload) {
        const p = (payload ?? {}) as Record<string, unknown>;
        return { normalizedEvent: "crm.contact.updated", occurredAt: String(p.eventDate ?? new Date().toISOString()), payload: p, entityType: "crm.contact", entityId: String(p.Id ?? "") };
      },
    },
  ];

  const connector = defineConnector({
    manifest: {
      id: "salesforce-crm",
      version: "1.0.0",
      label: "Salesforce (reference adapter)",
      protocol: "rest",
      certification: "transaction-certified",
      // Which system class this connector acts as; ontology field ownership
      // (e.g. creditStatus → "erp") is expressed against this, so any ERP
      // connector owns ERP facts and no connector can claim another's.
      system: "crm",
      owns: ["crm.customer", "crm.contact"],
      entities: [customerEntity, contactEntity],
      capabilities,
      events,
      invariants: [
        crmContactHasCustomerInvariant(),
      ],
    },
  }) as SalesforceNexus;
  connector.backend = backend;
  connector.setFault = setFault;
  return connector;
}

export interface SalesforceNexusWithFault extends SalesforceNexus {}

function crmContactHasCustomerInvariant(): InvariantDefinition {
  return {
    name: "crm.contact-requires-known-customer",
    description: "A contact must reference a customer cluster that exists",
    severity: "critical",
    evaluate(ctx): InvariantResult {
      const customerRef = ctx.facts.find((f) => f.field === "customerRef");
      if (!customerRef) return { holds: true };
      const known = ctx.facts.some((f) => f.field === "displayName" && f.clusterId === customerRef.clusterId);
      return { holds: known, detail: known ? undefined : "customerRef points at an unresolved cluster" };
    },
  };
}

// ---------------------------------------------------------------------------
// NetSuite connector (ERP: owns invoice/status facts)
// ---------------------------------------------------------------------------

export interface NetSuiteNexus extends NexusConnector {
  backend: SimulatedBackend;
  setFault(fault: FaultMode): void;
}

export function netsuiteConnector(backend = createBackend()): NetSuiteNexus {
  const setFault = (fault: FaultMode) => { backend.fault = fault; };

  const invoiceEntity = entityDef({
    id: "ns-invoice",
    ontologyType: "finance.invoice",
    sourceType: "Invoice",
    classification: "CONFIDENTIAL",
    map: (raw) => ({
      fields: {
        invoiceNumber: raw.tranId ?? raw.tranIdText,
        customerRef: raw.entityId,
        totalAmount: money(Number(raw.total ?? 0)),
        currency: raw.currency ?? "USD",
        status: raw.status,
        issuedAt: raw.tranDate,
        dueAt: raw.dueDate,
      },
      extensions: { nsInternalId: raw.internalId, nsApprovalStatus: raw.approvalStatus },
    }),
  });

  const customerEntity = entityDef({
    id: "ns-customer",
    ontologyType: "crm.customer",
    sourceType: "Customer",
    classification: "INTERNAL",
    map: (raw) => ({
      fields: {
        displayName: raw.companyName ?? raw.entityId,
        email: raw.email,
        creditStatus: raw.creditHold ? "hold" : "ok",
      },
      extensions: { nsInternalId: raw.internalId, nsTerms: raw.terms },
    }),
  });

  const capabilities: CapabilityDefinition[] = [
    makeCapability(backend, {
      name: "finance.invoice.read",
      summary: "Read an invoice from NetSuite by number",
      permission: "finance.invoice.read",
      classification: "CONFIDENTIAL",
      dataAuthority: 1,
      verificationLevel: 2,
      inputSchema: { type: "object", properties: { invoiceNumber: { type: "string" } }, required: ["invoiceNumber"] },
      outputSchema: { type: "object", properties: { record: { type: "object" } }, required: [] },
      async run(input) {
        const result = await vendorCall(backend, "restlet:invoice:get", () => backend.store.get(`Invoice:${String(input.invoiceNumber)}`) ?? null);
        if (!result.ok) throw new Error(result.message);
        return { record: result.data };
      },
      async verify(input) {
        const record = backend.store.get(`Invoice:${String(input.invoiceNumber)}`);
        return { level: 2, passed: Boolean(record), details: { found: Boolean(record) } };
      },
    }),
    makeCapability(backend, {
      name: "finance.invoice.create",
      summary: "Create an invoice in NetSuite (ERP owns invoice facts)",
      permission: "finance.invoice.create",
      classification: "CONFIDENTIAL",
      dataAuthority: 1,
      idempotent: false,
      verificationLevel: 3,
      inputSchema: {
        type: "object",
        properties: { invoiceNumber: { type: "string" }, customerRef: { type: "string" }, totalAmount: { type: "number" }, currency: { type: "string" } },
        required: ["invoiceNumber", "customerRef", "totalAmount", "currency"],
      },
      outputSchema: { type: "object", properties: { internalId: { type: "string" } }, required: ["internalId"] },
      requiresHumanApproval: true,
      compensation: { name: "finance.invoice.create.void" },
      async run(input) {
        const result = await vendorCall(backend, "restlet:invoice:post", () => {
          const internalId = `NS-INV-${++backend.seq}`;
          backend.store.set(`Invoice:${String(input.invoiceNumber)}`, {
            tranId: input.invoiceNumber, entityId: input.customerRef, total: input.totalAmount,
            currency: input.currency, status: "open", internalId,
          });
          return { internalId };
        });
        if (!result.ok) throw new Error(result.message);
        return result.data;
      },
      async verify(input, output) {
        const record = backend.store.get(`Invoice:${String(input.invoiceNumber)}`);
        const amountOk = record && Number((record as Record<string, unknown>).total) === input.totalAmount;
        return { level: 3, passed: Boolean(amountOk), details: { internalId: (output as { internalId?: string })?.internalId, readBack: record ?? null } };
      },
      async compensate(_input, output) {
        const internalId = (output as { internalId?: string })?.internalId;
        if (!internalId) return { compensated: false, partial: true, details: { reason: "no internalId recorded" } };
        // In NetSuite an invoice cannot be deleted, only voided: model that.
        for (const [key, record] of backend.store) {
          if (key.startsWith("Invoice:") && (record as Record<string, unknown>).internalId === internalId) {
            backend.store.set(key, { ...record, status: "void" });
            return { compensated: true, partial: false, details: { voided: internalId } };
          }
        }
        return { compensated: false, partial: true, details: { reason: `invoice ${internalId} not found` } };
      },
    }),
    makeCapability(backend, {
      name: "finance.payment.create",
      summary: "Record a customer payment in NetSuite",
      permission: "finance.payment.create",
      classification: "CONFIDENTIAL",
      dataAuthority: 1,
      idempotent: false,
      verificationLevel: 2,
      inputSchema: {
        type: "object",
        properties: { reference: { type: "string" }, invoiceRef: { type: "string" }, amount: { type: "number" }, currency: { type: "string" } },
        required: ["reference", "amount", "currency"],
      },
      outputSchema: { type: "object", properties: { internalId: { type: "string" } }, required: ["internalId"] },
      requiresHumanApproval: true,
      compensation: { name: "finance.payment.create.reverse" },
      async run(input) {
        const result = await vendorCall(backend, "restlet:payment:post", () => {
          const internalId = `NS-PAY-${++backend.seq}`;
          backend.store.set(`Payment:${String(input.reference)}`, { reference: input.reference, invoice: input.invoiceRef, amount: input.amount, currency: input.currency, internalId });
          return { internalId };
        });
        if (!result.ok) throw new Error(result.message);
        return result.data;
      },
      async verify(input) {
        const record = backend.store.get(`Payment:${String(input.reference)}`);
        return { level: 2, passed: Boolean(record), details: { found: Boolean(record) } };
      },
      async compensate(_input, output) {
        const internalId = (output as { internalId?: string })?.internalId;
        if (!internalId) return { compensated: false, partial: true, details: { reason: "no internalId" } };
        for (const [key, record] of backend.store) {
          if (key.startsWith("Payment:") && (record as Record<string, unknown>).internalId === internalId) {
            backend.store.delete(key);
            return { compensated: true, partial: false, details: { reversed: internalId } };
          }
        }
        return { compensated: false, partial: true, details: { reason: `payment ${internalId} not found` } };
      },
    }),
  ];

  const events: EventDefinition[] = [
    {
      sourceEvent: "invoice.paid",
      normalizedEvent: "finance.payment.received",
      async normalize(payload) {
        const p = (payload ?? {}) as Record<string, unknown>;
        return { normalizedEvent: "finance.payment.received", occurredAt: String(p.tranDate ?? new Date().toISOString()), payload: p, entityType: "finance.payment", entityId: String(p.tranId ?? "") };
      },
    },
  ];

  const connector = defineConnector({
    manifest: {
      id: "netsuite-erp",
      version: "1.0.0",
      label: "NetSuite (reference adapter)",
      protocol: "rest",
      certification: "transaction-certified",
      system: "erp",
      owns: ["finance.invoice", "finance.payment"],
      entities: [invoiceEntity, customerEntity],
      capabilities,
      events,
      invariants: [
        invoiceTotalsInvariant(),
      ],
    },
  }) as NetSuiteNexus;
  connector.backend = backend;
  connector.setFault = setFault;
  return connector;
}

export interface NetSuiteNexusWithFault extends NetSuiteNexus {}

function invoiceTotalsInvariant(): InvariantDefinition {
  return {
    name: "finance.invoice-total-non-negative",
    description: "An invoice total must be a non-negative number",
    severity: "critical",
    evaluate(ctx): InvariantResult {
      const total = ctx.facts.find((f) => f.field === "totalAmount");
      if (total === undefined) return { holds: true };
      const value = typeof total.value === "number" ? total.value : Number(total.value);
      if (Number.isNaN(value)) return { holds: false, detail: "invoice total is not a number" };
      return { holds: value >= 0, detail: value < 0 ? "invoice total is negative" : undefined };
    },
  };
}

// ---------------------------------------------------------------------------
// QuickBooks connector (SMB accounting: replicated finance facts)
// ---------------------------------------------------------------------------

export function quickbooksConnector(backend = createBackend()): NexusConnector & { setFault(f: FaultMode): void } {
  const capabilities: CapabilityDefinition[] = [
    makeCapability(backend, {
      name: "finance.invoice.replicate",
      summary: "Replicate an invoice into QuickBooks from the authoritative ERP",
      permission: "finance.invoice.replicate",
      classification: "CONFIDENTIAL",
      // Replicating system: the fact is owned by the ERP, so a lower data
      // authority and replication-only semantics.
      dataAuthority: 0.4,
      verificationLevel: 1,
      inputSchema: {
        type: "object",
        properties: { invoiceNumber: { type: "string" }, customerRef: { type: "string" }, totalAmount: { type: "number" }, currency: { type: "string" } },
        required: ["invoiceNumber", "totalAmount", "currency"],
      },
      outputSchema: { type: "object", properties: { id: { type: "string" } }, required: [] },
      async run(input) {
        const result = await vendorCall(backend, "v3:invoice:create", () => {
          const id = `QB-INV-${++backend.seq}`;
          backend.store.set(`Invoice:${String(input.invoiceNumber)}`, { id, ...input });
          return { id };
        });
        if (!result.ok) throw new Error(result.message);
        return result.data;
      },
      async verify(input) {
        const record = backend.store.get(`Invoice:${String(input.invoiceNumber)}`);
        return { level: 1, passed: Boolean(record), details: { found: Boolean(record) } };
      },
    }),
  ];
  const connector = defineConnector({
    manifest: {
      id: "quickbooks-accounting",
      version: "1.0.0",
      label: "QuickBooks (reference adapter)",
      protocol: "rest",
      certification: "operational-certified",
      system: "accounting",
      entities: [],
      capabilities,
      events: [],
      invariants: [],
    },
  }) as NexusConnector & { setFault(f: FaultMode): void };
  connector.setFault = (f: FaultMode) => { backend.fault = f; };
  return connector;
}

// ---------------------------------------------------------------------------
// SAP S/4HANA connector (enterprise ERP: replicated customer + order facts)
// ---------------------------------------------------------------------------

export function sapConnector(backend = createBackend()): NexusConnector & { setFault(f: FaultMode): void } {
  const capabilities: CapabilityDefinition[] = [
    makeCapability(backend, {
      name: "sales.order.read",
      summary: "Read a sales order from SAP S/4HANA by number",
      permission: "sales.order.read",
      classification: "INTERNAL",
      dataAuthority: 1,
      verificationLevel: 2,
      inputSchema: { type: "object", properties: { orderNumber: { type: "string" } }, required: ["orderNumber"] },
      outputSchema: { type: "object", properties: { record: { type: "object" } }, required: [] },
      async run(input) {
        const result = await vendorCall(backend, "odata:SalesOrder", () => backend.store.get(`SalesOrder:${String(input.orderNumber)}`) ?? null);
        if (!result.ok) throw new Error(result.message);
        return { record: result.data };
      },
      async verify(input) {
        const record = backend.store.get(`SalesOrder:${String(input.orderNumber)}`);
        return { level: 2, passed: Boolean(record), details: { found: Boolean(record) } };
      },
    }),
    makeCapability(backend, {
      name: "sales.order.create",
      summary: "Create a sales order in SAP (ERP owns order facts)",
      permission: "sales.order.create",
      classification: "INTERNAL",
      dataAuthority: 1,
      idempotent: false,
      verificationLevel: 3,
      inputSchema: {
        type: "object",
        properties: { orderNumber: { type: "string" }, customerRef: { type: "string" }, totalAmount: { type: "number" }, currency: { type: "string" } },
        required: ["orderNumber", "customerRef", "totalAmount", "currency"],
      },
      outputSchema: { type: "object", properties: { orderNumber: { type: "string" } }, required: ["orderNumber"] },
      requiresHumanApproval: true,
      compensation: { name: "sales.order.create.cancel" },
      async run(input) {
        const result = await vendorCall(backend, "odata:SalesOrder:create", () => {
          backend.store.set(`SalesOrder:${String(input.orderNumber)}`, { ...input, status: "open" });
          return { orderNumber: input.orderNumber };
        });
        if (!result.ok) throw new Error(result.message);
        return result.data;
      },
      async verify(input) {
        const record = backend.store.get(`SalesOrder:${String(input.orderNumber)}`);
        return { level: 3, passed: Boolean(record), details: { readBack: record ?? null } };
      },
      async compensate(input) {
        const key = `SalesOrder:${String(input.orderNumber)}`;
        if (!backend.store.has(key)) return { compensated: false, partial: true, details: { reason: "order not found" } };
        backend.store.set(key, { ...backend.store.get(key), status: "cancelled" });
        return { compensated: true, partial: false, details: { cancelled: key } };
      },
    }),
  ];
  const connector = defineConnector({
    manifest: {
      id: "sap-s4",
      version: "1.0.0",
      label: "SAP S/4HANA (reference adapter)",
      protocol: "odata",
      certification: "operational-certified",
      system: "erp",
      entities: [],
      capabilities,
      events: [],
      invariants: [],
    },
  }) as NexusConnector & { setFault(f: FaultMode): void };
  connector.setFault = (f: FaultMode) => { backend.fault = f; };
  return connector;
}

// ---------------------------------------------------------------------------
// Registration helper: wire the full reference fleet into the registry.
// ---------------------------------------------------------------------------

export interface ReferenceFleet {
  salesforce: SalesforceNexus;
  netsuite: NetSuiteNexus;
  quickbooks: NexusConnector & { setFault(f: FaultMode): void };
  sap: NexusConnector & { setFault(f: FaultMode): void };
}

export async function registerReferenceFleet(): Promise<ReferenceFleet> {
  const { registerConnector } = await import("./registry");
  const salesforce = salesforceConnector();
  const netsuite = netsuiteConnector();
  const quickbooks = quickbooksConnector();
  const sap = sapConnector();
  registerConnector(salesforce);
  registerConnector(netsuite);
  registerConnector(quickbooks);
  registerConnector(sap);
  return { salesforce, netsuite, quickbooks, sap };
}
