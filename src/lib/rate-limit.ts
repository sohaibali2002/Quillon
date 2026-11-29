// Per-identity rate limits for the routes that cost money or touch state.
//
// A fixed window per (route, identity) is enough to stop one caller from
// exhausting model budget, connector quota or the transaction engine: the goal
// is bounding abuse, not shaping traffic. The window is kept in the app
// database so every instance behind a load balancer counts the same caller;
// QUILLON_RATE_LIMIT_STORE=memory switches to a per-process map for a single
// container or a check that must not touch the database.
import { getDb, openDb } from "@/lib/db";

export type LimitVerdict =
  | { ok: true; remaining: number }
  | { ok: false; retryAfterMs: number };

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 10_000;

// Only expired buckets go: dropping live ones (the old "oldest half" fallback)
// let a flood of fresh identities reset the counter of anyone already limited,
// so an attacker could evict its own bucket and start over.
function sweep(now: number): void {
  if (buckets.size < MAX_BUCKETS) return;
  for (const [key, b] of buckets) if (now >= b.resetAt) buckets.delete(key);
}

/** Counts one hit for `key`; pure enough to test by passing `now`. */
export function take(key: string, limit: number, windowMs: number, now = Date.now()): LimitVerdict {
  if (limit <= 0) return { ok: false, retryAfterMs: windowMs };
  const shared = takeShared(key, limit, windowMs, now);
  if (shared) return shared;
  return takeLocal(key, limit, windowMs, now);
}

/**
 * One atomic upsert per hit: concurrent instances cannot interleave a read and
 * a write, so the count is exact under load without a lock. Any database
 * trouble falls back to the process-local map instead of failing the route.
 */
function takeShared(key: string, limit: number, windowMs: number, now: number): LimitVerdict | null {
  if (process.env.QUILLON_RATE_LIMIT_STORE === "memory") return null;
  let db;
  try {
    db = getDb();
  } catch {
    return null;
  }
  try {
    const resetAt = now + windowMs;
    const row = db
      .prepare(
        `INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)
         ON CONFLICT(key) DO UPDATE SET
           count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
           reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END
         RETURNING count, reset_at`,
      )
      .get(key, resetAt, now, now) as { count: number; reset_at: number } | undefined;
    if (!row) return null;
    // Expired rows are pruned on a fraction of hits, so the table stays small
    // without a scheduled job and without a delete on every request.
    if (Math.random() < 0.02) {
      try {
        db.prepare("DELETE FROM rate_limits WHERE reset_at <= ?").run(now);
      } catch {
        /* pruning is housekeeping */
      }
    }
    if (row.count > limit) {
      return { ok: false, retryAfterMs: Math.max(1, row.reset_at - now) };
    }
    return { ok: true, remaining: limit - row.count };
  } catch {
    return null;
  }
}

function takeLocal(key: string, limit: number, windowMs: number, now: number): LimitVerdict {
  sweep(now);
  const bucket = buckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    if (buckets.size >= MAX_BUCKETS) {
      // A new identity at capacity is refused rather than evicting a live one.
      let soonest = windowMs;
      for (const b of buckets.values()) soonest = Math.min(soonest, Math.max(1, b.resetAt - now));
      return { ok: false, retryAfterMs: soonest };
    }
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true, remaining: limit - 1 };
  }
  if (bucket.count >= limit) return { ok: false, retryAfterMs: bucket.resetAt - now };
  bucket.count += 1;
  return { ok: true, remaining: limit - bucket.count };
}

/** Test hook: forget every bucket, in memory and in the shared table. */
export function resetRateLimits(): void {
  buckets.clear();
  // Only clear the table when the database is already open: a check that must
  // not touch storage should not create it here.
  try {
    openDb()?.prepare("DELETE FROM rate_limits").run();
  } catch {
    /* no shared table in this context */
  }
}

/**
 * Applies a limit to a request and returns a ready-made 429, or null when the
 * caller is within budget. `identity` should include the tenant so one tenant
 * cannot spend another's allowance.
 */
export function enforceRateLimit(
  identity: string,
  route: string,
  limit: number,
  windowMs: number,
): Response | null {
  const verdict = take(`${route}:${identity}`, limit, windowMs);
  if (verdict.ok) return null;
  const seconds = Math.max(1, Math.ceil(verdict.retryAfterMs / 1000));
  return Response.json(
    {
      error: {
        code: "rate_limited",
        message: `Too many requests. Retry in ${seconds}s.`,
      },
    },
    { status: 429, headers: { "Retry-After": String(seconds), "Cache-Control": "no-store" } },
  );
}
