// Quillon API contract check.
//
// The published contract (openapi.yaml) and the route modules under
// src/app/api must name the same things:
//   - every route file is documented, and every documented path exists,
//   - every handler method (GET/POST/...) is documented, and vice versa,
//   - the Nexus op enum in openapi.yaml matches the route's zod enum, so a
//     new op cannot ship undocumented or be documented but unrouted.
//
// No dependencies: the contract is a hand-maintained YAML file and the two
// shapes we read (paths, methods, the op enum) have a fixed indentation.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const CONTRACT = "openapi.yaml";
const API_ROOT = "src/app/api";
const METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

const failures = [];
function expect(ok, message) {
  console.log(`${ok ? "PASS" : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
}

// --- documented paths and methods -----------------------------------------
const contractText = readFileSync(CONTRACT, "utf8");
const documented = new Map();
let currentPath = null;
for (const line of contractText.split("\n")) {
  const pathMatch = /^ {2}(\/\S*):\s*$/.exec(line);
  if (pathMatch) {
    currentPath = pathMatch[1];
    documented.set(currentPath, new Set());
    continue;
  }
  if (/^[A-Za-z]/.test(line)) currentPath = null; // left the paths block
  if (!currentPath) continue;
  const methodMatch = /^ {4}([a-z]+):\s*$/.exec(line);
  if (methodMatch && METHODS.has(methodMatch[1])) documented.get(currentPath).add(methodMatch[1]);
}

// --- actual route modules --------------------------------------------------
function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (entry === "route.ts") out.push(full);
  }
  return out;
}

const actual = new Map();
const routeSource = new Map();
for (const file of walk(API_ROOT)) {
  const urlPath = `/api/${relative(API_ROOT, file).split(sep).slice(0, -1).join("/")}`;
  const source = readFileSync(file, "utf8");
  routeSource.set(urlPath, source);
  const methods = new Set();
  for (const m of source.matchAll(/export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*\(/g)) {
    methods.add(m[1].toLowerCase());
  }
  actual.set(urlPath, methods);
}

// --- compare ---------------------------------------------------------------
for (const [path, methods] of actual) {
  if (!documented.has(path)) {
    expect(false, `route ${path} is missing from ${CONTRACT}`);
    continue;
  }
  const docMethods = documented.get(path);
  for (const m of methods) expect(docMethods.has(m), `${m.toUpperCase()} ${path} is documented`);
  for (const m of docMethods) expect(methods.has(m), `${m.toUpperCase()} ${path} exists in the route`);
}
for (const path of documented.keys()) {
  expect(actual.has(path), `documented path ${path} has a route module`);
}

// --- Nexus op enum ---------------------------------------------------------
function enumOf(source, marker) {
  const start = source.indexOf(marker);
  if (start < 0) return null;
  const after = source.indexOf(marker) + marker.length;
  // YAML block list: "- op" lines under the key, ending at the next dedent.
  if (/^\s*\n/.test(source.slice(after, after + 3))) {
    const values = new Set();
    for (const line of source.slice(after).split("\n").slice(1)) {
      const m = /^\s+- (.+)$/.exec(line);
      if (m) values.add(m[1].trim().replace(/^["']|["']$/g, ""));
      else if (/^\s*$/.test(line)) continue;
      else break;
    }
    if (values.size) return values;
  }
  const open = source.indexOf("[", start);
  const close = source.indexOf("]", open);
  if (open < 0 || close < 0) return null;
  return new Set(
    source
      .slice(open + 1, close)
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean),
  );
}

const routeOps = enumOf(routeSource.get("/api/nexus") ?? "", "const opSchema = z.enum(");
const contractOps = enumOf(contractText.slice(contractText.indexOf("  /api/nexus:")), "enum:");
expect(routeOps !== null && contractOps !== null, "nexus op enum is readable from both sides");
if (routeOps && contractOps) {
  for (const op of routeOps) expect(contractOps.has(op), `nexus op ${op} is documented`);
  for (const op of contractOps) expect(routeOps.has(op), `documented nexus op ${op} is routed`);
}

console.log(failures.length === 0 ? `\nAPI contract: ${documented.size} paths match` : `\n${failures.length} contract failure(s)`);
process.exit(failures.length === 0 ? 0 : 1);
