// Connector contract: pins the governed behaviour every integration inherits
// from src/lib/connector-http.ts. Each test stubs fetch, so this proves the
// core (not a vendor's server) refuses, retries and dedupes as documented.
import { ConnectorHttp, ConnectorHttpError, PermissionDeniedError } from "@/lib/connector-http";

let failures = 0;
const check = (ok, msg) => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${msg}`);
};
const json = (status, body = {}, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const calls = [];
const stub = (queue) => {
  let i = 0;
  calls.length = 0;
  return async (url, init) => {
    calls.push({ url: String(url), method: init.method, headers: new Headers(init.headers) });
    const next = queue[Math.min(i++, queue.length - 1)];
    return typeof next === "function" ? next(url, init) : next.clone();
  };
};
const client = (fetchImpl, extra = {}) =>
  new ConnectorHttp({ connector: "test", baseUrl: "https://api.test", timeoutMs: 2_000, fetchImpl, sleep: async () => {}, random: () => 0.5, ...extra });

// 1. Missing scope is refused before the request leaves the process.
{
  const http = client(stub([json(200, {})]), { grantedScopes: ["crm.read"] });
  let err;
  try {
    await http.request({ path: "crm/v3/objects/contacts", method: "POST", body: {}, requiredScopes: ["crm.write"] });
  } catch (e) {
    err = e;
  }
  check(err instanceof PermissionDeniedError && /crm\.write/.test(err.message), "scope check fails closed locally");
  check(calls.length === 0, "scope denial makes zero network calls");
}

// 2. A vendor 403 surfaces as a denial and is not retried.
{
  const http = client(stub([json(403, { message: "forbidden" })]));
  let err;
  try {
    await http.request({ path: "crm/v3/objects/contacts", method: "GET" });
  } catch (e) {
    err = e;
  }
  check(err instanceof PermissionDeniedError && err.status === 403, "vendor 403 becomes PermissionDeniedError");
  check(calls.length === 1, "permission denial is not retried");
}

// 3. 401 is a denial, not a retryable failure.
{
  const http = client(stub([json(401, {})]));
  let err;
  try {
    await http.request({ path: "x", method: "GET" });
  } catch (e) {
    err = e;
  }
  check(err instanceof PermissionDeniedError && err.status === 401 && calls.length === 1, "vendor 401 becomes denial, no retry");
}

// 4. A retryable 429 on an idempotent GET is retried and honoured.
{
  const http = client(stub([json(429, {}, { "retry-after": "0" }), json(200, { ok: true })]));
  const res = await http.request({ path: "crm/v3/objects/contacts", method: "GET" });
  check(res.status === 200 && res.attempts === 2, "429 on idempotent GET is retried");
}

// 5. A non-idempotent POST without an idempotency key is never retried.
{
  const http = client(stub([json(500, {}), json(200, {})]));
  let err;
  try {
    await http.request({ path: "crm/v3/objects/contacts", method: "POST", body: { a: 1 } });
  } catch (e) {
    err = e;
  }
  check(err instanceof ConnectorHttpError && calls.length === 1, "non-idempotent POST is not retried on 500");
}

// 6. Two identical writes with one idempotency key collapse into one call.
{
  let resolveFirst;
  const first = new Promise((r) => (resolveFirst = r));
  const fetchImpl = stub([
    async () => {
      await first;
      return json(200, { ok: true });
    },
  ]);
  const http = client(fetchImpl);
  const p1 = http.request({ path: "crm/v3/objects/contacts", method: "POST", body: { a: 1 }, idempotencyKey: "k1" });
  const p2 = http.request({ path: "crm/v3/objects/contacts", method: "POST", body: { a: 1 }, idempotencyKey: "k1" });
  resolveFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  check(calls.length === 1, "in-flight dedupe issues exactly one call");
  check(r1.data.ok === true && r2.data.ok === true, "deduped caller receives the same result");
  check(calls[0].headers.get("idempotency-key") === "k1", "idempotency key is sent to the vendor");
}

// 7. Concurrency cap — no more than `maxConcurrency` fetches are ever in flight.
{
  let active = 0;
  let peak = 0;
  const fetchImpl = stub([
    async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
      return json(200, {});
    },
  ]);
  const http = client(fetchImpl, { maxConcurrency: 2 });
  await Promise.all(Array.from({ length: 5 }, (_, i) => http.request({ path: `p${i}`, method: "GET" })));
  check(peak === 2, `concurrency cap holds (peak ${peak} == 2)`);
}

// 8. Pagination follows the cursor to the end and dedupes repeated ids.
{
  const pages = [
    { items: [{ id: "1" }, { id: "2" }], after: "c2" },
    { items: [{ id: "2" }, { id: "3" }], after: "c3" },
    { items: [{ id: "3" }] },
  ];
  const fetchImpl = stub(pages.map((p) => json(200, p)));
  const http = client(fetchImpl);
  const res = await http.paginate({
    path: "crm/v3/objects/contacts",
    itemsOf: (d) => d.items,
    cursorOf: (d) => d.after,
    cursorParam: "after",
    idOf: (item) => item.id,
  });
  const ids = res.items.map((i) => i.id);
  check(JSON.stringify(ids) === JSON.stringify(["1", "2", "3"]), `pagination dedupes ids (${ids.join(",")})`);
  check(res.truncated === false && res.pages === 3, "pagination walks to the last page");
}

// 9. A cursor that never ends is bounded, not an infinite loop.
{
  const fetchImpl = stub([json(200, { items: [{ id: "1" }], next: "more" })]);
  const http = client(fetchImpl);
  const res = await http.paginate({
    path: "x",
    itemsOf: (d) => d.items,
    cursorOf: (d) => d.next,
    cursorParam: "cursor",
    idOf: (i) => i.id,
    maxPages: 4,
  });
  check(res.truncated === true && res.pages === 4, "runaway cursor is bounded by maxPages");
}

console.log(failures ? `\n${failures} connector contract check(s) failed` : "\nall connector contract checks passed");
process.exit(failures ? 1 : 0);
