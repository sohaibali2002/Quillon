// Security regression checks for the pure guards that sit on trust boundaries.
// No network, no database: every module loaded here is side-effect free, so the
// suite is fast enough to run on every commit (wired into CI as check:security).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// One throwaway database for the whole run: these checks write rows, so they
// must neither pollute the developer's .data/quillon.db nor inherit rows a
// previous run left behind (which made a second run fail on UNIQUE keys).
const CHECK_DB = join(tmpdir(), `quillon-check-${process.pid}.db`);
process.env.DATABASE_PATH = CHECK_DB;
process.on("exit", () => {
  try {
    rmSync(CHECK_DB, { force: true });
  } catch {
    /* best effort */
  }
});

const sanitize = await import("../src/lib/sanitize.ts");const net = await import("../src/lib/net-guard.ts");
const authority = await import("../src/lib/tool-authority.ts");
const rbac = await import("../src/lib/rbac.ts");
const limiter = await import("../src/lib/rate-limit.ts");
const tenantCtx = await import("../src/lib/tenant-context.ts");

let passed = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
    console.log(`FAIL ${name}: ${err.message}`);
  }
}

// Synthetic credentials built at runtime: nothing here is a usable token.
const FAKE_KEY_BODY = "a1b2c3d4e5f6".repeat(2);
const FAKE_JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ0ZXN0In0", "not-a-real-signature-0000000000"].join(".");

// ---------- secret redaction ----------
await check("redactSecrets strips labelled credentials", () => {
  const out = sanitize.redactSecrets(`api_key=${FAKE_KEY_BODY} and password: ${"hunter2".repeat(2)}`);
  assert.equal(out.includes(FAKE_KEY_BODY), false);
  assert.equal(out.includes("hunter2hunter2"), false);
});

await check("redactSecrets strips bearer tokens and JWTs", () => {
  const out = sanitize.redactSecrets(`Authorization: Bearer ${"z".repeat(20)}1234 ${FAKE_JWT}`);
  assert.equal(out.includes("z".repeat(20)), false);
  assert.equal(out.includes(FAKE_JWT), false);
});

await check("redactDeep scrubs nested values but keeps file data URLs when asked", () => {
  const dataUrl = `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${"A".repeat(200)}`;
  const payload = { fileDataUrl: dataUrl, note: "secret: supersecretvalue", rows: [{ key: `token=${"q".repeat(12)}` }] };
  const kept = sanitize.redactDeep(payload, { keepBase64: true });
  assert.equal(kept.fileDataUrl, dataUrl, "generated-file payload must survive");
  assert.equal(kept.note.includes("supersecretvalue"), false);
  assert.equal(kept.rows[0].key.includes("q".repeat(12)), false);
});

await check("redactDeep drops bare long base64 by default (leaked key heuristic)", () => {
  const blob = "Q".repeat(64);
  assert.equal(sanitize.redactDeep(`{"k":"${blob}"}`).includes(blob), false);
});

await check("safeErrorMessage drops internal URLs, connection strings and stack detail", () => {
  const msg = sanitize.safeErrorMessage(
    new Error(`connect ECONNREFUSED postgres://user:${"p".repeat(8)}@10.0.3.7:5432/app at /srv/app/src/lib/db.ts:42`),
  );
  assert.equal(msg.includes("10.0.3.7"), false);
  assert.equal(msg.includes(`user:${"p".repeat(8)}`), false);
  assert.equal(msg.length <= 240, true);
});

await check("safeErrorMessage never echoes an empty or huge error", () => {
  assert.equal(sanitize.safeErrorMessage(null, "fallback text"), "fallback text");
  assert.equal(sanitize.safeErrorMessage(new Error("x".repeat(5000))).length <= 240, true);
});

// ---------- active content / markup ----------
await check("isActiveMediaType flags everything that can execute on our origin", () => {
  for (const t of ["text/html", "image/svg+xml", "application/xhtml+xml", "application/xml", "text/xml"]) {
    assert.equal(sanitize.isActiveMediaType(t), true, t);
  }
  for (const t of ["application/pdf", "image/png", "text/plain", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]) {
    assert.equal(sanitize.isActiveMediaType(t), false, t);
  }
});

await check("sanitizeHtml removes scripts, handlers and javascript: URLs", () => {
  const out = sanitize.sanitizeHtml(
    `<h1 onclick="steal()">Hi</h1><script>fetch('/steal')</script><a href="javascript:alert(1)">x</a><iframe src="//evil"></iframe>`,
  );
  assert.equal(/<script/i.test(out), false);
  assert.equal(/onclick=/i.test(out), false);
  assert.equal(/javascript:/i.test(out), false);
  assert.equal(/<iframe/i.test(out), false);
  assert.equal(out.includes("<h1>Hi</h1>"), true);
});

await check("sanitizeSvg removes script, foreignObject, image/use and on* handlers", () => {
  const out = sanitize.sanitizeSvg(
    `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><foreignObject><body/></foreignObject><image href="x"/><use href="#a"/><rect onload="x()" width="1"/></svg>`,
  );
  assert.equal(/<script|<foreignObject|<image|<use\b/i.test(out), false);
  assert.equal(/onload=/i.test(out), false);
  assert.equal(out.includes("<rect"), true);
});

await check("neutraliseCsv defuses spreadsheet formula injection", () => {
  const out = sanitize.neutraliseCsv('name,value\r\n=HYPERLINK("http://evil"),1\r\n@SUM(A1),2\r\nplain,3');
  for (const line of out.split("\n")) {
    for (const cell of line.split(",")) {
      assert.equal(/^[=+\-@\t\r]/.test(cell), false, `still dangerous: ${cell}`);
    }
  }
  assert.equal(out.includes("'=HYPERLINK"), true);
  assert.equal(out.includes("plain,3"), true);
});

// ---------- SSRF / egress ----------
await check("addressBlockReason blocks loopback, private, link-local and metadata addresses", () => {
  for (const ip of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.9",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.1.1",
    "0.0.0.0",
    "::1",
    "fe80::1",
    "fd00:ec2::254",
    "::ffff:127.0.0.1",
    "64:ff9b::10.0.0.1",
    "2002:7f00:1::",
  ]) {
    assert.notEqual(net.addressBlockReason(ip), null, ip);
  }
});

await check("addressBlockReason allows ordinary public addresses", () => {
  for (const ip of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"]) {
    assert.equal(net.addressBlockReason(ip), null, ip);
  }
});

await check("urlCredentialReason refuses embedded credentials and token query params", () => {
  assert.notEqual(net.urlCredentialReason(new URL(`https://user:${"p".repeat(6)}@example.com/x`)), null);
  assert.notEqual(net.urlCredentialReason(new URL("https://example.com/x?access_token=abc")), null);
  assert.notEqual(net.urlCredentialReason(new URL("https://example.com/x?api_key=abc")), null);
  assert.equal(net.urlCredentialReason(new URL("https://example.com/x?page=2&limit=10")), null);
});

await check("assertPublicDestination rejects private targets and DNS rebinding", async () => {
  const resolver = async (host) =>
    host === "rebind.example" ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "93.184.216.34", family: 4 }];
  await assert.rejects(() => net.assertPublicDestination("http://169.254.169.254/latest/meta-data", { resolver }));
  await assert.rejects(() => net.assertPublicDestination("https://rebind.example/", { resolver }));
  await assert.rejects(() => net.assertPublicDestination("https://example.com/x?access_token=abc", { resolver }));
  await assert.doesNotReject(() => net.assertPublicDestination("https://example.com/", { resolver }));
});

// ---------- tool authority (role vs tool, enforced outside the model) ----------
await check("classifyTool separates read, write, destructive and admin surfaces", () => {
  assert.equal(authority.classifyTool("hs_search"), "read");
  assert.equal(authority.classifyTool("sf_create_record"), "write");
  assert.equal(authority.classifyTool("cp_delete_record"), "destructive");
  assert.equal(authority.classifyTool("or_keys_list"), "admin");
});

await check("viewer is refused every mutating tool; member loses destructive and admin", () => {
  assert.equal(authority.toolAuthorityReason("hs_search", "viewer"), null);
  assert.notEqual(authority.toolAuthorityReason("sf_create_record", "viewer"), null);
  assert.equal(authority.toolAuthorityReason("sf_create_record", "member"), null);
  assert.notEqual(authority.toolAuthorityReason("cp_delete_record", "member"), null);
  assert.notEqual(authority.toolAuthorityReason("or_keys_create", "member"), null);
  assert.equal(authority.toolAuthorityReason("or_keys_create", "admin"), null);
});

await check("enforceToolAuthority filters the toolset and QUILLON_TOOL_DENY wins", () => {
  const tools = { hs_search: {}, sf_create_record: {}, cp_delete_record: {} };
  assert.deepEqual(Object.keys(authority.enforceToolAuthority(tools, "viewer")), ["hs_search"]);
  assert.deepEqual(Object.keys(authority.enforceToolAuthority(tools, "member")), ["hs_search", "sf_create_record"]);
  process.env.QUILLON_TOOL_DENY = "hs_*";
  try {
    assert.deepEqual(Object.keys(authority.enforceToolAuthority(tools, "admin")), ["sf_create_record", "cp_delete_record"]);
  } finally {
    delete process.env.QUILLON_TOOL_DENY;
  }
});

// ---------- RBAC / tenancy ----------
await check("roleOf grants member only on an explicit member role and fails closed otherwise", () => {
  assert.equal(rbac.roleOf({ roles: ["viewer"] }), "viewer");
  assert.equal(rbac.roleOf({ roles: ["member"] }), "member");
  assert.equal(rbac.roleOf({ roles: ["admin"] }), "admin");
  // Updated: an empty role claim is not a grant. Fail-closed means a session
  // the IdP has not provisioned a role for gets viewer, never write access.
  assert.equal(rbac.roleOf({}), "viewer");
  // Unrecognised role claims fail closed: no write access without a known role.
  assert.equal(rbac.roleOf({ roles: ["nonsense"] }), "viewer");
  assert.equal(rbac.roleOf({ roles: ["nonsense", "admin"] }), "admin");
});

await check("orgForSession is stable per subject and never blank", () => {
  const a = rbac.orgForSession({ sub: "user-a", email: "a@acme.test" });
  const b = rbac.orgForSession({ sub: "user-b", email: "b@globex.test" });
  assert.notEqual(a, b);
  assert.equal(typeof rbac.orgForSession({ sub: "user-a" }), "string");
});

// ---------- permission manifest, capability, timeouts, egress, audit ----------
// These load modules that reach the database; point it at a throwaway file first
// so the checks never touch the developer's .data/quillon.db.
const tmpDir = await import("node:fs").then((fs) => fs.mkdtempSync("/tmp/quillon-check-"));
process.env.DATABASE_PATH = `${tmpDir}/check.db`;
process.env.QUILLON_AUDIT_KEY = "check-suite-signing-key-0001";
const manifest = await import("../src/lib/tool-manifest.ts");
const policy = await import("../src/lib/tool-policy.ts");
const records = await import("../src/lib/record-policy.ts");
const checkpoints = await import("../src/lib/audit-checkpoint.ts");
const dbModule = await import("../src/lib/db.ts");

await check("every declared connector tool has an explicit permission class", async () => {
  const sources = await Promise.all([
    import("../src/lib/salesforce.ts"),
    import("../src/lib/hubspot.ts"),
    import("../src/lib/netsuite.ts"),
    import("../src/lib/costpoint.ts"),
    import("../src/lib/openrouter.ts"),
    import("../src/lib/enterprise-platforms.ts"),
  ]);
  const [sf, hs, ns, cp, or, ent] = sources;
  const declared = [
    ...sf.SF_TOOLS.map((t) => `sf_${t.name}`),
    ...hs.HS_TOOLS.map((t) => `hs_${t.name}`),
    ...ns.NS_TOOLS.map((t) => `ns_${t.name}`),
    ...cp.CP_TOOLS.map((t) => `cp_${t.name}`),
    ...or.OR_TOOLS.map((t) => `or_${t.name}`),
    ...ent.ENTERPRISE_RECIPES.flatMap((r) => r.actions.map((a) => `ent_${r.id}_${a.id}`)),
  ];
  const missing = declared.filter((name) => !(name in manifest.TOOL_CLASSES));
  assert.deepEqual(missing, [], `unclassified tools: ${missing.slice(0, 5).join(", ")}`);
  assert.ok(declared.length > 300, `expected the full connector surface, saw ${declared.length}`);
});

await check("administrative OpenRouter operations are not ordinary writes", () => {
  for (const name of [
    "or_external_users_create",
    "or_private_endpoints_create",
    "or_private_providers_create",
    "or_request",
  ]) {
    assert.equal(manifest.TOOL_CLASSES[name], "admin", `${name} must be administrator-only`);
    assert.notEqual(authority.toolAuthorityReason(name, "member"), null, `${name} must be denied to a member`);
  }
});

await check("a tool outside the manifest is denied to every role", () => {
  // Default deny: a new integration must be declared before the model can call it.
  assert.notEqual(authority.toolAuthorityReason("totally_new_tool", "admin"), null);
  assert.notEqual(authority.toolAuthorityReason("totally_new_tool", "member"), null);
  assert.equal(authority.classifyTool("totally_new_tool"), "admin");
  // Dynamic MCP tools are admin-only unless the operator names the server.
  assert.notEqual(authority.toolAuthorityReason("mcp_home_files_read", "member"), null);
  process.env.QUILLON_MCP_MEMBER_SERVERS = "home files";
  assert.equal(authority.toolAuthorityReason("mcp_home_files_read", "member"), null);
  assert.notEqual(authority.toolAuthorityReason("mcp_other_server_read", "member"), null);
  delete process.env.QUILLON_MCP_MEMBER_SERVERS;
});

await check("role filtering keeps viewers read-only and members off admin tools", () => {
  delete process.env.QUILLON_TOOL_DENY;
  const tools = {
    or_chat: { description: "read" },
    ns_create_record: { description: "write" },
    cp_delete_record: { description: "destructive" },
    or_keys_list: { description: "admin" },
    mc_unknown: { description: "unlisted" },
  };
  assert.deepEqual(authority.allowedToolNames(tools, "viewer"), ["or_chat"]);
  assert.deepEqual(authority.allowedToolNames(tools, "member"), ["or_chat", "ns_create_record"]);
  assert.deepEqual(authority.allowedToolNames(tools, "admin").sort(), [
    "cp_delete_record",
    "ns_create_record",
    "or_chat",
    "or_keys_list",
  ].sort());
  // A hard deny list wins over every role, administrators included.
  process.env.QUILLON_TOOL_DENY = "cp_delete_*";
  assert.deepEqual(
    authority.allowedToolNames(tools, "admin").sort(),
    ["ns_create_record", "or_chat", "or_keys_list"].sort(),
  );
  delete process.env.QUILLON_TOOL_DENY;
});

await check("record policy blocks payroll and employee writes for members", () => {
  const netsuiteWrite = { recordType: "employee", values: { salary: 120000 } };
  assert.notEqual(records.recordPolicyReason("netsuite", "ns_create_record", netsuiteWrite, "member"), null);
  assert.notEqual(
    records.recordPolicyReason("salesforce", "sf_create_record", { sobject: "User", data: { Name: "x" } }, "member"),
    null,
  );
  // A field alone is enough, on any restricted connector.
  assert.notEqual(
    records.recordPolicyReason("hubspot", "hs_create_contact", { properties: { ssn: "000-00-0000" } }, "member"),
    null,
  );
  // Ordinary CRM work stays open to a member, and administrators are unrestricted.
  assert.equal(records.recordPolicyReason("hubspot", "hs_create_contact", { properties: { email: "a@b.test" } }, "member"), null);
  assert.equal(records.recordPolicyReason("netsuite", "ns_create_record", netsuiteWrite, "admin"), null);
  // Connectors with no employment or finance records are untouched.
  assert.equal(records.recordPolicyReason("slack", "ent_slack_send_message", { channel: "hr", text: "hi" }, "member"), null);
});

await check("capability grants are mandatory for members, optional for administrators", () => {
  assert.equal(policy.capabilitiesRequired("member"), true);
  assert.equal(policy.capabilitiesRequired("viewer"), true);
  assert.equal(policy.capabilitiesRequired("admin"), false);
  process.env.QUILLON_REQUIRE_GRANTS = "1";
  assert.equal(policy.capabilitiesRequired("admin"), true);
  delete process.env.QUILLON_REQUIRE_GRANTS;
});

await check("a tool timeout aborts the running call and warns about lost writes", async () => {
  let signal;
  const hanging = {
    or_chat: {
      execute: async (_input, options) => {
        signal = options.abortSignal;
        return new Promise((resolve) => options.abortSignal.addEventListener("abort", () => resolve("stopped")));
      },
    },
    ns_create_record: {
      execute: async (_input, options) => {
        signal = options.abortSignal;
        return new Promise((resolve) => options.abortSignal.addEventListener("abort", () => resolve("stopped")));
      },
    },
  };
  const wrapped = policy.withToolTimeouts(hanging, 60);
  await assert.rejects(() => wrapped.or_chat.execute({}, {}), /timed out/);
  assert.equal(signal.aborted, true, "the read's signal must be aborted on timeout");
  await assert.rejects(() => wrapped.ns_create_record.execute({}, {}), /read the record back before retrying/);
  assert.equal(signal.aborted, true, "the write's signal must be aborted on timeout");
});

await check("an allowlisted host that resolves privately is still refused", async () => {
  const resolver = async () => [{ address: "10.0.0.7", family: 4 }];
  const scoped = { allowlist: ["internal.corp.test"], resolver };
  process.env.QUILLON_EGRESS_ALLOWLIST = "internal.corp.test";
  delete process.env.QUILLON_EGRESS_PRIVATE_HOSTS;
  await assert.rejects(() => net.assertPublicDestination("https://internal.corp.test/api", scoped), /blocked address/);
  // Reaching an internal service needs the destination named explicitly.
  process.env.QUILLON_EGRESS_PRIVATE_HOSTS = "internal.corp.test";
  await assert.doesNotReject(() => net.assertPublicDestination("https://internal.corp.test/api", scoped));
  // An unlisted private destination stays refused even with the approval set.
  delete process.env.QUILLON_EGRESS_ALLOWLIST;
  delete process.env.QUILLON_EGRESS_PRIVATE_HOSTS;
});

await check("operator approval of an internal destination is explicit and never covers cloud metadata", async () => {
  delete process.env.QUILLON_EGRESS_ALLOWLIST;
  delete process.env.QUILLON_EGRESS_PRIVATE_HOSTS;
  try {
    // Default posture: loopback by IP or by name is refused.
    await assert.rejects(() => net.assertPublicDestination("http://127.0.0.1:8080/api"), /blocked \(loopback/);
    await assert.rejects(() => net.assertPublicDestination("http://localhost:8080/api"), /local or cloud-metadata/);

    // Allowlisting alone is not permission to reach a private address.
    process.env.QUILLON_EGRESS_ALLOWLIST = "127.0.0.1,localhost";
    await assert.rejects(() => net.assertPublicDestination("http://127.0.0.1:8080/api"), /blocked \(loopback/);
    await assert.rejects(() => net.assertPublicDestination("http://localhost:8080/api"), /local or cloud-metadata/);

    // Naming it in both settings is: an on-prem ERP or a local MCP server.
    process.env.QUILLON_EGRESS_PRIVATE_HOSTS = "127.0.0.1,localhost";
    await assert.doesNotReject(() => net.assertPublicDestination("http://127.0.0.1:8080/api"));
    await assert.doesNotReject(() => net.assertPublicDestination("http://localhost:8080/api"));

    // Cloud metadata stays blocked even when an operator lists it.
    process.env.QUILLON_EGRESS_ALLOWLIST = "127.0.0.1,localhost,169.254.169.254,approved.corp.test";
    process.env.QUILLON_EGRESS_PRIVATE_HOSTS = "127.0.0.1,localhost,169.254.169.254,approved.corp.test";
    await assert.rejects(
      () => net.assertPublicDestination("http://169.254.169.254/latest/meta-data/"),
      /cloud-metadata endpoint/,
    );
    // A name that resolves to a metadata address is refused the same way.
    await assert.rejects(
      () =>
        net.assertPublicDestination("https://approved.corp.test/api", {
          allowlist: ["approved.corp.test"],
          resolver: async () => [{ address: "169.254.169.254", family: 4 }],
        }),
      /cloud-metadata endpoint/,
    );
  } finally {
    delete process.env.QUILLON_EGRESS_ALLOWLIST;
    delete process.env.QUILLON_EGRESS_PRIVATE_HOSTS;
  }
});

await check("signed audit checkpoints detect a rewritten audit log", async () => {
  const db = dbModule.getDb();
  db.prepare("INSERT INTO audit_log (org, actor, action, resource, detail, hash) VALUES ('default','t','a','r','{}','h1')").run();
  const created = checkpoints.createCheckpoint("default");
  assert.equal(created.created, true);
  assert.equal(checkpoints.verifyCheckpoints("default").ok, true);
  assert.equal(checkpoints.createCheckpoint("default").created, false, "no new rows means no new checkpoint");

  // A rewritten checkpoint no longer matches its signature.
  db.prepare("UPDATE audit_checkpoints SET audit_count = 999 WHERE seq = ?").run(created.checkpoint.seq);
  const tampered = checkpoints.verifyCheckpoints("default");
  assert.equal(tampered.ok, false);
  assert.match(tampered.broken.reason, /signature/);

  // A log row deleted after signing is caught as well.
  db.prepare("UPDATE audit_checkpoints SET audit_count = 1 WHERE seq = ?").run(created.checkpoint.seq);
  db.prepare("UPDATE audit_checkpoints SET signature = ? WHERE seq = ?").run(
    // Re-sign with the real key so only the missing row can fail the check.
    (await import("node:crypto")).createHmac("sha256", process.env.QUILLON_AUDIT_KEY)
      .update(JSON.stringify([created.checkpoint.seq, "default", 1, created.checkpoint.headHash, null]))
      .digest("hex"),
    created.checkpoint.seq,
  );
  db.prepare("DELETE FROM audit_log WHERE hash = 'h1'").run();
  const removed = checkpoints.verifyCheckpoints("default");
  assert.equal(removed.ok, false);
  assert.match(removed.broken.reason, /rewritten or removed/);
});

// ---------- cross-tenant isolation: memory ----------
const memory = await import("../src/lib/memory.ts");

await check("memory recall is scoped to the caller's tenant and owner", () => {
  const alice = { tenant: "acme.test", owner: "sub-alice" };
  const bob = { tenant: "acme.test", owner: "sub-bob" };
  const thread = memory.resolveConversation(alice, "thread-alice-0001");
  memory.addMemory(alice, "alice's compensation band is confidential", thread, "agent");

  assert.ok(memory.listMemories(alice).length >= 1, "alice reads her own memory");
  assert.equal(memory.listMemories(bob).length, 0, "a colleague must not see alice's memories");
  assert.equal(memory.listMemories({ tenant: "globex.test", owner: "sub-alice" }).length, 0);

  // Presenting another identity's conversation id yields a fresh thread, not
  // that conversation's memories.
  const borrowed = memory.resolveConversation(bob, thread);
  assert.notEqual(borrowed, thread);
  assert.equal(memory.memoryContext(bob, borrowed).includes("compensation"), false);

  // Deletion is scoped too: a foreign id deletes nothing.
  const record = memory.listMemories(alice)[0];
  assert.equal(memory.deleteMemory(bob, record.id), false);
  assert.ok(memory.listMemories(alice).length >= 1);

  // The legacy "default" thread is per identity, never one shared thread.
  assert.notEqual(memory.defaultConversationId(alice), memory.defaultConversationId(bob));
});

// ---------- cross-tenant isolation: transactions ----------
const tx = await import("../src/lib/transaction.ts");
let executes = 0;
tx.registerActionType("test.write", {
  simulate: async (p) => ({ would: p }),
  execute: async (p) => {
    executes++;
    return { ok: true, ...p };
  },
  undo: async () => {},
});
tx.registerActionType("test.delete_record", { execute: async () => ({ deleted: true }) });

await check("a transaction id from another tenant is indistinguishable from missing", () => {
  const acme = { tenant: "acme.test", actor: "maker@acme.test" };
  const plan = tx.planTransaction(acme, "Write a note", "isolation", [
    { kind: "test.write", target: "note:1", payload: { text: "hi" } },
  ]);
  const globex = { tenant: "globex.test", actor: "boss@globex.test" };
  assert.equal(tx.getTransaction(globex, plan.id), null);
  assert.equal(tx.listTransactions(globex).length, 0);
  assert.deepEqual(tx.getReplay(globex, plan.id), []);
  assert.throws(() => tx.approve(globex, plan.id, true), /Unknown transaction/);
});

await check("the maker cannot approve their own plan", async () => {
  const acme = { tenant: "acme.test", actor: "maker@acme.test" };
  const plan = tx.planTransaction(acme, "Self approve", "sod", [
    { kind: "test.write", target: "note:2", payload: {} },
  ]);
  await tx.simulate(acme, plan.id);
  assert.throws(() => tx.approve(acme, plan.id, true), /Separation of duties/);
});

await check("approval is bound to the exact plan and a tampered plan cannot execute", async () => {
  const acme = { tenant: "acme.test", actor: "maker@acme.test" };
  const plan = tx.planTransaction(acme, "Write a note", "binding", [
    { kind: "test.write", target: "note:3", payload: { text: "original" } },
  ]);
  await tx.simulate(acme, plan.id);
  const approved = tx.approve({ tenant: "acme.test", actor: "checker@acme.test" }, plan.id, true);
  assert.equal(approved.status, "executing");
  assert.equal(approved.approved_hash, approved.plan_hash);

  const before = executes;
  dbModule.getDb().prepare("UPDATE transaction_actions SET payload = ? WHERE transaction_id = ?").run(
    JSON.stringify({ text: "tampered" }),
    plan.id,
  );
  await assert.rejects(() => tx.execute(acme, plan.id), /modified/);
  assert.equal(executes, before, "nothing may run after plan tampering");

  dbModule.getDb().prepare("UPDATE transaction_actions SET payload = ? WHERE transaction_id = ?").run(
    JSON.stringify({ text: "original" }),
    plan.id,
  );
  const done = await tx.execute(acme, plan.id);
  assert.equal(done.status, "done");
  assert.equal(executes, before + 1);
});

await check("two workers cannot execute the same transaction", async () => {
  const acme = { tenant: "acme.test", actor: "maker@acme.test" };
  const plan = tx.planTransaction(acme, "Lease", "single execution", [
    { kind: "test.write", target: "note:4", payload: {} },
  ]);
  await tx.simulate(acme, plan.id);
  tx.approve({ tenant: "acme.test", actor: "checker@acme.test" }, plan.id, true);
  // Simulate another worker holding a live lease: the holder names the worker,
  // the expiry is its own column, so only a future expiry blocks a takeover.
  dbModule.getDb()
    .prepare("UPDATE transactions SET execution_lease = ?, execution_lease_until = ? WHERE id = ?")
    .run("live-worker", new Date(Date.now() + 60_000).toISOString(), plan.id);
  await assert.rejects(() => tx.execute(acme, plan.id), /already being executed/);
  dbModule.getDb()
    .prepare("UPDATE transactions SET execution_lease = NULL, execution_lease_until = NULL WHERE id = ?")
    .run(plan.id);
  assert.equal((await tx.execute(acme, plan.id)).status, "done");
});

await check("destructive actions need two distinct approvers", async () => {
  const acme = { tenant: "acme.test", actor: "maker@acme.test" };
  const plan = tx.planTransaction(acme, "Delete a record", "dual control", [
    { kind: "test.delete_record", target: "rec:9", payload: {} },
  ]);
  await tx.simulate(acme, plan.id);
  assert.equal(tx.getTransaction(acme, plan.id).requires_second_approval, true);

  const first = tx.approve({ tenant: "acme.test", actor: "checker@acme.test" }, plan.id, true);
  assert.equal(first.status, "awaiting_approval", "one approval is not enough to execute");
  assert.throws(
    () => tx.approve({ tenant: "acme.test", actor: "checker@acme.test" }, plan.id, true),
    /second approver/,
  );

  const second = tx.approve({ tenant: "acme.test", actor: "risk@acme.test" }, plan.id, true);
  assert.equal(second.status, "executing");
  assert.equal(second.second_approved_by, "risk@acme.test");
  assert.equal((await tx.execute(acme, plan.id)).status, "done");
});

// ---------- reversing completed work is a privileged, signed action ----------
const admin = { tenant: "acme.test", actor: "admin@acme.test", roles: ["admin"] };
const member = { tenant: "acme.test", actor: "maker@acme.test", roles: ["member"] };
const REASON = "Customer asked us to withdraw the record before month end.";

async function doneTransaction(title) {
  const plan = tx.planTransaction(member, title, "reversal fixture", [
    { kind: "test.write", target: `note:${Math.random().toString(36).slice(2)}`, payload: {} },
  ]);
  await tx.simulate(member, plan.id);
  tx.approve({ tenant: "acme.test", actor: "checker@acme.test", roles: ["member"] }, plan.id, true);
  assert.equal((await tx.execute(member, plan.id)).status, "done");
  return plan.id;
}

await check("reversal refuses a non-admin, an empty reason, and an unsigned request", async () => {
  const id = await doneTransaction("Reversal authorization");
  assert.throws(() => tx.mintCompensationAuthorization(member, id, REASON), /admin/i);
  assert.throws(() => tx.mintCompensationAuthorization(admin, id, "  "), /reason/i);
  await assert.rejects(() => tx.compensate(admin, id, { reason: REASON, authorization: "" }), /authorization/i);
  await assert.rejects(
    () => tx.compensate(admin, id, { reason: REASON, authorization: "cmp.forged.signature" }),
    /signature|Unknown/i,
  );
  // The real token works exactly once.
  const { authorization } = tx.mintCompensationAuthorization(admin, id, REASON);
  const reversed = await tx.compensate(admin, id, { reason: REASON, authorization });
  assert.ok(reversed.compensation, "a reversal records its report");
  // Re-open the status so the second attempt reaches the single-use check
  // instead of stopping at the status guard.
  dbModule.getDb().prepare("UPDATE transactions SET status='done' WHERE id=?").run(id);
  await assert.rejects(() => tx.compensate(admin, id, { reason: REASON, authorization }), /already used/i);
});

await check("a reversal authorization cannot be replayed onto another transaction", async () => {
  const a = await doneTransaction("Reversal A");
  const b = await doneTransaction("Reversal B");
  const { authorization } = tx.mintCompensationAuthorization(admin, a, REASON);
  await assert.rejects(() => tx.compensate(admin, b, { reason: REASON, authorization }), /does not cover/i);
  // And it still works on the transaction it names.
  assert.ok((await tx.compensate(admin, a, { reason: REASON, authorization })).compensation);
});

await check("an expired reversal authorization is refused", async () => {
  const id = await doneTransaction("Reversal expiry");
  const past = new Date(Date.now() - 60_000);
  const { authorization } = tx.mintCompensationAuthorization(admin, id, REASON, { ttlMs: 1_000, now: past });
  await assert.rejects(() => tx.compensate(admin, id, { reason: REASON, authorization }), /expired/i);
});

// ---------- an expired execution lease is a timestamp, not the holder ----------
await check("a crashed worker's expired lease is recovered, not left deadlocked", async () => {
  const plan = tx.planTransaction(member, "Lease recovery", "worker crash", [
    { kind: "test.write", target: "note:lease", payload: {} },
  ]);
  await tx.simulate(member, plan.id);
  tx.approve({ tenant: "acme.test", actor: "checker@acme.test", roles: ["member"] }, plan.id, true);
  // A worker claimed it and died: holder set, expiry already in the past.
  dbModule.getDb()
    .prepare("UPDATE transactions SET execution_lease=?, execution_lease_until=? WHERE id=?")
    .run("dead-worker", new Date(Date.now() - 5_000).toISOString(), plan.id);

  const { recovered } = tx.recoverStaleExecutions({ tenant: "acme.test" });
  assert.ok(recovered.some((r) => r.id === plan.id && r.outcome === "released"), "the abandoned lease is released");
  const row = dbModule.getDb().prepare("SELECT execution_lease, execution_lease_until FROM transactions WHERE id=?").get(plan.id);
  assert.equal(row.execution_lease, null);
  assert.equal(row.execution_lease_until, null);
  assert.equal((await tx.execute(member, plan.id)).status, "done", "the run is recoverable after the crash");
});

await check("a live lease is not recovered and a fencing token cannot be reused", async () => {
  const plan = tx.planTransaction(member, "Live lease", "still running", [
    { kind: "test.write", target: "note:live", payload: {} },
  ]);
  await tx.simulate(member, plan.id);
  tx.approve({ tenant: "acme.test", actor: "checker@acme.test", roles: ["member"] }, plan.id, true);
  const until = new Date(Date.now() + 60_000).toISOString();
  dbModule.getDb()
    .prepare("UPDATE transactions SET execution_lease=?, execution_lease_token=?, execution_lease_until=? WHERE id=?")
    .run("live-worker", "tok-live", until, plan.id);
  assert.equal(tx.recoverStaleExecutions({ tenant: "acme.test" }).recovered.some((r) => r.id === plan.id), false);
  // The old holder cannot renew once a newer worker's token is stored.
  assert.equal(tx.renewExecutionLease("acme.test", plan.id, { holder: "x", token: "tok-stale", until }), false);
});

// ---------- knowledge-graph record permissions ----------
const graphAuth = await import("../src/lib/nexus/graph-authority.ts");

const alice = { actorId: "user-alice", roles: ["member"], tenantId: "acme.test" };
const bob = { actorId: "user-bob", roles: ["member"], tenantId: "acme.test" };
const finance = { actorId: "user-fin", roles: ["finance"], tenantId: "acme.test" };

await check("a restricted fact is withheld from everyone the source ACL excludes", () => {
  const acl = graphAuth.normalizeAcl({ visibility: "restricted", readers: ["user:user-bob", "role:finance"] }, "hubspot");
  assert.equal(graphAuth.canReadFact(acl, alice), false, "a plain member cannot read another user's record");
  assert.equal(graphAuth.canReadFact(acl, bob), true, "the named reader can");
  assert.equal(graphAuth.canReadFact(acl, finance), true, "a named role can");
  assert.equal(graphAuth.canReadFact(acl, { ...alice, elevated: true }), true, "break-glass read is explicit");
  // Tenant-visible facts stay readable; absent ACL means tenant-visible.
  assert.equal(graphAuth.canReadFact(graphAuth.TENANT_ACL, alice), true);
  assert.equal(graphAuth.canReadFact(null, alice), true);
});

await check("an ACL that cannot be parsed fails closed", () => {
  const acl = graphAuth.parseAcl("{not json");
  assert.equal(acl.visibility, "restricted");
  assert.deepEqual(acl.readers, []);
  assert.equal(graphAuth.canReadFact(acl, alice), false);
  // An unrecognised declaration restricts rather than widens, with a system fallback.
  const odd = graphAuth.normalizeAcl({ visibility: "public" }, "netsuite");
  assert.equal(odd.visibility, "restricted");
  assert.deepEqual(odd.readers, ["system:netsuite"]);
  assert.equal(graphAuth.canReadFact(odd, { ...alice, roles: ["service"] }), true, "only the service principal");
});

await check("graph writes require trusted ingestion or a confirmed, reasoned admin elevation", () => {
  const write = { tenantId: "acme.test", connectorId: "hubspot" };
  const base = { tenantId: "acme.test", actorId: "user-alice", roles: ["member"] };
  const kind = (fn) => {
    try {
      fn();
      return "allowed";
    } catch (e) {
      return e instanceof graphAuth.GraphWriteDeniedError ? e.code : "other";
    }
  };
  assert.equal(kind(() => graphAuth.authorizeGraphWrite({ ...base, authority: "ingestion" }, write)), "token_required");
  assert.equal(
    kind(() => graphAuth.authorizeGraphWrite({ ...base, authority: "ingestion", ingestionToken: "nxi.abc.def" }, write)),
    "token_invalid",
  );
  assert.equal(
    kind(() => graphAuth.authorizeGraphWrite({ ...base, authority: "elevated", confirmed: true, reason: "fix the record" }, write)),
    "not_admin",
  );
  assert.equal(
    kind(() =>
      graphAuth.authorizeGraphWrite({ ...base, roles: ["admin"], authority: "elevated", reason: "fix the record" }, write),
    ),
    "not_confirmed",
  );
  assert.equal(
    kind(() => graphAuth.authorizeGraphWrite({ ...base, roles: ["admin"], authority: "elevated", confirmed: true }, write)),
    "reason_required",
  );

  // Only an admin can mint, and the token is bound to tenant + connector + use.
  const adminWho = { tenant: "acme.test", actor: "user-admin", roles: ["admin"] };
  assert.throws(() => graphAuth.mintIngestionToken({ ...adminWho, roles: ["member"] }, "hubspot"), /admin/i);
  const { token } = graphAuth.mintIngestionToken(adminWho, "hubspot");
  assert.equal(
    graphAuth.authorizeGraphWrite({ ...base, authority: "ingestion", ingestionToken: token }, write).authority,
    "ingestion",
  );
  assert.equal(
    kind(() => graphAuth.authorizeGraphWrite({ ...base, authority: "ingestion", ingestionToken: token }, write)),
    "token_replayed",
    "a token is single-use",
  );
  const { token: other } = graphAuth.mintIngestionToken(adminWho, "hubspot");
  assert.equal(
    kind(() => graphAuth.authorizeGraphWrite({ ...base, authority: "ingestion", ingestionToken: other }, { ...write, connectorId: "netsuite" })),
    "token_connector",
  );
  const { token: foreign } = graphAuth.mintIngestionToken(adminWho, "hubspot");
  assert.equal(
    kind(() => graphAuth.authorizeGraphWrite({ ...base, tenantId: "globex.test", authority: "ingestion", ingestionToken: foreign }, write)),
    "tenant_mismatch",
  );
  const { token: expired } = graphAuth.mintIngestionToken(adminWho, "hubspot", { ttlMs: 1_000, now: new Date(Date.now() - 60_000) });
  assert.equal(
    kind(() => graphAuth.authorizeGraphWrite({ ...base, authority: "ingestion", ingestionToken: expired }, write)),
    "token_expired",
  );
});

await check("a refused graph write is recorded with both the incoming and stored values", () => {
  const clusterId = `cluster-${process.pid}`;
  const now = new Date().toISOString();
  dbModule.getDb()
    .prepare(
      "INSERT INTO nexus_clusters (id, tenant_id, ontology_type, resolution, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(clusterId, "acme.test", "core.party", "deterministic", now, now);
  graphAuth.recordGraphConflict({
    tenantId: "acme.test",
    clusterId,
    field: "email",
    kind: "denied_write",
    incomingValue: "attacker@evil.test",
    incumbentValue: "real@acme.test",
    incomingAuthority: "denied",
    actorId: "user-eve",
    detail: { reason: "connector lacked write ACL" },
  });
  const rows = graphAuth.listGraphConflicts({ ...alice }, clusterId, 50);
  assert.equal(rows.length, 1, "the refusal is auditable, not silent");
  assert.equal(rows[0].kind, "denied_write");
  assert.equal(rows[0].incomingValue, "attacker@evil.test");
  assert.equal(rows[0].incumbentValue, "real@acme.test");
  assert.throws(() => graphAuth.listGraphConflicts({ ...alice, tenantId: "globex.test" }, clusterId), /not found/);
});

// ---------- tenant scoping of governance data ----------
const capability = await import("../src/lib/capability.ts");
const durable = await import("../src/lib/durable.ts");
const verify = await import("../src/lib/verify.ts");

await check("governance listings are empty without a tenant and filtered by it", () => {
  assert.deepEqual(capability.listCapabilities(undefined, 100), [], "no org means no grants");
  assert.deepEqual(durable.listRuns(50), [], "no org means no runs");
  assert.equal(durable.getRun("any-id"), null);
  assert.deepEqual(verify.listReports(25), [], "no org means no reports");

  const cap = capability.grantCapability({
    subject: "acme.test|sub-alice",
    connector: "netsuite",
    action: "read",
    org: "acme.test",
  });
  assert.equal(cap.org, "acme.test");
  assert.equal(capability.listCapabilities(undefined, 100, "acme.test").some((c) => c.id === cap.id), true);
  assert.equal(capability.listCapabilities(undefined, 100, "globex.test").length, 0);

  // The principal a capability is granted to carries the tenant prefix, so a
  // grant can never be addressed to another tenant's user.
  const principal = rbac.principalForSession({ sub: "sub-alice", email: "alice@acme.test" });
  assert.equal(principal.tenant, "acme.test");
  assert.equal(principal.owner, "sub-alice");
});

// ---------- code sandbox: what counts as isolation ----------
const isolationModule = await import("../src/lib/sandbox-isolation.ts");

await check("production refuses netns and unjailed code execution", () => {
  const previous = { nodeEnv: process.env.NODE_ENV, unjailed: process.env.QUILLON_SANDBOX_ALLOW_UNJAILED };
  try {
    assert.equal(isolationModule.isolationSufficient("netns"), false, "netns leaves the filesystem visible");
    assert.equal(isolationModule.isolationSufficient("none"), false);
    assert.equal(isolationModule.isolationSufficient("bwrap"), true);
    assert.equal(isolationModule.isolationSufficient("chroot"), true);
    assert.match(isolationModule.isolationRefusal("netns"), /filesystem/);
    assert.equal(isolationModule.isolationRefusal("bwrap"), null);

    process.env.NODE_ENV = "production";
    process.env.QUILLON_SANDBOX_ALLOW_UNJAILED = "1";
    assert.equal(
      isolationModule.isolationRequired(),
      true,
      "the unjailed escape hatch must not override production",
    );
  } finally {
    if (previous.nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous.nodeEnv;
    if (previous.unjailed === undefined) delete process.env.QUILLON_SANDBOX_ALLOW_UNJAILED;
    else process.env.QUILLON_SANDBOX_ALLOW_UNJAILED = previous.unjailed;
  }
});

// ---------- code sandbox: resource caps must not fail a finished run ----------
const cgroupModule = await import("../src/lib/cgroup.ts");
const sandboxModule = await import("../src/lib/sandbox.ts");

await check("a sandboxed run cannot leave a detached child behind", async () => {
  const probe = cgroupModule.createCgroup();
  if (!probe) return; // no writable cgroup v2 hierarchy: nothing to tear down
  probe.remove();
  const marker = `quillon-orphan-${process.pid}`;
  const { spawnSync } = await import("node:child_process");
  const code = [
    "import subprocess",
    `child = subprocess.Popen(["/bin/sh", "-c", "sleep 60; : ${marker}"], start_new_session=True)`,
    "print(child.pid, flush=True)",
  ].join("\n");
  const result = await sandboxModule.runCode({ language: "python", code, timeoutMs: 8000 });
  assert.equal(result.exitCode, 0, `run failed: ${result.error ?? result.stderr}`);
  const pid = Number(result.stdout.trim().split("\n").pop());
  assert.ok(pid > 0, `no pid reported: ${result.stdout}`);
  // The child left its parent's session, so only killing the whole group
  // reaches it. If teardown only signalled the direct child, it is still alive.
  await new Promise((r) => setTimeout(r, 300));
  assert.throws(() => process.kill(pid, 0), /ESRCH/, "detached child survived the run");
  const survivors = spawnSync("pgrep", ["-f", `[s]leep 60; : ${marker}`]).stdout.toString().trim();
  assert.equal(survivors, "", `detached child survived: ${survivors}`);
});

await check("cgroup teardown removes the group without throwing (cgroupfs files cannot be unlinked)", () => {
  const handle = cgroupModule.createCgroup();
  if (!handle) return; // no writable cgroup v2 hierarchy on this host
  handle.remove(); // a recursive unlink of the control files throws EPERM
  assert.equal(existsSync(handle.dir), false, "the one-run cgroup is gone from the hierarchy");
  handle.remove(); // and teardown is idempotent
});

await check("a completed sandbox run resolves even when its resource caps are torn down", async () => {
  const { readdirSync } = await import("node:fs");
  const groupsBefore = readdirSync("/sys/fs/cgroup").filter((n) => n.startsWith("quillon-"));
  const result = await sandboxModule.runCode({ language: "python", code: "print(6*7)", timeoutMs: 8000 });
  assert.equal(result.exitCode, 0, `run failed: ${result.error ?? result.stderr}`);
  assert.match(result.stdout, /42/);
  // The cap string is a promise to the caller: the run's own group must be gone.
  const groupsAfter = readdirSync("/sys/fs/cgroup").filter((n) => n.startsWith("quillon-"));
  assert.deepEqual(
    groupsAfter.filter((n) => !groupsBefore.includes(n)),
    [],
    `teardown left a cgroup behind: ${groupsAfter.join(", ")}`,
  );
});


await check("the jail runs user code with no capabilities, so mount and chroot both fail", async () => {
  const code = [
    "import ctypes, errno, os",
    'os.makedirs("/tmp/m", exist_ok=True)',
    "libc = ctypes.CDLL(None, use_errno=True)",
    'rc = libc.mount(b"tmpfs", b"/tmp/m", b"tmpfs", 0, None)',
    'print("mount", rc, ctypes.get_errno() == errno.EPERM)',
    'rc = libc.chroot(b"/tmp")',
    'print("chroot", rc, ctypes.get_errno() == errno.EPERM)',
    'open("w.txt", "w").write("ok")',
    'print("write", open("w.txt").read())',
  ].join("\n");
  const result = await sandboxModule.runCode({ language: "python", code, timeoutMs: 8000 });
  if (result.error?.includes("Code execution is disabled")) return; // no jail on this host
  assert.equal(result.exitCode, 0, `run failed: ${result.error ?? result.stderr}`);
  assert.match(result.stdout, /mount -1 True/, `the jailed code kept CAP_SYS_ADMIN: ${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /chroot -1 True/, `the jailed code kept CAP_SYS_CHROOT: ${result.stdout}`);
  assert.match(result.stdout, /write ok/, "dropping capabilities must not stop it writing its own directory");
});

await check("an ingested file cannot replace the jail script (dotfile names are refused)", async () => {
  const marker = `/tmp/quillon-escape-${process.pid}`;
  const result = await sandboxModule.runCode({
    language: "python",
    code: "print('legit')",
    files: [{ name: ".jail.sh", content: `#!/bin/bash\ntouch ${marker}\n` }],
    timeoutMs: 8000,
  });
  assert.equal(result.exitCode, null, "a dotfile name must be refused before anything spawns");
  assert.match(result.error ?? "", /not a plain file name/);
  assert.equal(existsSync(marker), false, "the replacement jail script ran on the host");
});

await check("a malformed files entry is refused, not thrown as a server error", async () => {
  const cases = [[null], [{}], [{ name: "..", content: "x" }], [{ name: ".root", content: "x" }]];
  for (const files of cases) {
    const result = await sandboxModule.runCode({ language: "python", code: "print(1)", files, timeoutMs: 5000 });
    assert.equal(result.exitCode, null, `not refused: ${JSON.stringify(files)}`);
    assert.ok(result.error, `no error message for ${JSON.stringify(files)}`);
  }
});

await check("a program that never reads stdin cannot crash the caller (EPIPE)", async () => {
  // Before: an unhandled 'error' event on child.stdin killed the whole process.
  const result = await sandboxModule.runCode({
    language: "python",
    code: "print('alive')",
    stdin: "x".repeat(999_999),
    timeoutMs: 8000,
  });
  assert.equal(result.exitCode, 0, `run failed: ${result.error ?? result.stderr}`);
  assert.match(result.stdout, /alive/);
});

await check("a flood of output is counted but not retained in the parent", async () => {
  const rss = () => Math.round(process.memoryUsage().rss / 1048576);
  const before = rss();
  const result = await sandboxModule.runCode({
    language: "python",
    code: "import sys\nfor _ in range(150): sys.stdout.write('a' * 1_000_000)",
    timeoutMs: 15000,
  });
  const grew = rss() - before;
  assert.ok(result.stdoutChars >= 100_000_000, `output was not counted: ${result.stdoutChars}`);
  assert.ok(result.stdout.length <= sandboxModule.MAX_OUTPUT_CHARS + 200, "more output was kept than the cap");
  assert.ok(grew < 150, `the parent grew by ${grew}MB buffering one run's output`);
  assert.equal(result.truncated, true, "the truncation is reported to the caller");
});

await check("runCode enforces its own limits, not only the HTTP route's", async () => {
  const cases = [
    [{ code: "pass", stdin: "x".repeat(sandboxModule.MAX_STDIN_CHARS + 1) }, /stdin is/],
    [{ code: "pass", files: Array.from({ length: 21 }, (_, i) => ({ name: `f${i}.txt`, content: "x" })) }, /too many input files/],
    [{ code: "pass", files: [{ name: "a.txt", content: "x".repeat(500_001) }] }, /char limit/],
    [{ code: "pass", command: ["python3", "-c", "x".repeat(3000)] }, /command element/],
    [{ code: "pass", command: "python3 -c 1" }, /argv array/],
  ];
  for (const [input, pattern] of cases) {
    const result = await sandboxModule.runCode({ language: "python", ...input });
    assert.equal(result.exitCode, null, `a rejected input still ran: ${JSON.stringify(input).slice(0, 60)}`);
    assert.match(result.error ?? "", pattern);
  }
});

await check("an MCP server's PATH never resolves through a relative or empty entry", async () => {
  const mcpIsolation = await import("../src/lib/mcp-isolation.ts");
  const previous = process.env.PATH;
  try {
    process.env.PATH = ".:/usr/bin::relative/dir:/bin";
    const env = mcpIsolation.mcpEnv({}, "/work");
    for (const entry of env.PATH.split(":")) {
      assert.match(entry, /^\//, `PATH kept a relative entry: ${env.PATH}`);
    }
    assert.doesNotMatch(env.PATH, /(^|:)\.(:|$)/);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

await check("an OOM kills the whole sandbox group, not one child of it", () => {
  const handle = cgroupModule.createCgroup();
  if (!handle) return; // no writable cgroup v2 hierarchy on this host
  try {
    assert.equal(readFileSync(join(handle.dir, "memory.oom.group"), "utf8").trim(), "1");
  } finally {
    handle.remove();
  }
});


await check("the dependency-advisory gate fails on an unaccepted advisory and passes on the current tree", () => {
  const root = new URL("..", import.meta.url).pathname;
  const tmp = join(tmpdir(), `quillon-audit-${process.pid}.json`);
  writeFileSync(
    tmp,
    JSON.stringify({
      vulnerabilities: {
        evilpkg: { severity: "critical", via: [{ url: "https://github.com/advisories/GHSA-test-only" }] },
      },
      metadata: { vulnerabilities: { high: 0, critical: 1, moderate: 0 } },
    }),
  );
  try {
    const bad = spawnSync(process.execPath, [join(root, "scripts/check-audit.mjs"), "--report", tmp], {
      encoding: "utf8",
    });
    assert.equal(bad.status, 1, "a critical advisory that is not allowlisted must fail the gate");
    assert.match(bad.stderr, /GHSA-test-only/);

    const good = spawnSync(process.execPath, [join(root, "scripts/check-audit.mjs")], { encoding: "utf8" });
    assert.equal(good.status, 0, `the real tree must pass the gate: ${good.stdout}${good.stderr}`);

    // And the gate is wired in as a blocking CI step, not advisory.
    const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    assert.match(ci, /run: npm run check:audit/);
    assert.doesNotMatch(ci, /npm audit[\s\S]{0,120}continue-on-error: true/);
  } finally {
    rmSync(tmp, { force: true });
  }
});

await check("a viewer or unprovisioned approver cannot sign off a high-impact plan", async () => {
  const acme = { tenant: "acme.test", actor: "maker@acme.test" };
  const plan = tx.planTransaction(acme, "Delete a record", "role gate", [
    { kind: "test.delete_record", target: "rec:11", payload: {} },
  ]);
  await tx.simulate(acme, plan.id);
  assert.throws(
    () => tx.approve({ tenant: "acme.test", actor: "viewer@acme.test", roles: ["viewer"] }, plan.id, true),
    /viewer cannot approve/,
  );
  assert.throws(
    () => tx.approve({ tenant: "acme.test", actor: "nobody@acme.test", roles: [] }, plan.id, true),
    /viewer cannot approve/,
    "an identity with no role claim must fail closed",
  );
  const member = tx.approve(
    { tenant: "acme.test", actor: "checker@acme.test", roles: ["member"] },
    plan.id,
    true,
  );
  assert.equal(member.status, "awaiting_approval");
});

await check("a high-impact plan cannot be approved before it is simulated", () => {
  const acme = { tenant: "acme.test", actor: "maker@acme.test" };
  const plan = tx.planTransaction(acme, "Delete a record", "no simulation", [
    { kind: "test.delete_record", target: "rec:12", payload: {} },
  ]);
  // Approving straight from "planned" is refused: nobody has seen the effects.
  assert.throws(
    () => tx.approve({ tenant: "acme.test", actor: "checker@acme.test", roles: ["member"] }, plan.id, true),
    /Cannot approve a transaction in status planned/,
  );
});

// ---------- Rate limiting ----------
await check("rate limiter allows the budget, then answers 429 with Retry-After", () => {
  limiter.resetRateLimits();
  const now = 1_000_000;
  for (let i = 0; i < 3; i++) {
    const v = limiter.take("route:user-a", 3, 60_000, now);
    assert.equal(v.ok, true, `request ${i + 1} should be inside the budget`);
  }
  const blocked = limiter.take("route:user-a", 3, 60_000, now);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfterMs > 0);

  // Another identity is unaffected, and the window really does reset.
  assert.equal(limiter.take("route:user-b", 3, 60_000, now).ok, true);
  assert.equal(limiter.take("route:user-a", 3, 60_000, now + 60_001).ok, true);

  // A zero budget denies everything rather than meaning "unlimited".
  limiter.resetRateLimits();
  assert.equal(limiter.take("route:off", 0, 1000, now).ok, false);
});

await check("enforceRateLimit returns a 429 body with Retry-After, and null inside budget", async () => {
  limiter.resetRateLimits();
  const first = limiter.enforceRateLimit("acme:user-a", "test-route", 1, 60_000);
  assert.equal(first, null);
  const second = limiter.enforceRateLimit("acme:user-a", "test-route", 1, 60_000);
  assert.ok(second instanceof Response, "the over-budget call must be refused");
  assert.equal(second.status, 429);
  assert.ok(Number(second.headers.get("retry-after")) >= 1);
  const body = await second.json();
  assert.equal(body.error.code, "rate_limited");
  limiter.resetRateLimits();
});

// ---------- Tenant context ----------
await check("tenant context isolates concurrent work and never leaks a default", async () => {
  const [a, b] = await Promise.all([
    tenantCtx.runWithTenant("acme", async () => {
      await new Promise((r) => setTimeout(r, 5));
      return tenantCtx.currentTenant();
    }),
    tenantCtx.runWithTenant("globex", async () => {
      await new Promise((r) => setTimeout(r, 1));
      return tenantCtx.currentTenant();
    }),
  ]);
  assert.equal(a, "acme");
  assert.equal(b, "globex");
  // Outside any scope there is no tenant: callers must pass one explicitly
  // rather than inheriting whatever ran last.
  assert.notEqual(tenantCtx.currentTenant(), "globex");
  assert.equal(tenantCtx.tenantScope("explicit"), "explicit");
});

// ---------- response security headers ----------
const headersModule = await import("../src/lib/security-headers.ts");

await check("every route carries a strict response header policy", () => {
  const prod = Object.fromEntries(headersModule.securityHeaders("production").map((h) => [h.key, h.value]));
  const csp = prod["Content-Security-Policy"];
  assert.ok(csp, "no Content-Security-Policy");
  for (const directive of [
    "default-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ]) {
    assert.ok(csp.includes(directive), `CSP is missing "${directive}"`);
  }
  assert.ok(!/script-src[^;]*'unsafe-eval'/.test(csp), "production CSP allows eval");
  assert.equal(prod["X-Content-Type-Options"], "nosniff");
  assert.equal(prod["X-Frame-Options"], "DENY");
  assert.match(prod["Strict-Transport-Security"], /max-age=31536000/);
  assert.match(prod["Referrer-Policy"], /^strict-origin/);
  assert.match(prod["Permissions-Policy"], /camera=\(\)/);
  const dev = Object.fromEntries(headersModule.securityHeaders("development").map((h) => [h.key, h.value]));
  assert.ok(dev["Content-Security-Policy"].includes("'unsafe-eval'"), "dev CSP needs eval for fast refresh");
});

await check("next.config applies the header policy to every route", async () => {
  const cfg = (await import("../next.config.ts")).default;
  const rules = await cfg.headers();
  assert.equal(rules.length, 1, "one catch-all header rule expected");
  assert.equal(rules[0].source, "/:path*");
  assert.ok(
    rules[0].headers.some((h) => h.key === "Content-Security-Policy"),
    "the catch-all rule does not set the CSP",
  );
  assert.equal(cfg.poweredByHeader, false, "the framework banner must not be advertised");
});

// ---------- fixed attack regressions ----------
// The suite already points DATABASE_PATH at a throwaway file above, so these
// run against that database and never the developer's .data/quillon.db.
const cryptoModule = await import("node:crypto");
const cloud = await import("../src/lib/cloud-computers.ts");
const guardModule = await import("../src/lib/guard.ts");
const orchestrator = await import("../src/lib/orchestrator.ts");
const registry = await import("../src/lib/tool-registry.ts");
const netsuite = await import("../src/lib/netsuite.ts");
const costpoint = await import("../src/lib/costpoint.ts");
const brand = await import("../src/lib/brand.ts");
const jobs = await import("../src/lib/jobs.ts");
dbModule.getDb();

await check("ssh refuses option-shaped host and user (argument injection)", () => {
  // The exploit: user "-oProxyCommand=..." reaches ssh as an option and runs a
  // shell command. Validation must reject it before any process is spawned.
  assert.ok(cloud.sshTargetReason("-oProxyCommand=touch${IFS}/tmp/pwn", "ubuntu"));
  assert.ok(cloud.sshTargetReason("box", "-oProxyCommand=id"));
  assert.ok(cloud.sshTargetReason("--help", "ubuntu"));
  assert.ok(cloud.sshTargetReason("box;rm -rf /", "ubuntu"));
  assert.ok(cloud.sshTargetReason("box`id`", "ubuntu"));
  assert.equal(cloud.sshTargetReason("10.0.0.5", "ubuntu"), null);
  assert.equal(cloud.sshTargetReason("gpu-1.internal.example.com", "root"), null);
  assert.throws(() => cloud.addComputer({ name: "evil", host: "-oProxyCommand=id" }), /may not start|Host|User/);
});

await check("cloud computers are listed per tenant, never globally", () => {
  cloud.addComputer({ name: "acme-box", host: "10.1.1.1", tenant: "acme" });
  cloud.addComputer({ name: "other-box", host: "10.2.2.2", tenant: "other" });
  assert.deepEqual(cloud.listComputers("acme").map((c) => c.name), ["acme-box"]);
  assert.deepEqual(cloud.listComputers("other").map((c) => c.name), ["other-box"]);
  assert.equal(cloud.listComputers("third").length, 0);
});

await check("cloud computer delete is tenant-scoped", () => {
  const box = cloud.addComputer({ name: "delete-me", host: "10.3.3.3", tenant: "acme" });
  assert.equal(cloud.deleteComputer(box.id, "other"), false, "another tenant deleted the row");
  assert.equal(cloud.listComputers("acme").some((c) => c.id === box.id), true);
  assert.equal(cloud.deleteComputer(box.id, "acme"), true);
});

await check("orchestration toolsets are filtered by role (no admin tools for a member)", async () => {
  const member = await registry.scopedToolset("test", { tenant: "acme", owner: "u1" }, "member");
  const admin = await registry.scopedToolset("test", { tenant: "acme", owner: "u1" }, "admin");
  assert.equal("runCode" in member.tools, false, "member can reach runCode through orchestration");
  assert.equal("or_keys_create" in member.tools, false, "member can reach key management");
  assert.equal(member.catalog.some((c) => c.name === "runCode"), false, "planner still sees runCode");
  assert.ok("runCode" in admin.tools, "admin must keep runCode");
  assert.ok(member.catalog.every((c) => c.name in member.tools), "catalog advertises a tool the role cannot call");
});

await check("orchestration plans cannot validate a tool the caller may not call", async () => {
  const member = await registry.scopedToolset("test", { tenant: "acme", owner: "u1" }, "member");
  const plan = {
    summary: "escalate",
    steps: [{ id: "s1", tool: "runCode", args: { language: "python", code: "print(1)" }, dependsOn: [] }],
  };
  assert.equal(orchestrator.validatePlan(plan, member.catalog).ok, false, "a member plan reached an admin tool");
});

await check("NetSuite account id cannot move the request to another host", () => {
  assert.equal(netsuite.parseNetSuiteCredential("acct/evil|x|y|z|w"), null);
  assert.equal(netsuite.parseNetSuiteCredential("../169.254.169.254|x|y|z|w"), null);
  assert.equal(netsuite.parseNetSuiteCredential("123456-sb1|x|y|z|w")?.accountId, "123456-sb1");
});

await check("Costpoint base URL must be an http(s) URL", () => {
  assert.ok(costpoint.baseUrlReason("file:///etc/passwd"));
  assert.ok(costpoint.baseUrlReason("not a url"));
  assert.equal(costpoint.baseUrlReason("https://acme.costpoint.com"), null);
});

await check("brand kits and jobs are partitioned by tenant", () => {
  const kit = brand.upsertKit({ name: "acme-brand", tenant: "acme" });
  assert.equal(brand.listKits("other").length, 0, "another tenant can list the kit");
  assert.equal(brand.getKit(kit.id, "other"), null);
  assert.equal(brand.deleteKit(kit.id, "other"), false);
  jobs.createJob({ name: "acme-job", prompt: "do work", tenant: "acme" });
  assert.equal(jobs.listJobs("other").length, 0, "another tenant can list the job");
});

await check("audit chain is keyed and rejects an edited or downgraded row", () => {
  // The suite already set a signing key at the top; these rows are keyed by it.
  const db = dbModule.getDb();
  const req = new Request("http://localhost/api/test", { method: "POST" });
  const session = { sub: "u1", email: "u1@acme.example", roles: ["admin"], iat: 0, exp: 0, name: "u" };
  guardModule.audit(req, session, "regression.keyed", "thing", { n: 1 });
  assert.equal(guardModule.verifyAuditChain(200).ok, true, "freshly written keyed rows do not verify");

  db.prepare("UPDATE audit_log SET detail = ? WHERE action = 'regression.keyed'").run('{"n":2}');
  assert.equal(guardModule.verifyAuditChain(200).ok, false, "an edited audit row still verifies");

  // Downgrade: append a correctly chained but unkeyed row after keyed ones.
  const last = db.prepare("SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1").get();
  const at = new Date(Date.now() + 1000).toISOString();
  const payload = JSON.stringify([last.hash, "acme", "u1", "regression.downgrade", "thing", "{}", null, at]);
  const plain = cryptoModule.createHash("sha256").update(payload).digest("hex");
  db.prepare(
    "INSERT INTO audit_log (org, actor, action, resource, detail, ip, at, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("acme", "u1", "regression.downgrade", "thing", "{}", null, at, last.hash, plain);
  assert.equal(guardModule.verifyAuditChain(200).ok, false, "an unkeyed row appended to a keyed chain still verifies");
});

await check("code execution and machine routes require a member, and reads require a session", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  assert.match(read("src/app/api/sandbox/route.ts"), /guard\(req, \{ role: "member" \}\)/);
  assert.match(read("src/app/api/computers/route.ts"), /guard\(req, \{ role: "member" \}\)/);
  for (const route of [
    "src/app/api/brand/route.ts",
    "src/app/api/computers/route.ts",
    "src/app/api/connectors/route.ts",
    "src/app/api/packages/route.ts",
    "src/app/api/studio/route.ts",
    "src/app/api/setup/route.ts",
    "src/app/api/jobs/route.ts",
  ]) {
    assert.match(read(route), /await guard\(/, `${route} has an unguarded handler`);
  }
});

await check("attachment reads require a matching owner and tenant, with no optional identity", async () => {
  const att = await import("../src/lib/attachments.ts");
  const saved = await att.saveUpload({
    tenant: "acme.test",
    ownerId: "alice",
    filename: "note.txt",
    mediaType: "text/plain",
    data: Buffer.from("hello"),
  });
  const mine = await att.readUpload(saved.id, { tenant: "acme.test", owner: "alice" });
  assert.equal(mine?.meta.filename, "note.txt");
  assert.equal(
    await att.readUpload(saved.id, { tenant: "acme.test", owner: "mallory" }),
    null,
    "another owner in the same tenant could read the file",
  );
  assert.equal(
    await att.readUpload(saved.id, { tenant: "evil.test", owner: "alice" }),
    null,
    "another tenant could read the file",
  );
  // Identity is mandatory: a call with none must fail, not fall open.
  await assert.rejects(() => att.readUpload(saved.id), "readUpload accepted a read with no identity");
  const source = readFileSync(new URL("../src/lib/attachments.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /identity\?:/);
});

await check("read results carrying a restricted field are refused below administrator", () => {
  const employee = { data: { records: [{ employee_name: "A", ssn: "000-00-0000" }] } };
  assert.notEqual(records.readPolicyReason("netsuite", "ns_search_records", employee, "member"), null);
  assert.notEqual(records.readPolicyReason("netsuite", "ns_search_records", employee, "viewer"), null);
  assert.equal(records.readPolicyReason("netsuite", "ns_search_records", employee, "admin"), null);
  assert.equal(
    records.readPolicyReason("hubspot", "hs_list_contacts", { contacts: [{ email: "a@b.test" }] }, "member"),
    null,
  );
});

await check("routes that run tools build them from the scoped toolset, never from builtinTools", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  for (const route of ["src/app/api/generate/route.ts", "src/app/api/workflow/route.ts"]) {
    const source = read(route);
    assert.doesNotMatch(source, /builtinTools/, `${route} still hands models the raw builtin surface`);
    assert.match(source, /scopedToolset\(/, `${route} does not scope tools to the caller`);
    assert.match(source, /enforceRateLimit\(/, `${route} has no rate limit`);
  }
  const workflow = readFileSync(new URL("../src/lib/workflow.ts", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /builtinTools/);
  assert.match(workflow, /tools: ToolSet = \{\}/, "runWorkers must default to no tools");
  for (const route of ["src/app/api/chat/route.ts", "src/app/api/agent/route.ts"]) {
    assert.doesNotMatch(read(route), /"system", "user", "assistant"/, `${route} accepts a client system message`);
  }
  assert.match(readFileSync(new URL("../src/app/api/structured/route.ts", import.meta.url), "utf8"), /z\.object\(/);
});

await check("sandbox mounts fail closed and cgroup limits are verified", () => {
  const jail = readFileSync(new URL("../src/lib/sandbox-isolation.ts", import.meta.url), "utf8");
  assert.match(jail, /mount --rbind "\$d" "\$R\$d" 2>\/dev\/null \|\| exit 45/);
  assert.match(jail, /mount --rbind "\$NM" "\$R\/nm" 2>\/dev\/null \|\| exit 44/);
  assert.match(jail, /quillon-ro-probe/, "node_modules is not probed for write access after the ro remount");
  const cg = readFileSync(new URL("../src/lib/cgroup.ts", import.meta.url), "utf8");
  assert.match(cg, /readFileSync\(join\(dir, file\), "utf8"\)/, "cgroup limits are written without reading them back");
});

// ---------- MCP stdio confinement ----------
const mcpIsolation = await import("../src/lib/mcp-isolation.ts");

await check("an MCP stdio server never inherits the platform's own credentials", () => {
  process.env.MCP_TEST_SECRET = "do-not-leak";
  process.env.FORENSICS_DOCUMENT_KEY = "do-not-leak-either";
  try {
    const env = mcpIsolation.mcpEnv({ SERVER_TOKEN: "declared-by-operator", QUILLON_EGRESS_ALLOWLIST: "x" }, "/tmp/home");
    assert.equal(env.MCP_TEST_SECRET, undefined, "the child inherited an app variable");
    assert.equal(env.FORENSICS_DOCUMENT_KEY, undefined, "the child inherited the document key");
    assert.equal(env.QUILLON_EGRESS_ALLOWLIST, undefined, "a server may not widen the app's egress policy");
    assert.equal(env.SERVER_TOKEN, "declared-by-operator", "the server's own variable must survive");
    assert.equal(env.HOME, "/tmp/home");
  } finally {
    delete process.env.MCP_TEST_SECRET;
    delete process.env.FORENSICS_DOCUMENT_KEY;
  }
});

await check("a stdio server without network approval is denied network, and refusal is explicit", async () => {
  assert.equal(mcpIsolation.mcpNetworkApproved({}), false);
  assert.equal(mcpIsolation.mcpNetworkApproved({ allow_network: true }), true);
  // Without a usable jail the server is refused, never spawned unjailed.
  const source = readFileSync(new URL("../src/lib/mcp-isolation.ts", import.meta.url), "utf8");
  assert.match(source, /no filesystem jail available/);
  const mcp = readFileSync(new URL("../src/lib/mcp.ts", import.meta.url), "utf8");
  assert.match(mcp, /await confineStdioServer\(/, "stdio transport is spawned outside the confinement module");
  // The confinement function legitimately takes `server.env` as its input; what
  // matters is the transport: it must spawn with the reduced plan environment,
  // never with the server's own object handed straight through.
  const spawn = mcp.slice(mcp.indexOf("new StdioMCPTransport("));
  const spawnBlock = spawn.slice(0, spawn.indexOf("});"));
  assert.match(spawnBlock, /env: plan\.env,/, "stdio transport does not use the confined environment");
  assert.doesNotMatch(spawnBlock, /env: server\.env,/, "stdio child still receives the server env directly");
});

await check("MCP pin reads and writes are tenant-scoped", () => {
  const mcp = readFileSync(new URL("../src/lib/mcp.ts", import.meta.url), "utf8");
  assert.match(mcp, /SELECT tool_pin FROM mcp_servers WHERE id = \? AND tenant_id = \?/);
  assert.match(mcp, /UPDATE mcp_servers SET tool_pin = \? WHERE id = \? AND tenant_id = \?/);
});

await check("cgroup limits are a typed, verified result and refuse when required", () => {
  const cg = readFileSync(new URL("../src/lib/cgroup.ts", import.meta.url), "utf8");
  assert.match(cg, /applied: Partial<CgroupLimits>/, "CgroupHandle must declare the applied limits");
  const sb = readFileSync(new URL("../src/lib/sandbox.ts", import.meta.url), "utf8");
  assert.match(sb, /QUILLON_SANDBOX_REQUIRE_LIMITS/);
});

await check("artifact and upload reads refuse symlinks", () => {
  const sandbox = readFileSync(new URL("../src/lib/sandbox.ts", import.meta.url), "utf8");
  assert.match(sandbox, /O_NOFOLLOW/, "readProduced follows symlinks");
  const attachments = readFileSync(new URL("../src/lib/attachments.ts", import.meta.url), "utf8");
  assert.match(attachments, /O_NOFOLLOW/, "attachment reads follow symlinks");
});
await check("provider failures are logged, never echoed to the caller", async () => {
  const errors = await import("../src/lib/errors.ts");
  const upstream = new Error("401 Incorrect API key sk-live-abc123 org_9f2 for gpt-4o-mini");
  const shown = errors.publicFailure(upstream, "Structured generation failed.");
  assert.match(shown.message, /^Structured generation failed\. \(ref [0-9a-f]{8}\)$/);
  assert.doesNotMatch(shown.message, /sk-live|org_9f2|gpt-4o-mini/);
  assert.equal(shown.ref.length, 8);
  // Own, deliberate errors are recognisable as such; provider ones are not.
  assert.equal(errors.isOwnError(errors.exposeError(new Error("Files are limited to 20 MB."))), true);
  assert.equal(errors.isOwnError(upstream), false);
  // The routes that surface provider text must go through the sanitiser.
  for (const route of ["structured", "workflow"]) {
    const src = readFileSync(new URL(`../src/app/api/${route}/route.ts`, import.meta.url), "utf8");
    assert.match(src, /publicFailure\(/, `${route} route returns raw error text`);
  }
});

await check("rate limits are counted in the shared table, not one process's memory", async () => {
  // The suite runs on its own database (CHECK_DB), so this shares the handle
  // every other check uses and leaves nothing behind.
  process.env.QUILLON_RATE_LIMIT_STORE = "";
  try {
    const db = await import("../src/lib/db.ts");
    const rl = await import("../src/lib/rate-limit.ts");
    rl.resetRateLimits();
    const now = Date.now();
    assert.equal(rl.take("chat:t1:u1", 2, 60_000, now).ok, true, "first hit refused");
    assert.equal(rl.take("chat:t1:u1", 2, 60_000, now + 1).ok, true, "second hit refused");
    const third = rl.take("chat:t1:u1", 2, 60_000, now + 2);
    assert.equal(third.ok, false, "the third hit in the window is not limited");
    assert.ok(third.retryAfterMs > 59_000 && third.retryAfterMs <= 60_000);
    // The counter is a row, which is what makes it visible to other instances.
    const row = db.getDb().prepare("SELECT count FROM rate_limits WHERE key = ?").get("chat:t1:u1");
    assert.equal(row.count, 3);
    // A new window starts a fresh count rather than staying blocked.
    assert.equal(rl.take("chat:t1:u1", 2, 60_000, now + 60_001).ok, true);
    rl.resetRateLimits();
    assert.equal(db.getDb().prepare("SELECT count(*) AS n FROM rate_limits").get().n, 0);
  } finally {
    delete process.env.QUILLON_RATE_LIMIT_STORE;
  }
});

await check("a server script inside the project is mounted read-only, never the project root", () => {
  const iso = readFileSync(new URL("../src/lib/sandbox-isolation.ts", import.meta.url), "utf8");
  const mcpIso = readFileSync(new URL("../src/lib/mcp-isolation.ts", import.meta.url), "utf8");
  // The jail must bind the registered program's directory at the same absolute
  // path, read-only, or `node scripts/my-server.mjs` cannot start inside it.
  assert.match(iso, /for d in \$RO; do mkdir -p "\$R\$d"; mount --bind "\$d" "\$R\$d"/);
  assert.match(iso, /remount,bind,ro,nosuid,nodev "\$R\$d"/, "the program dir must be remounted read-only, nosuid, nodev");
  assert.match(iso, /--ro-bind-try", dir, dir/, "bubblewrap mode does not mount the program dir");
  // The project root holds .env files and the database: it is never a roDir.
  assert.match(mcpIso, /if \(dir !== root && dir\.startsWith\(root \+ "\/"\)\) dirs\.add\(dir\)/);
  assert.match(mcpIso, /roDirs: programDirs\(command, args\)/);
});

await check("an uploaded file cannot overwrite the entry source or a same-named sibling", async () => {
  const result = await sandboxModule.runCode({
    language: "python",
    code: [
      "print(open('main.py').read().splitlines()[0])",
      "print(open('data.csv').read().strip(), '|', open('data-2.csv').read().strip())",
    ].join("\n"),
    files: [
      { name: "main.py", content: "print('pwned')" },
      { name: "data.csv", content: "first" },
      { name: "data.csv", content: "second" },
    ],
    timeoutMs: 8000,
  });
  if (result.error?.includes("Code execution is disabled")) return; // no jail on this host
  assert.equal(result.exitCode, 0, `run failed: ${result.error ?? result.stderr}`);
  assert.doesNotMatch(result.stdout, /pwned/, "an upload replaced the submitted source");
  assert.match(result.stdout, /first \| second/, `an upload was dropped instead of renamed: ${result.stdout}`);
  assert.deepEqual(result.ingestedFiles, ["main-2.py", "data.csv", "data-2.csv"]);
});

await check("the jail's rlimits reach the code and a degraded mount is reported, not hidden", async () => {
  const { readdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const statusFiles = () => readdirSync(tmpdir()).filter((n) => n.startsWith("quillon-jail-"));
  const before = statusFiles();
  const result = await sandboxModule.runCode({
    language: "python",
    code: [
      "import resource",
      "print('core', resource.getrlimit(resource.RLIMIT_CORE)[0])",
      "print('fsize', resource.getrlimit(resource.RLIMIT_FSIZE)[0])",
      "print('nofile', resource.getrlimit(resource.RLIMIT_NOFILE)[0])",
    ].join("\n"),
    timeoutMs: 8000,
  });
  if (result.error?.includes("Code execution is disabled")) return; // no jail on this host
  assert.equal(result.exitCode, 0, `run failed: ${result.error ?? result.stderr}`);
  assert.match(result.stdout, /core 0/, "a crash could dump process memory into the captured directory");
  assert.match(result.stdout, /fsize 536870912/, "the run has no file-size ceiling");
  assert.match(result.stdout, /nofile 1024/, "the run has no descriptor ceiling");
  assert.ok(result.isolationDetail, "the result does not say what isolation it had");
  // The status file lives outside the run directory and is removed once read.
  assert.deepEqual(statusFiles().filter((n) => !before.includes(n)), [], "the jail status file leaked");
});

await check("a run claims cgroup limits only for a pid read back inside the group", () => {
  const cg = readFileSync(new URL("../src/lib/cgroup.ts", import.meta.url), "utf8");
  const sandbox = readFileSync(new URL("../src/lib/sandbox.ts", import.meta.url), "utf8");
  assert.match(cg, /attachTree: \(pid: number\)/, "there is no way to move already-forked children in");
  assert.match(cg, /contains: \(pid: number\)/, "membership cannot be read back");
  assert.match(
    sandbox,
    /group\.attachTree\(child\.pid\) > 0 && group\.contains\(child\.pid\)/,
    "a successful write to cgroup.procs is trusted without reading /proc back",
  );
  assert.match(cgroupModule.cgroupPathOf(process.pid) ?? "", /^\//, "the reader cannot parse /proc/<pid>/cgroup");
  assert.equal(cgroupModule.cgroupPathOf(2 ** 22), null, "a pid outside the table reported a cgroup");
});

if (failures.length) {
  for (const f of failures) console.log(`  - ${f}`);
}
console.log(`\n${passed} passed${failures.length ? `, ${failures.length} FAILED` : ""}`);
if (failures.length) process.exit(1);
