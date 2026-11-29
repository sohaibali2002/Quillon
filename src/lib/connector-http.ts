// The connector HTTP core: one governed path for every vendor call.
//
// Vendor clients differ in URLs and payloads, not in how a call must behave:
// permissions are checked before anything leaves the process, a rate limit is
// respected rather than discovered, retries only happen when a retry is safe,
// pagination follows the vendor's cursor to the end, and a duplicate write is
// prevented instead of duplicated. This module is that behaviour, so each
// integration is a descriptor rather than a copy-paste of it.

export class PermissionDeniedError extends Error {
  readonly status: number;
  constructor(message: string, status = 403) {
    super(message);
    this.name = "PermissionDeniedError";
    this.status = status;
  }
}

export class ConnectorHttpError extends Error {
  readonly status: number;
  readonly attempts: number;
  /** The vendor's parsed error body, kept so callers can surface its code. */
  readonly body: unknown;
  constructor(message: string, status: number, attempts: number, body?: unknown) {
    super(message);
    this.name = "ConnectorHttpError";
    this.status = status;
    this.attempts = attempts;
    this.body = body;
  }
}

export interface ConnectorLogEntry {
  requestId: string;
  connector: string;
  operation: string;
  method: string;
  path: string;
  status: number;
  attempt: number;
  ms: number;
  outcome: "ok" | "retry" | "denied" | "failed" | "deduped";
}

export interface ConnectorHttpOptions {
  connector: string;
  baseUrl: string;
  /** Scopes the credential was granted; a call requiring a missing scope is refused locally. */
  grantedScopes?: string[];
  defaultHeaders?: Record<string, string>;
  timeoutMs?: number;
  maxAttempts?: number;
  /** Requests per second allowed for this connector (0 disables throttling). */
  requestsPerSecond?: number;
  /** Maximum calls in flight at once. */
  maxConcurrency?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onLog?: (entry: ConnectorLogEntry) => void;
}

export interface RequestOptions {
  method?: string;
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** A retry is only safe for a request that can be repeated without effect. */
  idempotent?: boolean;
  /** Makes a write retry-safe: sent as Idempotency-Key and deduped in flight. */
  idempotencyKey?: string;
  requiredScopes?: string[];
  /** Statuses the caller treats as success in addition to 2xx. */
  acceptStatuses?: number[];
  operation?: string;
}

export interface ConnectorResponse {
  status: number;
  headers: Headers;
  data: unknown;
  attempts: number;
  requestId: string;
}

const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Token bucket: the limiter refuses to exceed `rate` starts per second. */
class TokenBucket {
  private tokens: number;
  private last: number;
  private readonly rate: number;
  private readonly now: () => number;
  constructor(rate: number, now: () => number) {
    this.rate = rate;
    this.now = now;
    this.tokens = rate > 0 ? rate : 0;
    this.last = now();
  }
  async take(): Promise<void> {
    if (this.rate <= 0) return;
    for (;;) {
      const t = this.now();
      const elapsed = (t - this.last) / 1000;
      this.tokens = Math.min(this.rate, this.tokens + elapsed * this.rate);
      this.last = t;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const waitMs = Math.ceil(((1 - this.tokens) / this.rate) * 1000);
      await defaultSleep(Math.max(1, waitMs));
    }
  }
}

export class ConnectorHttp {
  private readonly inflight = new Map<string, Promise<ConnectorResponse>>();
  private readonly bucket: TokenBucket;
  private active = 0;
  private readonly queue: (() => void)[] = [];
  private counter = 0;

  private readonly options: ConnectorHttpOptions;

  constructor(options: ConnectorHttpOptions) {
    this.options = options;
    this.bucket = new TokenBucket(options.requestsPerSecond ?? 0, () => Date.now());
  }

  private log(entry: Omit<ConnectorLogEntry, "connector">): void {
    this.options.onLog?.({ connector: this.options.connector, ...entry });
  }

  private assertScopes(required: string[] | undefined): void {
    if (!required?.length) return;
    const granted = new Set(this.options.grantedScopes ?? []);
    const missing = required.filter((s) => !granted.has(s));
    if (missing.length > 0) {
      // Fail closed before the request leaves the process: never rely on the
      // vendor to refuse a scope the credential was not granted.
      throw new PermissionDeniedError(
        `${this.options.connector} credential lacks scope(s): ${missing.join(", ")}`,
      );
    }
  }

  private async acquire(): Promise<void> {
    const limit = this.options.maxConcurrency ?? 0;
    if (limit <= 0) return;
    if (this.active < limit) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active += 1;
  }

  private release(): void {
    const limit = this.options.maxConcurrency ?? 0;
    if (limit <= 0) return;
    this.active = Math.max(0, this.active - 1);
    this.queue.shift()?.();
  }

  /** Perform a governed request. */
  async request<T = unknown>(opts: RequestOptions): Promise<ConnectorResponse & { data: T }> {
    this.assertScopes(opts.requiredScopes);
    const method = (opts.method ?? "GET").toUpperCase();
    const idempotent = opts.idempotent ?? method === "GET";
    if (!idempotent && !opts.idempotencyKey) {
      // A non-idempotent call has no retry safety; retries are then attempted
      // zero times unless the caller supplies a key.
    }
    // In-flight dedupe: two identical writes with one key become one call.
    const dedupeKey = opts.idempotencyKey ? `${this.options.connector}:${method}:${opts.path}:${opts.idempotencyKey}` : null;
    if (dedupeKey) {
      const existing = this.inflight.get(dedupeKey);
      if (existing) {
        this.log({
          requestId: `req-${++this.counter}`,
          operation: opts.operation ?? opts.path,
          method,
          path: opts.path,
          status: 0,
          attempt: 0,
          ms: 0,
          outcome: "deduped",
        });
        return (await existing) as ConnectorResponse & { data: T };
      }
    }
    const run = this.execute<T>(opts, method, idempotent);
    if (dedupeKey) {
      this.inflight.set(dedupeKey, run);
      run.finally(() => this.inflight.delete(dedupeKey)).catch(() => undefined);
    }
    return run;
  }

  private async execute<T>(opts: RequestOptions, method: string, idempotent: boolean): Promise<ConnectorResponse & { data: T }> {
    const requestId = `req-${++this.counter}`;
    const maxAttempts = Math.max(1, this.options.maxAttempts ?? 3);
    const url = new URL(opts.path.replace(/^\//, ""), this.options.baseUrl.endsWith("/") ? this.options.baseUrl : `${this.options.baseUrl}/`);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const headers = new Headers(this.options.defaultHeaders ?? {});
    if (opts.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
    if (opts.idempotencyKey) headers.set("idempotency-key", opts.idempotencyKey);
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const sleep = this.options.sleep ?? defaultSleep;
    const random = this.options.random ?? Math.random;
    const started = Date.now();

    for (let attempt = 1; ; attempt++) {
      await this.bucket.take();
      await this.acquire();
      let res: Response;
      try {
        res = await fetchImpl(url.toString(), {
          method,
          headers,
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
        });
      } catch (err) {
        this.release();
        const retryable = idempotent && attempt < maxAttempts;
        this.log({ requestId, operation: opts.operation ?? opts.path, method, path: opts.path, status: 0, attempt, ms: Date.now() - started, outcome: retryable ? "retry" : "failed" });
        if (!retryable) {
          throw new ConnectorHttpError(
            `${this.options.connector}: ${err instanceof Error ? err.message : "network error"}`,
            0,
            attempt,
          );
        }
        await sleep(this.backoff(attempt, null, random));
        continue;
      }
      const data: unknown = res.status === 204 ? null : await res.json().catch(() => ({}));
      this.release();

      if (res.status === 401 || res.status === 403) {
        this.log({ requestId, operation: opts.operation ?? opts.path, method, path: opts.path, status: res.status, attempt, ms: Date.now() - started, outcome: "denied" });
        throw new PermissionDeniedError(
          `${this.options.connector}: ${res.status === 401 ? "credential rejected" : "not permitted"} (${opts.operation ?? opts.path})`,
          res.status,
        );
      }

      const accepted = res.ok || (opts.acceptStatuses ?? []).includes(res.status);
      if (accepted) {
        this.log({ requestId, operation: opts.operation ?? opts.path, method, path: opts.path, status: res.status, attempt, ms: Date.now() - started, outcome: "ok" });
        return { status: res.status, headers: res.headers, data: data as T, attempts: attempt, requestId };
      }

      const retryable = RETRY_STATUSES.has(res.status) && idempotent && attempt < maxAttempts;
      this.log({ requestId, operation: opts.operation ?? opts.path, method, path: opts.path, status: res.status, attempt, ms: Date.now() - started, outcome: retryable ? "retry" : "failed" });
      if (!retryable) {
        throw new ConnectorHttpError(
          `${this.options.connector} ${opts.operation ?? opts.path} failed with ${res.status}`,
          res.status,
          attempt,
          data,
        );
      }
      await sleep(this.backoff(attempt, res.headers.get("retry-after"), random));
    }
  }

  /** Exponential backoff with jitter, honouring Retry-After when present. */
  private backoff(attempt: number, retryAfter: string | null, random: () => number): number {
    const after = retryAfter ? Number(retryAfter) : NaN;
    if (Number.isFinite(after) && after >= 0) return Math.min(30_000, Math.max(0, after * 1000));
    const base = Math.min(8_000, 250 * 2 ** (attempt - 1));
    return Math.round(base / 2 + (random() * base) / 2);
  }

  /**
   * Follow a vendor cursor to the end. Pages are deduped by `idOf`, and the
   * walk is bounded by `maxPages` so a broken cursor cannot loop forever.
   */
  async paginate<T = unknown>(
    opts: RequestOptions & {
      itemsOf: (data: unknown) => T[];
      cursorOf: (data: unknown) => string | number | undefined;
      cursorParam: string;
      maxPages?: number;
      idOf?: (item: T) => string;
    },
  ): Promise<{ items: T[]; pages: number; truncated: boolean }> {
    const maxPages = Math.max(1, opts.maxPages ?? 100);
    const items: T[] = [];
    const seen = new Set<string>();
    let cursor: string | number | undefined;
    let pages = 0;
    for (; pages < maxPages; pages++) {
      const res = await this.request({
        ...opts,
        query: { ...(opts.query ?? {}), ...(cursor !== undefined ? { [opts.cursorParam]: cursor } : {}) },
        operation: opts.operation ?? opts.path,
      });
      const page = opts.itemsOf(res.data);
      for (const item of page) {
        const id = opts.idOf?.(item);
        if (id !== undefined) {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        items.push(item);
      }
      cursor = opts.cursorOf(res.data);
      if (cursor === undefined || cursor === null || page.length === 0) {
        return { items, pages: pages + 1, truncated: false };
      }
    }
    return { items, pages, truncated: true };
  }
}
