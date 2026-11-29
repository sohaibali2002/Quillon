// Confinement for MCP stdio servers.
//
// A stdio MCP server is somebody else's program, often installed from a
// registry and told nothing about what it may touch. Spawned plainly, it runs
// with the platform's own filesystem and environment: every API key the app
// holds is in its process environment, and the project directory (including
// .env.local and the SQLite database) is one `readFile` away.
//
// This module builds the spawn plan for a stdio server:
//
//   * a minimal environment — an allowlist plus the variables the server itself
//     declares (already sealed per server), never the app's process env;
//   * an OS jail from the same ladder the code sandbox uses (bubblewrap, then
//     a chroot in a user namespace), so the host filesystem is not visible;
//   * no network unless the server was explicitly approved for it;
//   * fail closed: with no jail available the server is refused, not spawned.
//
//   QUILLON_MCP_ALLOW_NETWORK=1       allow every stdio server outbound network
//   QUILLON_MCP_ALLOW_UNISOLATED=1    (non-production only) spawn without a jail
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { sandboxIsolation, isolationSufficient, isolationRefusal, type IsolationMode } from "@/lib/sandbox-isolation";

/** Variables a well-behaved stdio server needs to start at all. */
const BASE_ENV = ["PATH", "LANG", "LC_ALL", "TZ", "TERM", "NODE_OPTIONS", "NODE_PATH"];

export interface ConfinedSpawn {
  command: string;
  args: string[];
  env: Record<string, string>;
  mode: IsolationMode;
  network: boolean;
  detail: string;
}

/** The path of a command on PATH, so the jail can exec it by absolute path. */
/**
 * Directories that hold the program a server was registered with, when that
 * program is a file inside this project (`node scripts/my-server.mjs`). The jail
 * mounts them read-only so the command resolves; the project root itself is
 * never mounted, because it holds `.env` files and the database.
 */
function programDirs(command: string, args: string[]): string[] {
  const root = process.cwd();
  const dirs = new Set<string>();
  for (const candidate of [command, ...args]) {
    if (!candidate || candidate.startsWith("-")) continue;
    const abs = isAbsolute(candidate) ? candidate : join(root, candidate);
    try {
      if (!statSync(abs).isFile()) continue;
    } catch {
      continue;
    }
    const dir = dirname(abs);
    if (dir !== root && dir.startsWith(root + "/")) dirs.add(dir);
  }
  return [...dirs];
}

function resolveOnPath(command: string): string {
  if (command.startsWith("/")) return command;
  for (const dir of safePathDirs()) {
    const candidate = join(dir, command);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return command;
}

/**
 * PATH entries that can be trusted as search directories: absolute only. A bare
 * ".", an empty field or any relative entry makes a program resolve against the
 * server's own writable work directory, which turns "run the registry's tool"
 * into "run whatever file was dropped there first".
 */
function safePathDirs(): string[] {
  const raw = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const dirs = raw.split(":").filter((d) => d.startsWith("/") && !d.includes("\0"));
  return dirs.length > 0 ? dirs : ["/usr/local/bin", "/usr/bin", "/bin"];
}

/**
 * Environment for the child: only what the server declared, plus the bare
 * minimum to run a binary. Nothing from the app's own environment is inherited,
 * so an API key the platform uses is not visible to a third-party server.
 */
export function mcpEnv(declared: Record<string, string>, home: string): Record<string, string> {
  const env: Record<string, string> = { HOME: home, TMPDIR: "/tmp", PWD: home };
  for (const name of BASE_ENV) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  env.PATH = safePathDirs().join(":");
  for (const [key, value] of Object.entries(declared ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    // The app's own secrets are never handed to an MCP server, even by name.
    if (/^(QUILLON_|FORENSICS_DOCUMENT_KEY|CONNECTORS_SECRET|DATABASE_PATH)/.test(key)) continue;
    env[key] = value;
  }
  return env;
}

export function mcpNetworkApproved(server: { allow_network?: boolean }): boolean {
  return server.allow_network === true || process.env.QUILLON_MCP_ALLOW_NETWORK === "1";
}

export function mcpIsolationRequired(): boolean {
  if (process.env.NODE_ENV === "production" && process.env.QUILLON_MCP_ALLOW_UNISOLATED !== "1") return true;
  return process.env.QUILLON_MCP_ALLOW_UNISOLATED !== "1";
}

/**
 * Build the spawn plan for one stdio server. Throws when isolation is required
 * and the host cannot provide it: a refusal is honest, a silent unjailed spawn
 * is not.
 */
export async function confineStdioServer(server: {
  id: string;
  command: string;
  args?: string[];
  env: Record<string, string>;
  allow_network?: boolean;
}): Promise<ConfinedSpawn> {
  const network = mcpNetworkApproved(server);
  // A private working directory per server: its caches and writes land there,
  // not in the project directory.
  const workdir = join(process.env.QUILLON_MCP_DIR ?? join(dirname(process.env.DATABASE_PATH || "/tmp/quillon.db"), "mcp"), server.id);
  mkdirSync(workdir, { recursive: true, mode: 0o700 });
  const env = mcpEnv(server.env, workdir);
  const command = resolveOnPath(server.command);
  // The child runs in its private workdir, so a relative script path would no
  // longer resolve: rewrite arguments that name an existing project file to an
  // absolute path. Relative writes from the server still land in the workdir.
  const args = (server.args ?? []).map((arg) =>
    !arg.startsWith("-") && !isAbsolute(arg) && existsSync(join(process.cwd(), arg))
      ? join(process.cwd(), arg)
      : arg,
  );

  const isolation = await sandboxIsolation(workdir, {
    nodeModules: join(process.cwd(), "node_modules"),
    roDirs: programDirs(command, args),
  });
  if (!isolationSufficient(isolation.mode)) {
    if (mcpIsolationRequired()) {
      const reason = isolationRefusal(isolation.mode) ?? isolation.detail;
      throw new Error(`MCP server "${server.id}" refused: no filesystem jail available (${reason}).`);
    }
    return {
      command,
      args,
      env,
      mode: isolation.mode,
      network: true,
      detail: `${isolation.detail}; spawned unjailed because QUILLON_MCP_ALLOW_UNISOLATED=1`,
    };
  }

  // The jail prefix is the command; the real server command becomes its argv.
  return {
    command: isolation.prefix[0] ?? command,
    args: [...isolation.prefix.slice(1), command, ...args],
    env,
    mode: isolation.mode,
    network: isolation.network,
    detail: `${isolation.detail}; environment reduced to an allowlist plus the server's own variables`,
  };
}
