// Resource containment for sandboxed runs (cgroup v2, best effort).
//
// A timeout kills a process; it does not stop the process from eating the
// machine's memory or forking until the box falls over before the timeout
// fires. When the host exposes a writable cgroup v2 hierarchy, each run gets a
// private cgroup with a memory cap, a pid cap and a CPU cap, and the child is
// moved into it before it can allocate anything meaningful.
//
// Everything here is optional by design: unprivileged containers usually have a
// read-only /sys/fs/cgroup, so the sandbox stays correct (timeout + output caps
// + the OS jail) without it. The result says whether limits were actually
// applied so callers can report it instead of implying protection it lacks.
import { mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { randomUUID } from "node:crypto";

const ROOT = "/sys/fs/cgroup";

export type CgroupLimits = {
  /** Bytes of memory the run may allocate, or 0 for unlimited. */
  memoryBytes: number;
  /** Maximum number of processes/threads in the group. */
  pids: number;
  /** CPU bandwidth: quota per period, e.g. 200000/100000 = 2 CPUs. */
  cpuQuota: number;
  cpuPeriod: number;
};

export const DEFAULT_LIMITS: CgroupLimits = {
  memoryBytes: 1024 * 1024 * 1024,
  pids: 64,
  cpuQuota: 200_000,
  cpuPeriod: 100_000,
};

export type CgroupHandle = {
  dir: string;
  /** Moves a live pid into the group; false when the move failed. */
  attach: (pid: number) => boolean;
  /** Limits the kernel actually accepted (read back from the control file). */
  applied: Partial<CgroupLimits>;
  /** Blocks until the group is empty, or gives up after `ms`. */
  waitEmpty: (ms: number) => boolean;
  remove: () => void;
  /**
   * Moves a pid and everything it has already forked into the group, returning
   * how many moves the kernel accepted. Children inherit the group, so this
   * catches the ones that started between spawn and attach.
   */
  attachTree: (pid: number) => number;
  /** True when /proc says the pid is inside this group right now. */
  contains: (pid: number) => boolean;
};

/** The cgroup v2 path a live pid belongs to (e.g. "/" or "/a/b"), or null. */
export function cgroupPathOf(pid: number): string | null {
  try {
    const line = readFileSync(`/proc/${pid}/cgroup`, "utf8")
      .split("\n")
      .find((l) => l.startsWith("0::"));
    return line ? line.slice(3) : null;
  } catch {
    return null;
  }
}

/** A pid plus the descendants visible through /proc/<pid>/task/<tid>/children. */
function descendants(pid: number): number[] {
  const seen = [pid];
  const queue = [pid];
  while (queue.length > 0 && seen.length < 512) {
    const parent = queue.pop() as number;
    try {
      for (const tid of readdirSync(`/proc/${parent}/task`)) {
        const kids = readFileSync(`/proc/${parent}/task/${tid}/children`, "utf8").trim();
        if (!kids) continue;
        for (const raw of kids.split(/\s+/)) {
          const kid = Number(raw);
          if (kid > 0 && !seen.includes(kid)) {
            seen.push(kid);
            queue.push(kid);
          }
        }
      }
    } catch {
      /* the process exited between listing and reading */
    }
  }
  return seen;
}

/** cgroup v2 exists and this process may create a child group. */
export function cgroupAvailable(): boolean {
  try {
    if (!readFileSync(join(ROOT, "cgroup.controllers"), "utf8")) return false;
  } catch {
    return false;
  }
  return true;
}

/**
 * Creates a one-run cgroup and returns a handle, or null when the host does not
 * allow it. Never throws: containment is an addition, not a precondition.
 */
export function createCgroup(limits: CgroupLimits = DEFAULT_LIMITS): CgroupHandle | null {
  if (!cgroupAvailable()) return null;
  const dir = join(ROOT, `quillon-${randomUUID().slice(0, 8)}`);
  try {
    mkdirSync(dir);
  } catch {
    return null;
  }
  const write = (file: string, value: string) => {
    try {
      writeFileSync(join(dir, file), value);
      return true;
    } catch {
      return false;
    }
  };
  // A write that returns 0 is not proof the kernel took the value: some
  // hierarchies ignore unsupported files. Read the control file back and treat
  // only a matching value as an applied limit, so a report never claims a cap
  // the kernel does not enforce.
  const applied: Partial<CgroupLimits> = {};
  const enforce = (file: string, value: string, key: keyof CgroupLimits, parsed: number) => {
    if (!write(file, value)) return;
    try {
      const actual = readFileSync(join(dir, file), "utf8").trim();
      if (actual === value || Number(actual.split(/\s+/)[0]) === parsed) applied[key] = parsed;
    } catch {
      /* cannot verify -> not claimed */
    }
  };
  // Controllers must be enabled in the parent for the child's files to accept
  // values; no-op when the parent already delegates them.
  try {
    writeFileSync(join(ROOT, "cgroup.subtree_control"), "+memory +pids +cpu");
  } catch {
    /* inherited delegation is fine */
  }
  if (limits.memoryBytes > 0) enforce("memory.max", String(limits.memoryBytes), "memoryBytes", limits.memoryBytes);
  write("memory.swap.max", "0");
  // One OOM kill for the group, not an arbitrary child: without this the kernel
  // may kill the interpreter and leave its forked children running in the group.
  write("memory.oom.group", "1");
  if (limits.pids > 0) enforce("pids.max", String(limits.pids), "pids", limits.pids);
  if (limits.cpuQuota > 0) {
    enforce("cpu.max", `${limits.cpuQuota} ${limits.cpuPeriod}`, "cpuQuota", limits.cpuQuota);
    if (applied.cpuQuota) applied.cpuPeriod = limits.cpuPeriod;
  }
  // Kill the whole group on teardown so nothing escapes by re-parenting.
  write("cgroup.kill", "0");

  // No controller accepted a value: the "group" contains nothing and reporting
  // it as containment would be a lie. Drop it and let the caller run bare.
  if (Object.keys(applied).length === 0) {
    try {
      rmdirSync(dir);
    } catch {
      /* best effort */
    }
    return null;
  }

  // Poll cgroup.events until the group reports no live processes (teardown).
  const waitEmpty = (ms: number) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      try {
        const events = readFileSync(join(dir, "cgroup.events"), "utf8");
        if (/^populated\s+0$/m.test(events)) return true;
      } catch {
        return true; // group already gone
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    return false;
  };

  const attachPid = (pid: number) => {
    try {
      writeFileSync(join(dir, "cgroup.procs"), String(pid));
      return true;
    } catch {
      return false;
    }
  };

  return {
    dir,
    applied,
    waitEmpty,
    attach: attachPid,
    attachTree: (pid: number) => {
      let moved = 0;
      for (const target of descendants(pid)) if (attachPid(target)) moved++;
      return moved;
    },
    contains: (pid: number) => (cgroupPathOf(pid) ?? "").endsWith(`/${basename(dir)}`),
    remove: () => {
      try {
        writeFileSync(join(dir, "cgroup.kill"), "1");
        // Removal only succeeds once the group is empty; poll instead of
        // assuming the kill took effect immediately.
        waitEmpty(2_000);
      } catch {
        /* already empty */
      }
      // cgroupfs control files cannot be unlinked, so a recursive rm fails with
      // EPERM on every one of them; only rmdir removes the group itself. Kernel
      // files disappear with it. Never throw: teardown must not fail a run that
      // already produced its result.
      try {
        rmdirSync(dir);
      } catch {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* delegated parent refuses removal; the group is empty and inert */
        }
      }
    },
  };
}
