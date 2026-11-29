// Multi-language code-execution sandbox.
//
// Each run gets a fresh temp directory; the entry file plus any ingested
// data files are written there and executed as a child process with a hard
// timeout, output caps and no shell. Supported interpreters are detected on
// this machine; arbitrary interpreters can be reached via the `command`
// option (an argv array, never a shell string).
//
// Isolation: runs inside a bubblewrap jail (read-only root, private /tmp,
// dropped capabilities, network denied by default) when the host has it, with
// an unprivileged network namespace as fallback. Set
// QUILLON_SANDBOX_REQUIRE_ISOLATION=1 to refuse execution without a jail.
import { spawn } from "node:child_process";
import { constants, existsSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, open, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolationRefusal, isolationRequired, sandboxIsolation } from "@/lib/sandbox-isolation";
import type { SandboxIsolation } from "@/lib/sandbox-isolation";
import { createCgroup, type CgroupHandle } from "@/lib/cgroup";

export const MAX_TIMEOUT_MS = 15_000;
export const MAX_CODE_CHARS = 100_000;
export const MAX_FILES = 20;
export const MAX_FILE_CHARS = 500_000;
export const MAX_OUTPUT_CHARS = 100_000;
/** Largest single captured file (base64 of a generated document). */
export const MAX_CAPTURED_FILE_CHARS = 4_000_000;
/** Total budget across all captured files. */
export const MAX_CAPTURED_TOTAL_CHARS = 8_000_000;
/** Largest single captured file on disk, checked before it is read. */
export const MAX_CAPTURED_BYTES = 6_000_000;
/** Hard ceiling on source handed to an interpreter, whatever the caller claims. */
export const MAX_SOURCE_CHARS = 1_000_000;
/** Total characters of ingested files written into one run directory. */
export const MAX_INGEST_TOTAL_CHARS = 10_000_000;
/** Largest stdin handed to a run. */
export const MAX_STDIN_CHARS = 1_000_000;
/** Shape limits for a custom `command` argv. */
export const MAX_ARGV_ITEMS = 32;
export const MAX_ARGV_CHARS = 2_000;

export type SandboxFile = { name: string; content: string };

export type SandboxInput = {
  language: string;
  code: string;
  files?: SandboxFile[];
  stdin?: string;
  timeoutMs?: number;
  /** Custom interpreter argv, e.g. ["ghc","-e",code]. Overrides `language`. */
  command?: string[];
  /**
   * When true, files the run produced (not the entry file or ingested inputs)
   * are read back and returned base64 in `capturedFiles` — how generated
   * xlsx/docx/pptx/pdf artifacts survive the temp-dir cleanup.
   */
  captureFiles?: boolean;
};

export type SandboxResult = {
  language: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error: string | null;
  durationMs: number;
  filesWritten: string[];
  /** Delta the process ran, exactly as spawned (custom `command` echoes here). */
  command: string[];
  /** Timeout actually applied after clamping to [100, MAX_TIMEOUT_MS]. */
  timeoutMs: number;
  timedOut: boolean;
  /** True when stdout or stderr hit MAX_OUTPUT_CHARS and was cut. */
  truncated: boolean;
  entryFile: string | null;
  ingestedFiles: string[];
  stdoutChars: number;
  stderrChars: number;
  /** Which OS-level isolation the run actually had. */
  isolation?: string;
  /** What that isolation did, including any mount the jail could not make. */
  isolationDetail?: string;
  /** Resource caps the kernel actually enforced, when a cgroup was available. */
  resourceLimits?: string;
  /** Base64 contents of files the run produced, when captureFiles was set. */
  capturedFiles?: { name: string; base64: string; bytes: number }[];
};

type LangSpec = { ext: string; argv: (main: string) => string[] };

// Interpreters available on this machine (checked at setup, not spawn time).
const LANGUAGES: Record<string, LangSpec> = {
  javascript: { ext: "main.js", argv: (m) => ["node", m] },
  typescript: { ext: "main.ts", argv: (m) => ["node", "--experimental-strip-types", m] },
  python: { ext: "main.py", argv: (m) => ["python3", m] },
  bash: { ext: "main.sh", argv: (m) => ["bash", m] },
  ruby: { ext: "main.rb", argv: (m) => ["ruby", m] },
  php: { ext: "main.php", argv: (m) => ["php", m] },
};

export function listLanguages(): string[] {
  return Object.keys(LANGUAGES);
}

/** Keep file names inside the run directory: strip paths and bad chars. */
function safeName(name: string, i: number): string {
  const base = name.split(/[\\/]/).pop() ?? `file-${i}`;
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  return cleaned || `file-${i}`;
}

/**
 * A name no other file in the run directory has. An ingested "main.py" used to
 * overwrite the submitted source, and two files with the same name silently
 * dropped the first one; both now get a "-2" suffix and the caller sees the
 * actual names in `ingestedFiles`.
 */
function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; n < 1000; n++) {
    const candidate = `${stem}-${n}${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `file-${taken.size + 1}${ext}`;
}

/**
 * Mounts the chroot jail could not make, as the jail recorded them before it
 * chrooted. The file lives outside the run directory so the code cannot forge
 * or blank it; it is removed once read.
 */
function jailDegradation(isolation: SandboxIsolation): string[] {
  if (!isolation.statusPath) return [];
  try {
    const text = readFileSync(isolation.statusPath, "utf8");
    const notes = [...new Set(text.split("\n").map((l) => l.trim()).filter(Boolean))].slice(0, 8);
    return notes;
  } catch {
    return [];
  } finally {
    rmSync(isolation.statusPath, { force: true });
  }
}

/** prlimit, when the host has it: lowered rlimits for the whole jailed tree. */
const PRLIMIT = ["/usr/bin/prlimit", "/bin/prlimit"].find((p) => existsSync(p)) ?? null;

function cap(s: string, total = s.length): string {
  if (total <= MAX_OUTPUT_CHARS) return s;
  const kept = s.slice(0, MAX_OUTPUT_CHARS);
  return `${kept}\n…[output truncated at ${MAX_OUTPUT_CHARS} chars of ${total}]`;
}

/**
 * Checks every size and shape limit here, not only in the HTTP route: runCode is
 * also called directly (builtin tools, document generation), and a caller that
 * skips the route schema must not be able to hand an interpreter a gigabyte of
 * source or an argv of ten thousand elements.
 */
function inputProblem(input: SandboxInput): string | null {
  const code = typeof input.code === "string" ? input.code : "";
  if (code.length > MAX_SOURCE_CHARS) {
    return `code is ${code.length} chars, over the ${MAX_SOURCE_CHARS}-char limit`;
  }
  const files = Array.isArray(input.files) ? input.files : [];
  if (files.length > MAX_FILES) {
    return `too many input files: ${files.length} (at most ${MAX_FILES})`;
  }
  let total = 0;
  for (const [i, file] of files.entries()) {
    // Shape and name first: a null entry, or a name that is not a plain file
    // name, used to reach writeFile and throw out of runCode (a 500 from the
    // route) instead of coming back as a refused run.
    if (typeof file?.name !== "string" || typeof file?.content !== "string") {
      return `input file ${i} must be an object with string "name" and "content"`;
    }
    const name = safeName(file.name, i);
    if (name.startsWith(".")) {
      return `input file name ${JSON.stringify(file.name)} is not a plain file name`;
    }
    const body = file.content;
    if (body.length > MAX_FILE_CHARS) {
      return `input file ${i} is ${body.length} chars, over the ${MAX_FILE_CHARS}-char limit`;
    }
    total += body.length;
  }
  if (total > MAX_INGEST_TOTAL_CHARS) {
    return `input files total ${total} chars, over the ${MAX_INGEST_TOTAL_CHARS}-char limit`;
  }
  if (typeof input.stdin === "string" && input.stdin.length > MAX_STDIN_CHARS) {
    return `stdin is ${input.stdin.length} chars, over the ${MAX_STDIN_CHARS}-char limit`;
  }
  if (input.command !== undefined) {
    if (!Array.isArray(input.command)) return "command must be an argv array, never a shell string";
    if (input.command.length > MAX_ARGV_ITEMS) {
      return `command has ${input.command.length} elements (at most ${MAX_ARGV_ITEMS})`;
    }
    for (const arg of input.command) {
      if (typeof arg !== "string" || arg.includes("\0")) return "command elements must be strings without NUL bytes";
      if (arg.length > MAX_ARGV_CHARS) return `a command element is ${arg.length} chars, over the ${MAX_ARGV_CHARS}-char limit`;
    }
  }
  return null;
}

// Extensions that are machine-generated artifacts worth returning to the
// client; anything else produced in the temp dir is ignored.
const CAPTURABLE = new Set([
  ".xlsx", ".xlsm", ".csv", ".docx", ".pptx", ".pdf", ".png", ".svg", ".txt", ".json", ".html",
]);

async function readProduced(
  dir: string,
  ingested: string[],
): Promise<{ name: string; base64: string; bytes: number }[]> {
  const ingestedSet = new Set(ingested);
  const out: { name: string; base64: string; bytes: number }[] = [];
  let total = 0;
  for (const entry of await readdir(dir)) {
    if (ingestedSet.has(entry)) continue;
    const ext = entry.slice(entry.lastIndexOf(".")).toLowerCase();
    if (!CAPTURABLE.has(ext)) continue;
    // An artifact must be a real file in the run directory. Opened with
    // O_NOFOLLOW on a descriptor that is then verified as a regular file, a
    // symlink planted by the code (to /etc/passwd, or to the app database) is
    // refused instead of followed and returned to the client as base64.
    let handle: import("node:fs/promises").FileHandle | null = null;
    try {
      handle = await open(join(dir, entry), constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = await handle.stat();
      if (!info.isFile()) continue;
      if (info.size > MAX_CAPTURED_BYTES) continue;
      const base64 = (await handle.readFile()).toString("base64");
      if (base64.length > MAX_CAPTURED_FILE_CHARS || (total += base64.length) > MAX_CAPTURED_TOTAL_CHARS) {
        continue;
      }
      out.push({ name: entry, base64, bytes: info.size });
    } catch {
      // A symlink, a device node or an unreadable file is simply not an artifact.
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  return out;
}

export async function runCode(input: SandboxInput): Promise<SandboxResult> {
  const started = Date.now();
  const language = input.language.toLowerCase();
  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? 10_000, 100), MAX_TIMEOUT_MS);
  const filesWritten: string[] = [];
  const ingestedFiles: string[] = [];

  const failed = (error: string, isolation?: string): SandboxResult => ({
    language,
    stdout: "",
    stderr: "",
    exitCode: null,
    error,
    durationMs: Date.now() - started,
    filesWritten,
    command: [],
    timeoutMs,
    timedOut: false,
    truncated: false,
    entryFile: null,
    ingestedFiles,
    stdoutChars: 0,
    stderrChars: 0,
    isolation,
  });

  const invalid = inputProblem(input);
  if (invalid) return failed(invalid);

  let argv: string[];
  const dir = await mkdtemp(join(tmpdir(), "sandbox-"));
  const nodeModules = join(process.cwd(), "node_modules");
  const isolation = await sandboxIsolation(dir, { nodeModules });

  const refusal = isolationRequired() ? isolationRefusal(isolation.mode) : null;
  if (refusal) {
    return failed(
      `Code execution is disabled: ${refusal} (current mode: ${isolation.mode}; ${isolation.detail}).`,
      isolation.mode,
    );
  }

  try {
    if (Array.isArray(input.command) && input.command.length > 0) {
      argv = [...input.command];
    } else {
      const spec = LANGUAGES[language];
      if (!spec) {
        return {
          language,
          stdout: "",
          stderr: "",
          exitCode: null,
          error: `unsupported language: ${input.language}. Supported: ${listLanguages().join(", ")}, or pass a custom "command" argv array.`,
          durationMs: Date.now() - started,
          filesWritten,
          command: [],
          timeoutMs,
          timedOut: false,
          truncated: false,
          entryFile: null,
          ingestedFiles,
          stdoutChars: 0,
          stderrChars: 0,
        };
      }
      const main = join(dir, spec.ext);
      await writeFile(main, input.code, "utf8");
      filesWritten.push(spec.ext);
      argv = spec.argv(spec.ext);
    }

    const entryFile = filesWritten[0] ?? null;

    // Ingested data files land next to the entry file so code can read them
    // by name (e.g. open("data.csv") in Python). Names are made unique against
    // the entry file, the jail's own files in this directory and each other, so
    // an upload can neither replace the submitted source nor drop a sibling.
    const ingested = (input.files ?? []).slice(0, MAX_FILES);
    const taken = new Set<string>([entryFile ?? "", ".jail.sh", ".root"]);
    for (const [i, f] of ingested.entries()) {
      const name = uniqueName(safeName(f.name ?? `file-${i}`, i), taken);
      taken.add(name);
      await writeFile(join(dir, name), f.content ?? "", "utf8");
      filesWritten.push(name);
      ingestedFiles.push(name);
    }

    let group: CgroupHandle | null = null;
    let limitsNote: string | undefined;

    const finish = (
      exitCode: number | null,
      error: string | null,
      rawStdout: string,
      rawStderr: string,
      timedOut: boolean,
      counts: { out: number; err: number } = { out: rawStdout.length, err: rawStderr.length },
    ): SandboxResult => {
      group?.remove();
      group = null;
      const notes = jailDegradation(isolation);
      return {
        language,
        stdout: cap(rawStdout, counts.out),
        stderr: cap(rawStderr, counts.err),
        exitCode,
        error,
        durationMs: Date.now() - started,
        filesWritten,
        command: argv,
        timeoutMs,
        timedOut,
        truncated: counts.out > MAX_OUTPUT_CHARS || counts.err > MAX_OUTPUT_CHARS,
        entryFile,
        ingestedFiles,
        stdoutChars: counts.out,
        stderrChars: counts.err,
        isolation: isolation.mode,
        isolationDetail:
          notes.length > 0
            ? `${isolation.detail}; mounts the jail could not make: ${notes.join(", ")}`
            : isolation.detail,
        resourceLimits: limitsNote,
      };
    };

    return await new Promise<SandboxResult>((resolve) => {
      group = createCgroup();
      if (group) {
        const a = group.applied;
        const parts: string[] = [];
        if (a.memoryBytes) parts.push(`${Math.round(a.memoryBytes / 1048576)} MiB memory`);
        if (a.pids) parts.push(`${a.pids} pids`);
        if (a.cpuQuota && a.cpuPeriod) parts.push(`${a.cpuQuota / a.cpuPeriod} CPU`);
        if (parts.length > 0) limitsNote = `cgroup v2 (verified): ${parts.join(", ")}`;
        // A deployment that depends on containment must not silently run
        // without it: refuse the run instead of reporting an unbounded one.
        if (process.env.QUILLON_SANDBOX_REQUIRE_LIMITS === "1" && (!a.memoryBytes || !a.pids)) {
          group.remove();
          group = null;
          limitsNote = undefined;
          resolve(finish(null, "resource limits are required but the kernel refused them", "", "", false));
          return;
        }
      }
      // prlimit lowers core/file/fd/cpu limits for the wrapper and everything it
      // forks, so a bwrap run gets the same ceilings as the chroot jail's ulimit
      // and a crasher cannot dump process memory into the captured directory.
      const base = isolation.prefix.length ? [...isolation.prefix, ...argv] : [...argv];
      const command = PRLIMIT ?? (base[0] as string);
      const args = PRLIMIT
        ? ["--core=0", "--fsize=536870912", "--nofile=1024", "--cpu=30", "--", ...base]
        : base.slice(1);
      const child = spawn(command, args, {
        cwd: dir,
        stdio: ["pipe", "pipe", "pipe"] as const,
        // Own process group: the jail wrapper (bwrap/chroot) is the direct child
        // and the interpreter is its child, so killing only the wrapper leaves
        // `while True: pass` running and the request never settles.
        detached: true,
        // Fresh env on purpose: the child never sees the parent's variables.
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: dir,
          TMPDIR: isolation.mode === "bwrap" ? "/tmp" : dir,
          // Let require("exceljs") and friends resolve the app's node_modules
          // (mounted read-only inside the jail).
          NODE_PATH: isolation.mode === "bwrap" ? "/node_modules" : nodeModules,
          PYTHONPATH: isolation.mode === "bwrap" ? "" : nodeModules,
          // Where the jail script records a mount it could not make. The script
          // clears the environment (`env -i`) before the code runs, so the
          // sandboxed process never sees it.
          ...(isolation.statusPath ? { QUILLON_JAIL_STATUS: isolation.statusPath } : {}),
        } as unknown as NodeJS.ProcessEnv,
      });

      let stdout = "";
      let stderr = "";
      // Count everything, retain only MAX_OUTPUT_CHARS: a run can emit gigabytes
      // in its 15 seconds and a retained copy of that would take the app heap
      // (and the box) down — the timeout only stops the child, not the buffering.
      let stdoutChars = 0;
      let stderrChars = 0;
      const collect = (into: "out" | "err", d: Buffer) => {
        const text = d.toString("utf8");
        if (into === "out") {
          stdoutChars += text.length;
          if (stdout.length < MAX_OUTPUT_CHARS) stdout += text.slice(0, MAX_OUTPUT_CHARS - stdout.length);
        } else {
          stderrChars += text.length;
          if (stderr.length < MAX_OUTPUT_CHARS) stderr += text.slice(0, MAX_OUTPUT_CHARS - stderr.length);
        }
      };
      let timedOut = false;
      let settled = false;
      // Move the jailed child into its own resource group as soon as the pid
      // exists; the limits then apply to the whole process tree under it.
      if (group && child.pid) {
        // Never claim a cap the kernel did not accept: if the move fails the
        // child runs unlimited and the result must say so. Freeze the child for
        // the move so it cannot allocate or fork between spawn and attach, move
        // the wrapper and anything it already forked, then read /proc back: a
        // write that returned success is not proof that the code is in the group.
        let frozen = false;
        try {
          frozen = process.kill(-child.pid, "SIGSTOP");
        } catch {
          try {
            frozen = process.kill(child.pid, "SIGSTOP");
          } catch {
            frozen = false;
          }
        }
        const attached = group.attachTree(child.pid) > 0 && group.contains(child.pid);
        if (frozen) {
          try {
            process.kill(-child.pid, "SIGCONT");
          } catch {
            try {
              child.kill("SIGCONT");
            } catch {
              /* already gone */
            }
          }
        }
        if (!attached) {
          group.remove();
          group = null;
          limitsNote = undefined;
        }
      }
      const killTree = (sig: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            /* already gone */
          }
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killTree("SIGKILL");
        // Backstop: if a grandchild escaped the group and keeps the pipes open,
        // report the timeout instead of hanging the request forever.
        setTimeout(() => {
          if (settled) return;
          settled = true;
          resolve(
            finish(null, `timed out after ${timeoutMs}ms and was killed`, stdout, stderr, true, {
              out: stdoutChars,
              err: stderrChars,
            }),
          );
        }, 1500);
      }, timeoutMs);

      child.stdout.on("data", (d: Buffer) => collect("out", d));
      child.stderr.on("data", (d: Buffer) => collect("err", d));
      child.on("error", (e) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve(finish(null, `failed to start ${argv[0]}: ${e.message}`, stdout, stderr, false));
      });
      child.on("close", async (exitCode) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        // Read generated artifacts back before the temp dir is removed so
        // xlsx/docx/pptx (binary) files can reach the client.
        const captured = input.captureFiles ? await readProduced(dir, ingestedFiles) : undefined;
        const result = finish(
          exitCode,
          timedOut ? `timed out after ${timeoutMs}ms and was killed` : null,
          stdout,
          stderr,
          timedOut,
          { out: stdoutChars, err: stderrChars },
        );
        if (captured) result.capturedFiles = captured;
        resolve(result);
      });

      // A program that exits without draining stdin makes this stream raise
      // EPIPE; an unhandled 'error' event on a child stream takes down the whole
      // app process, so a one-line script plus a large stdin was a remote kill.
      child.stdin.on("error", () => {});
      const stdin = (input.stdin ?? "").slice(0, MAX_STDIN_CHARS);
      child.stdin.end(stdin);
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
