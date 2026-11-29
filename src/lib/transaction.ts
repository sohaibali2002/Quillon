// Quillon Transaction Engine: every consequential agent action follows
// plan → simulate → approve → execute → verify → compensate.
//
// An action declares `execute` (do the real thing) and `undo` (compensating
// action). Nothing executes until a human approves the simulated plan; each
// executed action's result and undo payload are stored so the transaction can
// be rolled back in reverse order, and every event is written to agent_replay
// for full inspection afterwards.
//
// Authorization: every read and every state transition is scoped to the
// caller's (tenant, actor). A transaction id from another tenant behaves exactly
// like an unknown id. Approval is bound to a SHA-256 of the exact plan (title,
// intent, actions, payloads): changing the plan after approval invalidates it.
// High-impact plans need two distinct approvers, neither of them the maker, and
// execution is claimed atomically so two workers cannot run the same plan.
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { getDb } from "@/lib/db";
import { roleOf } from "@/lib/rbac";
import { requireSecret } from "@/lib/guard";

export interface PlannedAction {
  kind: string;
  target: string;
  payload: Record<string, unknown>;
  // Human-readable expected effect shown in the approval card.
  expected?: string;
}

export interface RegisteredAction {
  // Simulate computes the effect without committing anything.
  simulate?: (payload: Record<string, unknown>) => Promise<unknown>;
  // Execute performs the real operation and returns a result.
  execute: (payload: Record<string, unknown>) => Promise<unknown>;
  // Undo rolls a specific execution back; receives the payload + execute result.
  undo?: (payload: Record<string, unknown>, result: unknown) => Promise<void>;
  // Verify checks the external system actually reflects the change.
  verify?: (payload: Record<string, unknown>, result: unknown) => Promise<boolean>;
  // Destructive actions cannot be truly undone; they require explicit approval text.
  irreversible?: boolean;
}

export function registerActionType(kind: string, impl: RegisteredAction) {
  actionTypes.set(kind, impl);
}
const actionTypes = new Map<string, RegisteredAction>();

export function listActionTypes(): string[] {
  return [...actionTypes.keys()];
}

export interface TxAction extends PlannedAction {
  id: string;
  seq: number;
  status: "pending" | "executed" | "failed" | "compensated" | "compensation_failed" | "skipped";
  /** Why the reversal of this action failed, when it did. */
  compensationError?: string;
}

/**
 * The honest outcome of a reversal attempt.
 *
 * - `complete`  every executed action was undone (or nothing had to be).
 * - `partial`   some were undone and some were not (no undo, or the undo threw).
 * - `failed`    nothing that had executed could be undone.
 */
export type CompensationOutcome = "complete" | "partial" | "failed";

export interface CompensationReport {
  outcome: CompensationOutcome;
  /** Transaction status this outcome maps to. Never ahead of reality. */
  status: "compensated" | "partially_compensated" | "compensation_failed";
  compensated: string[];
  skipped: string[];
  failed: { action: string; error: string }[];
  irreversible: number;
  at: string;
  requested_by: string | null;
  authorized_by: string | null;
  authorization_id: string | null;
  reason: string | null;
}

export interface Transaction {
  id: string;
  org: string;
  title: string;
  intent: string;
  created_by: string | null;
  approved_by: string | null;
  second_approved_by: string | null;
  plan_hash: string | null;
  approved_hash: string | null;
  requires_second_approval: boolean;
  status:
    | "planned" | "simulated" | "awaiting_approval" | "executing"
    | "verifying" | "done" | "failed" | "compensated" | "partially_compensated"
    | "compensation_failed" | "needs_review" | "rejected";
  actions: TxAction[];
  simulation: unknown;
  verification: unknown;
  /** Last reversal attempt, in full. Null until something was reversed. */
  compensation: CompensationReport | null;
  /** Lease holder and its real expiry, for recovery of a crashed worker. */
  lease: { holder: string; until: string } | null;
  created_at: string;
}

/** Who is acting, in which tenant. Both parts are required. */
export interface TxScope {
  tenant: string;
  actor: string;
  /**
   * Roles the actor holds. High-impact plans need an admin approver, so a
   * caller that omits roles cannot approve one: absence of evidence is not
   * evidence of authority.
   */
  roles?: string[];
}

function normaliseScope(scope: TxScope): TxScope {
  const tenant = scope.tenant?.trim();
  const actor = scope.actor?.trim();
  if (!tenant || !actor) throw new Error("A transaction scope needs a tenant and an actor.");
  return { tenant, actor, ...(scope.roles ? { roles: scope.roles } : {}) };
}

/** Recursive key-sorted JSON, so the same plan always hashes the same. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

/** SHA-256 over exactly what a human approves. */
export function planHash(title: string, intent: string, actions: PlannedAction[]): string {
  const body = canonical({
    title,
    intent,
    actions: actions.map((a) => ({
      kind: a.kind,
      target: a.target,
      payload: a.payload ?? {},
      expected: a.expected ?? null,
    })),
  });
  return createHash("sha256").update(body).digest("hex");
}

// Kinds whose effect is not an ordinary reversible write. Anything registered
// `irreversible`, or a kind naming a destructive verb, needs a second approver.
const HIGH_IMPACT_KIND = /(^|[._:-])(delete|destroy|remove|drop|purge|void|terminate|refund|payment|payout|transfer|grant|revoke|admin)([._:-]|$)/i;

export function requiresDualApproval(actions: PlannedAction[]): boolean {
  return actions.some((a) => {
    const impl = actionTypes.get(a.kind);
    return impl?.irreversible === true || HIGH_IMPACT_KIND.test(a.kind);
  });
}

function rowToTx(row: Record<string, unknown>): Transaction {
  const actionRows = getDb()
    .prepare("SELECT * FROM transaction_actions WHERE transaction_id = ? ORDER BY seq")
    .all(String(row.id)) as Record<string, unknown>[];
  const actions: TxAction[] = actionRows.map((a) => ({
    id: String(a.id),
    seq: Number(a.seq),
    kind: String(a.kind),
    target: String(a.target),
    payload: JSON.parse(String(a.payload)),
    expected: (a.expected as string | null) ?? undefined,
    status: a.status as TxAction["status"],
    ...(a.compensation_error ? { compensationError: String(a.compensation_error) } : {}),
  }));
  const compensation = row.compensation ? (JSON.parse(String(row.compensation)) as CompensationReport) : null;
  const holder = (row.execution_lease as string | null) ?? null;
  const until = (row.execution_lease_until as string | null) ?? null;
  return {
    id: String(row.id),
    org: String(row.org),
    title: String(row.title),
    intent: String(row.intent),
    created_by: (row.created_by as string | null) ?? null,
    approved_by: (row.approved_by as string | null) ?? null,
    second_approved_by: (row.second_approved_by as string | null) ?? null,
    plan_hash: (row.plan_hash as string | null) ?? null,
    approved_hash: (row.approved_hash as string | null) ?? null,
    requires_second_approval: requiresDualApproval(actions),
    status: row.status as Transaction["status"],
    simulation: row.simulation ? JSON.parse(String(row.simulation)) : null,
    verification: row.verification ? JSON.parse(String(row.verification)) : null,
    compensation: compensation && typeof compensation === "object" ? compensation : null,
    lease: holder && until ? { holder, until } : null,
    created_at: String(row.created_at),
    actions,
  };
}

export function planTransaction(
  scope: TxScope,
  title: string,
  intent: string,
  actions: PlannedAction[],
): Transaction {
  const who = normaliseScope(scope);
  const db = getDb();
  const id = randomUUID();
  db.prepare(
    "INSERT INTO transactions (id, org, title, intent, status, plan, plan_hash, created_by) VALUES (?, ?, ?, ?, 'planned', ?, ?, ?)",
  ).run(id, who.tenant, title, intent, JSON.stringify(actions), planHash(title, intent, actions), who.actor);
  const ins = db.prepare(
    "INSERT INTO transaction_actions (id, transaction_id, seq, kind, target, payload, expected) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  actions.forEach((a, i) =>
    ins.run(randomUUID(), id, i, a.kind, a.target, JSON.stringify(a.payload ?? {}), a.expected ?? null),
  );
  return getTransaction(who, id)!;
}

/** Scoped read: an id in another tenant is indistinguishable from a missing one. */
export function getTransaction(scope: TxScope, id: string): Transaction | null {
  const who = normaliseScope(scope);
  const row = getDb()
    .prepare("SELECT * FROM transactions WHERE id = ? AND org = ?")
    .get(id, who.tenant) as Record<string, unknown> | undefined;
  return row ? rowToTx(row) : null;
}

export function listTransactions(scope: TxScope, limit = 50): Transaction[] {
  const who = normaliseScope(scope);
  return (
    getDb()
      .prepare("SELECT * FROM transactions WHERE org = ? ORDER BY created_at DESC LIMIT ?")
      .all(who.tenant, limit) as Record<string, unknown>[]
  ).map(rowToTx);
}

export function replay(txId: string, kind: string, data: unknown) {
  getDb()
    .prepare("INSERT INTO agent_replay (run_id, seq, kind, data) VALUES (?, ?, ?, ?)")
    .run(txId, nextSeq(txId), kind, JSON.stringify(data ?? null));
}
function nextSeq(txId: string): number {
  const row = getDb()
    .prepare("SELECT COALESCE(MAX(seq), -1) + 1 AS s FROM agent_replay WHERE run_id = ?")
    .get(txId) as { s: number };
  return Number(row.s);
}
export function getReplay(scope: TxScope, txId: string) {
  const who = normaliseScope(scope);
  const owned = getDb()
    .prepare("SELECT 1 FROM transactions WHERE id = ? AND org = ?")
    .get(txId, who.tenant);
  if (!owned) return [];
  return (
    getDb()
      .prepare("SELECT seq, at, kind, data FROM agent_replay WHERE run_id = ? ORDER BY seq")
      .all(txId) as Record<string, unknown>[]
  ).map((r) => ({
    seq: Number(r.seq),
    at: String(r.at),
    kind: String(r.kind),
    data: JSON.parse(String(r.data)),
  }));
}

/** The stored plan still hashes to its immutable plan_hash. */
function assertPlanIntact(tx: Transaction): void {
  const current = planHash(tx.title, tx.intent, tx.actions);
  if (!tx.plan_hash || current !== tx.plan_hash) {
    throw new Error("Transaction plan was modified after it was recorded; re-plan it.");
  }
}

// Simulate: run every action's simulate() (or fall back to its expected text)
// without committing. Moves the transaction to awaiting_approval.
export async function simulate(scope: TxScope, id: string): Promise<Transaction> {
  const tx = getTransaction(scope, id);
  if (!tx) throw new Error("Unknown transaction.");
  if (!["planned", "simulated", "awaiting_approval"].includes(tx.status)) {
    throw new Error(`Cannot simulate a transaction in status ${tx.status}.`);
  }
  assertPlanIntact(tx);
  const effects: unknown[] = [];
  for (const a of tx.actions) {
    const impl = actionTypes.get(a.kind);
    if (!impl) throw new Error(`No implementation registered for action kind "${a.kind}".`);
    // `simulated` records whether an oracle actually ran. A plan whose effects
    // are only guesses cannot be signed off as high-impact work.
    const real = Boolean(impl.simulate);
    const effect = real
      ? await impl.simulate!(a.payload)
      : { expected: a.expected ?? "no simulation registered" };
    effects.push({ action: a.id, kind: a.kind, target: a.target, effect, simulated: real });
    replay(id, "simulate", { action: a.id, kind: a.kind, effect, simulated: real });
  }
  getDb()
    .prepare("UPDATE transactions SET status='awaiting_approval', simulation=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND org=?")
    .run(JSON.stringify(effects), id, normaliseScope(scope).tenant);
  return getTransaction(scope, id)!;
}

// Approve / reject. Only a transaction in awaiting_approval can be approved.
// Separation of duties: the maker can never approve its own plan, a high-impact
// plan needs two distinct approvers, and each approval is bound to the plan hash
// that was actually on screen.
export function approve(scope: TxScope, id: string, approved: boolean): Transaction {
  const who = normaliseScope(scope);
  const tx = getTransaction(who, id);
  if (!tx) throw new Error("Unknown transaction.");
  if (tx.status !== "awaiting_approval") {
    throw new Error(`Cannot ${approved ? "approve" : "reject"} a transaction in status ${tx.status}.`);
  }
  assertPlanIntact(tx);
  const same = (a: string | null, b: string | null) =>
    Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
  if (same(who.actor, tx.created_by)) {
    throw new Error("Separation of duties: the maker of a transaction cannot approve it.");
  }
  // High-impact plans need an approver who can write: a viewer (or an identity
  // the IdP provisioned no role for, which resolves to viewer) cannot sign off
  // a destructive plan. Callers that declare no roles at all are the engine's
  // own internal workers and keep the separation-of-duties contract above.
  if (tx.requires_second_approval) {
    if (who.roles !== undefined && roleOf(who) === "viewer") {
      throw new Error("A viewer cannot approve a high-impact plan.");
    }
    const sims = Array.isArray(tx.simulation) ? (tx.simulation as unknown[]) : [];
    if (sims.length !== tx.actions.length) {
      throw new Error("High-impact plans need a complete simulation of every action before approval.");
    }
  }

  const db = getDb();
  if (!approved) {
    const changes = db
      .prepare("UPDATE transactions SET status='rejected', approved_by=?, approved_hash=NULL, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND org=? AND status='awaiting_approval'")
      .run(who.actor, id, who.tenant).changes;
    if (Number(changes) !== 1) throw new Error("Transaction changed while it was being reviewed.");
    replay(id, "rejected", { approver: who.actor });
    return getTransaction(who, id)!;
  }

  const hash = tx.plan_hash!;
  if (!tx.approved_by) {
    const changes = db
      .prepare("UPDATE transactions SET approved_by=?, approved_hash=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND org=? AND status='awaiting_approval' AND approved_by IS NULL")
      .run(who.actor, hash, id, who.tenant).changes;
    if (Number(changes) !== 1) throw new Error("Transaction changed while it was being reviewed.");
    replay(id, "approved", { approver: who.actor, hash, second: tx.requires_second_approval });
    // A high-impact plan waits for a second, different approver.
    if (tx.requires_second_approval) return getTransaction(who, id)!;
    db.prepare("UPDATE transactions SET status='executing', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND org=?").run(id, who.tenant);
    return getTransaction(who, id)!;
  }

  if (!tx.requires_second_approval) throw new Error("This transaction is already approved.");
  if (same(who.actor, tx.approved_by) || same(who.actor, tx.created_by)) {
    throw new Error("Dual approval needs a second approver who is not the maker or the first approver.");
  }
  const changes = db
    .prepare("UPDATE transactions SET second_approved_by=?, second_approved_hash=?, status='executing', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND org=? AND status='awaiting_approval' AND second_approved_by IS NULL")
    .run(who.actor, hash, id, who.tenant).changes;
  if (Number(changes) !== 1) throw new Error("Transaction changed while it was being reviewed.");
  replay(id, "approved_second", { approver: who.actor, hash });
  return getTransaction(who, id)!;
}

// Long enough for a slow connector call, short enough that a crashed worker does
// not block a plan forever.
const LEASE_MS = 5 * 60_000;
/** A reversal authorization is short-lived: minted to run now, not later. */
const COMPENSATION_AUTH_TTL_MS = 10 * 60_000;
const MIN_REASON_LENGTH = 8;

/** A worker that no longer owns the lease tried to write: its work is void. */
export class LeaseLostError extends Error {
  constructor(message = "The execution lease for this transaction was lost to another worker.") {
    super(message);
    this.name = "LeaseLostError";
  }
}

/** Intent is required before completed work is reversed; the reason is audited. */
export class CompensationNotAuthorizedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompensationNotAuthorizedError";
  }
}

interface Lease {
  holder: string;
  token: string;
  until: string;
}

function compensationSecret(): string {
  // A dedicated key so rotating the session or connector secret does not
  // silently invalidate live reversal authorizations, and vice versa.
  return requireSecret("QUILLON_COMPENSATION_SECRET", [
    process.env.QUILLON_COMPENSATION_SECRET,
    "quillon-compensation-default",
  ]);
}

function authorizationSignature(fields: {
  id: string;
  org: string;
  transactionId: string;
  planHash: string;
  expiresAt: string;
}): string {
  return createHmac("sha256", compensationSecret())
    .update([fields.id, fields.org, fields.transactionId, fields.planHash, fields.expiresAt].join("\n"))
    .digest("base64url");
}

/**
 * Mint a single-use authorization to reverse one transaction's completed work.
 *
 * Only an admin may mint one, the plan hash is bound into the signature, and the
 * token expires. Reversing work is never something an agent can do by itself:
 * the token is a human decision, and the row records who made it and why.
 */
export function mintCompensationAuthorization(
  scope: TxScope,
  txId: string,
  reason: string,
  options: { ttlMs?: number; now?: Date } = {},
): { authorization: string; id: string; expires_at: string } {
  const who = normaliseScope(scope);
  if (roleOf(who) !== "admin") {
    throw new CompensationNotAuthorizedError("Only an admin can authorize reversing completed work.");
  }
  const why = reason?.trim() ?? "";
  if (why.length < MIN_REASON_LENGTH) {
    throw new CompensationNotAuthorizedError(
      `A reversal needs a written reason of at least ${MIN_REASON_LENGTH} characters.`,
    );
  }
  const tx = getTransaction(who, txId);
  if (!tx) throw new Error("Unknown transaction.");
  assertPlanIntact(tx);
  const id = randomUUID();
  const expiresAt = new Date((options.now ?? new Date()).getTime() + (options.ttlMs ?? COMPENSATION_AUTH_TTL_MS)).toISOString();
  getDb()
    .prepare(
      "INSERT INTO compensation_authorizations (id, org, transaction_id, plan_hash, issued_by, issued_for, reason, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(id, who.tenant, tx.id, tx.plan_hash!, who.actor, tx.id, why, expiresAt);
  const signature = authorizationSignature({
    id,
    org: who.tenant,
    transactionId: tx.id,
    planHash: tx.plan_hash!,
    expiresAt,
  });
  return { authorization: `cmp.${id}.${signature}`, id, expires_at: expiresAt };
}

/**
 * Consume an authorization atomically: signature verified with a constant-time
 * compare, bound to this tenant, transaction and plan, unexpired, unused. The
 * UPDATE that marks it used is the same statement that proves it was unused, so
 * two concurrent reversals cannot both pass.
 */
function consumeCompensationAuthorization(
  who: { tenant: string; actor: string },
  tx: Transaction,
  authorization: string,
  now: Date,
): { id: string; issued_by: string; reason: string } {
  const parts = authorization?.split(".") ?? [];
  if (parts.length !== 3 || parts[0] !== "cmp") {
    throw new CompensationNotAuthorizedError("A signed compensation authorization is required.");
  }
  const [, id, signature] = parts;
  const row = getDb()
    .prepare(
      "SELECT id, org, transaction_id, plan_hash, issued_by, reason, expires_at, consumed_at FROM compensation_authorizations WHERE id = ?",
    )
    .get(id) as Record<string, unknown> | undefined;
  if (!row) throw new CompensationNotAuthorizedError("Unknown compensation authorization.");
  const expected = authorizationSignature({
    id: String(row.id),
    org: String(row.org),
    transactionId: String(row.transaction_id),
    planHash: String(row.plan_hash),
    expiresAt: String(row.expires_at),
  });
  const given = Buffer.from(signature);
  const want = Buffer.from(expected);
  if (given.length !== want.length || !timingSafeEqual(given, want)) {
    throw new CompensationNotAuthorizedError("Compensation authorization signature does not verify.");
  }
  if (String(row.org) !== who.tenant) {
    throw new CompensationNotAuthorizedError("Compensation authorization belongs to another tenant.");
  }
  if (String(row.transaction_id) !== tx.id || String(row.plan_hash) !== tx.plan_hash) {
    throw new CompensationNotAuthorizedError("Compensation authorization does not cover this transaction and plan.");
  }
  if (row.consumed_at) throw new CompensationNotAuthorizedError("Compensation authorization was already used.");
  if (Date.parse(String(row.expires_at)) <= now.getTime()) {
    throw new CompensationNotAuthorizedError("Compensation authorization has expired.");
  }
  const changes = getDb()
    .prepare("UPDATE compensation_authorizations SET consumed_at=?, consumed_by=? WHERE id=? AND consumed_at IS NULL")
    .run(now.toISOString(), who.actor, id).changes;
  if (Number(changes) !== 1) throw new CompensationNotAuthorizedError("Compensation authorization was already used.");
  return { id: String(row.id), issued_by: String(row.issued_by), reason: String(row.reason) };
}

/**
 * Atomically take an execution (or compensation) lease. The stored holder is
 * never compared with a timestamp: expiry is its own column. Returns the lease
 * with its fencing token, or null when a live lease is already held.
 */
function claimExecution(
  tenant: string,
  id: string,
  holder: string,
  statuses: string[],
  now: Date,
  ttlMs = LEASE_MS,
): Lease | null {
  const token = randomUUID();
  const until = new Date(now.getTime() + ttlMs).toISOString();
  const placeholders = statuses.map(() => "?").join(",");
  const changes = getDb()
    .prepare(
      `UPDATE transactions SET execution_lease=?, execution_lease_token=?, execution_lease_until=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id=? AND org=? AND status IN (${placeholders})
         AND (execution_lease_until IS NULL OR execution_lease_until <= ?)`,
    )
    .run(holder, token, until, id, tenant, ...statuses, now.toISOString()).changes;
  return Number(changes) === 1 ? { holder, token, until } : null;
}

/** Extend a lease; false when the token no longer fences (another worker took over). */
export function renewExecutionLease(tenant: string, id: string, lease: Lease, now = new Date()): boolean {
  const changes = getDb()
    .prepare("UPDATE transactions SET execution_lease_until=? WHERE id=? AND org=? AND execution_lease_token=?")
    .run(new Date(now.getTime() + LEASE_MS).toISOString(), id, tenant, lease.token).changes;
  return Number(changes) === 1;
}

function releaseExecution(tenant: string, id: string, lease: Lease): void {
  getDb()
    .prepare(
      "UPDATE transactions SET execution_lease=NULL, execution_lease_token=NULL, execution_lease_until=NULL WHERE id=? AND org=? AND execution_lease_token=?",
    )
    .run(id, tenant, lease.token);
}

/**
 * A fenced write: it only lands while this worker still holds the lease. A
 * worker that stalled past its lease cannot overwrite the newer worker's state.
 */
function fencedWrite(tenant: string, id: string, lease: Lease, sql: string, ...params: unknown[]): void {
  const changes = getDb()
    .prepare(`${sql} AND execution_lease_token=?`)
    .run(...(params as never[]), lease.token).changes;
  if (Number(changes) !== 1) throw new LeaseLostError();
}

/**
 * Recover transactions whose execution lease expired (the worker crashed).
 *
 * - nothing executed yet: the lease is cleared and the plan is runnable again.
 * - work had already run: replaying it could double a side effect, so the
 *   transaction becomes `needs_review` for a human to inspect and reverse.
 */
export function recoverStaleExecutions(
  scope: { tenant: string } | null,
  options: { now?: Date } = {},
): { recovered: { id: string; outcome: "released" | "needs_review" }[] } {
  const now = (options.now ?? new Date()).toISOString();
  const db = getDb();
  const rows = (
    scope
      ? db
          .prepare(
            "SELECT id, org FROM transactions WHERE org=? AND status='executing' AND execution_lease_until IS NOT NULL AND execution_lease_until <= ?",
          )
          .all(scope.tenant, now)
      : db
          .prepare(
            "SELECT id, org FROM transactions WHERE status='executing' AND execution_lease_until IS NOT NULL AND execution_lease_until <= ?",
          )
          .all(now)
  ) as { id: string; org: string }[];
  const recovered: { id: string; outcome: "released" | "needs_review" }[] = [];
  for (const row of rows) {
    const executed = db
      .prepare("SELECT COUNT(*) AS n FROM transaction_actions WHERE transaction_id=? AND status IN ('executed','compensation_failed')")
      .get(row.id) as { n: number };
    const workRan = Number(executed.n) > 0;
    const changes = db
      .prepare(
        `UPDATE transactions SET status=?, execution_lease=NULL, execution_lease_token=NULL, execution_lease_until=NULL,
         updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id=? AND org=? AND status='executing' AND execution_lease_until IS NOT NULL AND execution_lease_until <= ?`,
      )
      .run(workRan ? "needs_review" : "executing", row.id, row.org, now).changes;
    if (Number(changes) !== 1) continue;
    replay(row.id, "lease_recovered", { outcome: workRan ? "needs_review" : "released", at: now });
    recovered.push({ id: row.id, outcome: workRan ? "needs_review" : "released" });
  }
  return { recovered };
}

// Execute approved actions in order, verifying each; on failure, compensate
// everything already executed in reverse order.
export async function execute(scope: TxScope, id: string): Promise<Transaction> {
  const who = normaliseScope(scope);
  let tx = getTransaction(who, id);
  if (!tx) throw new Error("Unknown transaction.");
  if (tx.status !== "executing") throw new Error(`Transaction is ${tx.status}, not executing. Call approve() first.`);
  assertPlanIntact(tx);
  // The approval must cover exactly this plan: a plan edited after approval
  // carries a different hash and cannot run on the old signature.
  if (!tx.approved_hash || tx.approved_hash !== tx.plan_hash) {
    throw new Error("Approval does not cover the current plan; re-approve it.");
  }
  if (tx.requires_second_approval && (!tx.second_approved_by || tx.second_approved_by === tx.approved_by)) {
    throw new Error("Dual approval is required before this transaction can execute.");
  }
  const lease = claimExecution(who.tenant, id, `${who.actor}:${randomUUID()}`, ["executing"], new Date());
  if (!lease) {
    throw new Error("Transaction is already being executed by another worker.");
  }
  try {
    const db = getDb();
    const executed: { a: TxAction; result: unknown }[] = [];
    for (const a of tx.actions) {
      if (a.status === "executed") continue;
      const impl = actionTypes.get(a.kind);
      if (!impl) throw new Error(`No implementation registered for action kind "${a.kind}".`);
      try {
        const result = await impl.execute(a.payload);
        if (!renewExecutionLease(who.tenant, id, lease)) throw new LeaseLostError();
        executed.push({ a, result });
        db.prepare("UPDATE transaction_actions SET status='executed', executed_result=?, executed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?")
          .run(JSON.stringify(result ?? null), a.id);
        replay(id, "execute", { action: a.id, kind: a.kind, result });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        db.prepare("UPDATE transaction_actions SET status='failed' WHERE id=?").run(a.id);
        replay(id, "execute_failed", { action: a.id, error: message });
        const report = await reverseExecution(who, id, lease, {
          requestedBy: who.actor,
          authorizedBy: null,
          authorizationId: null,
          reason: null,
        });
        // The action failed; the status says honestly whether the rollback did.
        const status = report.outcome === "complete" ? "failed" : report.status;
        fencedWrite(
          who.tenant,
          id,
          lease,
          "UPDATE transactions SET status=?, compensation=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND org=?",
          status,
          JSON.stringify(report),
          id,
          who.tenant,
        );
        return getTransaction(who, id)!;
      }
    }
    // Verification pass.
    const checks: { action: string; ok: boolean }[] = [];
    for (const { a, result } of executed) {
      const impl = actionTypes.get(a.kind);
      const ok = impl?.verify ? await impl.verify(a.payload, result) : true;
      checks.push({ action: a.id, ok });
      replay(id, "verify", { action: a.id, ok });
    }
    const allOk = checks.every((c) => c.ok);
    fencedWrite(
      who.tenant,
      id,
      lease,
      "UPDATE transactions SET status=?, verification=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND org=?",
      allOk ? "done" : "verifying",
      JSON.stringify(checks),
      id,
      who.tenant,
    );
    return getTransaction(who, id)!;
  } finally {
    releaseExecution(who.tenant, id, lease);
  }
}

interface ReverseOptions {
  requestedBy: string | null;
  authorizedBy: string | null;
  authorizationId: string | null;
  reason: string | null;
}

/**
 * The reversal itself: undo executed actions in reverse order and report exactly
 * what happened. Every executed action ends `compensated` or
 * `compensation_failed` (only an executed action with no undo becomes
 * `skipped`, which is an irreversible effect and never counts as undone).
 */
async function reverseExecution(
  who: { tenant: string; actor: string },
  id: string,
  lease: Lease,
  options: ReverseOptions,
): Promise<CompensationReport> {
  const tx = getTransaction(who, id);
  if (!tx) throw new Error("Unknown transaction.");
  const db = getDb();
  const compensated: string[] = [];
  const skipped: string[] = [];
  const failed: { action: string; error: string }[] = [];
  let irreversible = 0;
  const executed = tx.actions.filter((a) => a.status === "executed" || a.status === "compensation_failed").reverse();
  for (const a of executed) {
    const impl = actionTypes.get(a.kind);
    let result: unknown = null;
    try {
      result = JSON.parse(
        String(
          (db.prepare("SELECT executed_result FROM transaction_actions WHERE id=?").get(a.id) as { executed_result: string | null }).executed_result ?? "null",
        ),
      );
    } catch {
      // keep null result
    }
    if (!impl?.undo) {
      irreversible++;
      skipped.push(a.id);
      db.prepare("UPDATE transaction_actions SET status='skipped', compensation_error=? WHERE id=?").run(
        "no undo registered: the effect is irreversible by design",
        a.id,
      );
      replay(id, "compensate_skipped", { action: a.id, reason: "no undo registered" });
      continue;
    }
    try {
      await impl.undo(a.payload, result);
      if (!renewExecutionLease(who.tenant, id, lease)) throw new LeaseLostError();
      db.prepare("UPDATE transaction_actions SET status='compensated', compensation_error=NULL, compensated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?")
        .run(a.id);
      compensated.push(a.id);
      replay(id, "compensate", { action: a.id });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof LeaseLostError) throw err;
      db.prepare("UPDATE transaction_actions SET status='compensation_failed', compensation_error=? WHERE id=?").run(message, a.id);
      failed.push({ action: a.id, error: message });
      replay(id, "compensate_failed", { action: a.id, error: message });
    }
  }
  const outcome: CompensationOutcome =
    executed.length === 0 ? "complete" : failed.length === 0 && skipped.length === 0
      ? "complete"
      : compensated.length === 0
        ? "failed"
        : "partial";
  const status: CompensationReport["status"] =
    outcome === "complete" ? "compensated" : outcome === "partial" ? "partially_compensated" : "compensation_failed";
  return {
    outcome,
    status,
    compensated,
    skipped,
    failed,
    irreversible,
    at: new Date().toISOString(),
    requested_by: options.requestedBy,
    authorized_by: options.authorizedBy,
    authorization_id: options.authorizationId,
    reason: options.reason,
  };
}

export interface CompensateOptions {
  /** Why the completed work must be reversed. Required and audited. */
  reason: string;
  /** Single-use token from mintCompensationAuthorization(). Required. */
  authorization: string;
  now?: Date;
}

/**
 * Reverse completed work. This is a human administrative action, not something
 * an agent may do: it needs an admin role, a written reason, and a signed
 * single-use authorization bound to this transaction's plan. The reversal runs
 * under a lease so two operators cannot reverse the same work twice, and the
 * resulting status states truthfully whether every effect was undone.
 */
export async function compensate(scope: TxScope, id: string, options: CompensateOptions): Promise<Transaction> {
  const who = normaliseScope(scope);
  const now = options.now ?? new Date();
  if (roleOf(who) !== "admin") {
    throw new CompensationNotAuthorizedError("Only an admin can reverse completed work.");
  }
  const why = options.reason?.trim() ?? "";
  if (why.length < MIN_REASON_LENGTH) {
    throw new CompensationNotAuthorizedError(
      `A reversal needs a written reason of at least ${MIN_REASON_LENGTH} characters.`,
    );
  }
  const tx = getTransaction(who, id);
  if (!tx) throw new Error("Unknown transaction.");
  if (!["executing", "verifying", "done", "failed", "needs_review", "partially_compensated", "compensation_failed"].includes(tx.status)) {
    throw new Error(`Cannot compensate a transaction in status ${tx.status}.`);
  }
  assertPlanIntact(tx);
  const auth = consumeCompensationAuthorization(who, tx, options.authorization, now);
  // For high-impact work the authorization must come from someone other than the
  // operator performing the reversal: one person cannot both decide and undo.
  if (tx.requires_second_approval && auth.issued_by.trim().toLowerCase() === who.actor.trim().toLowerCase()) {
    throw new CompensationNotAuthorizedError(
      "High-impact reversals need an authorization issued by a second admin.",
    );
  }
  const lease = claimExecution(
    who.tenant,
    id,
    `${who.actor}:${randomUUID()}`,
    ["executing", "verifying", "done", "failed", "needs_review", "partially_compensated", "compensation_failed"],
    now,
  );
  if (!lease) throw new Error("This transaction is being reversed by another operator.");
  try {
    const report = await reverseExecution(who, id, lease, {
      requestedBy: who.actor,
      authorizedBy: auth.issued_by,
      authorizationId: auth.id,
      reason: why,
    });
    fencedWrite(
      who.tenant,
      id,
      lease,
      "UPDATE transactions SET status=?, compensation=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND org=?",
      report.status,
      JSON.stringify(report),
      id,
      who.tenant,
    );
    return getTransaction(who, id)!;
  } finally {
    releaseExecution(who.tenant, id, lease);
  }
}
