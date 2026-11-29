// Operating-system isolation for code the model writes.
//
// The sandbox runs real interpreters as child processes; timeouts and output
// caps are resource controls, not a security boundary. This module supplies the
// boundary, in order of strength:
//
//   bwrap   bubblewrap: read-only root, private /tmp, dropped capabilities,
//           network namespace (denied unless QUILLON_SANDBOX_NETWORK=1)
//   chroot  unprivileged user+mount+pid+net namespace with a chrooted,
//           read-only /usr,/lib root and a bind-mounted work directory
//   netns   network namespace only (filesystem stays the host's)
//   none    no isolation available on this host
//
//   Every run also carries rlimits (no core dumps, 512 MiB files, 1024 fds,
//   30 s cpu) applied to the whole tree, so a crash cannot write process memory
//   into the directory whose artifacts are returned to the caller. Mounts the
//   jail cannot make are recorded in a status file outside the run directory
//   and reported in the result instead of failing silently. A missing /proc is
//   left missing on purpose: binding the host's /proc would hand the code every
//   process's environment, including the app's own secrets.
//
//   QUILLON_SANDBOX_NETWORK=1             allow outbound network inside the jail
//   QUILLON_SANDBOX_REQUIRE_ISOLATION=1   refuse to execute unless jailed
//   QUILLON_SANDBOX_ISOLATION=off         run unwrapped (development only)
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type IsolationMode = "bwrap" | "chroot" | "netns" | "none";

export type SandboxIsolation = {
  mode: IsolationMode;
  /** argv inserted before the interpreter, empty when mode === "none". */
  prefix: string[];
  network: boolean;
  detail: string;
  /**
   * Where the chroot jail records a mount it could not make. Kept outside the
   * run directory, which the code itself can write, so the report cannot be
   * forged or blanked by the run it describes.
   */
  statusPath?: string;
};

type Caps = { bwrap: string[] | null; chroot: boolean; netns: boolean };

let probe: Promise<Caps> | null = null;

const JAIL_SCRIPT = `set -e
umask 077
# A core dump from a crashed interpreter would write process memory — env,
# mounted paths, anything the run held — into the work directory, where it is
# captured back to the caller; cap core size, file size, cpu and fds so the run
# cannot fill the disk or the fd table before its timeout fires.
ulimit -c 0 2>/dev/null || true
ulimit -f 524288 2>/dev/null || true
ulimit -t 30 2>/dev/null || true
ulimit -n 1024 2>/dev/null || true
R="$1"; W="$2"; NM="$3"; NET="$4"; shift 4
# Best-effort mounts used to fail silently; record each one outside the jail so
# the result can say the run had a degraded mount instead of implying it did not.
S="\${QUILLON_JAIL_STATUS:-}"
note() { [ -n "$S" ] && printf '%s\\n' "$1" >> "$S" 2>/dev/null; return 0; }
RO=""
while [ $# -gt 0 ] && [ "$1" != "--" ]; do RO="$RO $1"; shift; done
if [ $# -gt 0 ]; then shift; fi
mkdir -p "$R"/usr "$R"/bin "$R"/sbin "$R"/lib "$R"/lib64 "$R"/etc "$R"/tmp "$R"/nm "$R"/proc
mount --rbind /usr "$R/usr" 2>/dev/null || exit 41
mount -o remount,bind,ro,nosuid,nodev "$R/usr" 2>/dev/null || exit 43
for d in /bin /sbin /lib /lib64; do [ -e "$d" ] && { mkdir -p "$R$d"; mount --rbind "$d" "$R$d" 2>/dev/null || exit 45; mount -o remount,bind,ro,nosuid,nodev "$R$d" 2>/dev/null || exit 45; }; done
# Sized tmpfs: the jailed /tmp is memory, so an unrestricted one is a way to
# exhaust the host without tripping the run's own memory cap.
mount -t tmpfs -o nosuid,nodev,size=256m,nr_inodes=8192,mode=1777 none "$R/tmp" 2>/dev/null || note tmpfs
# No fallback to the host's /proc: binding it would hand the code every
# process's environment, including the app's own secrets. An empty /proc is
# stronger than none at all and is reported as a degraded mount.
mount -t proc proc "$R/proc" 2>/dev/null || note proc
[ -d /etc/ssl ] && { mkdir -p "$R/etc/ssl"; mount --rbind /etc/ssl "$R/etc/ssl" 2>/dev/null || note etc-ssl; mount -o remount,bind,ro,nosuid,nodev "$R/etc/ssl" 2>/dev/null || note etc-ssl-ro; }
[ -n "$NM" ] && { mkdir -p "$R/nm"; mount --rbind "$NM" "$R/nm" 2>/dev/null || exit 44; mount -o remount,bind,ro,nosuid,nodev "$R/nm" 2>/dev/null || exit 44; if { : > "$R/nm/.quillon-ro-probe"; } 2>/dev/null; then rm -f "$R/nm/.quillon-ro-probe"; exit 46; fi; }
# Program directories the operator registered (a server script in the project):
# bound read-only at the same absolute path, so the command resolves while the
# jail still hides everything else.
for d in $RO; do mkdir -p "$R$d"; mount --bind "$d" "$R$d" 2>/dev/null || exit 47; mount -o remount,bind,ro,nosuid,nodev "$R$d" 2>/dev/null || exit 47; done
printf 'root:x:0:0:root:/root:/bin/sh\\n' > "$R/etc/passwd"
if [ "$NET" = "1" ] && [ -r /etc/resolv.conf ]; then cp /etc/resolv.conf "$R/etc/resolv.conf" 2>/dev/null || { : > "$R/etc/resolv.conf"; note resolv-conf; }; else : > "$R/etc/resolv.conf"; fi
mkdir -p "$R$W"
mount --bind "$W" "$R$W" 2>/dev/null || exit 42
mount -o remount,bind,nosuid,nodev "$R$W" 2>/dev/null || exit 42
# Inside the user namespace this process is uid 0 with a full capability set,
# and CAP_SYS_ADMIN lets it mount: a chroot alone is then escapable in principle.
# setpriv empties the bounding/inheritable/ambient sets and sets no-new-privs, so
# the jailed code has no capabilities at all, setuid bits are inert, and mount
# and chroot both return EPERM.
DROP=""
for c in /usr/bin/setpriv /bin/setpriv /usr/sbin/setpriv; do [ -x "$R$c" ] && { DROP="$c"; break; }; done
if [ -n "$DROP" ]; then
exec chroot "$R" /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$W" TMPDIR=/tmp NODE_PATH=/nm "$DROP" --ambient-caps=-all --inh-caps=-all --bounding-set=-all --no-new-privs -- /bin/sh -c 'cd "$0" || exit 1; exec "$@"' "$W" "$@"
fi
exec chroot "$R" /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$W" TMPDIR=/tmp NODE_PATH=/nm /bin/sh -c 'cd "$0" || exit 1; exec "$@"' "$W" "$@"
`;

function runnable(command: string, args: string[], timeout = 8_000): boolean {
  try {
    return spawnSync(command, args, { timeout, stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

/** True when the jail can strip every capability from the code it runs. */
function hasSetpriv(): boolean {
  return ["/usr/bin/setpriv", "/bin/setpriv", "/usr/sbin/setpriv"].some((p) => existsSync(p));
}

function bwrapBase(): string[] | null {
  const base = [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
    "--hostname",
    "quillon-sandbox",
    "--ro-bind-try",
    "/usr",
    "/usr",
    "--ro-bind-try",
    "/bin",
    "/bin",
    "--ro-bind-try",
    "/sbin",
    "/sbin",
    "--ro-bind-try",
    "/lib",
    "/lib",
    "--ro-bind-try",
    "/lib64",
    "/lib64",
  ];
  return runnable("bwrap", [...base, "--", "/usr/bin/true"]) ? base : null;
}

/** A real run through the jail, because every mount can fail on its own. */
function chrootWorks(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "quillon-jail-probe-"));
  try {
    const root = join(dir, ".root");
    const jail = join(dir, "jail.sh");
    mkdirSync(root, { recursive: true });
    writeFileSync(jail, JAIL_SCRIPT);
    return runnable("unshare", ["-rmpf", "-n", "--", "/bin/bash", jail, root, dir, "", "0", "--", "/usr/bin/true"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function detect(): Promise<Caps> {
  probe ??= Promise.resolve({
    bwrap: existsSync("/usr/bin/bwrap") || existsSync("/bin/bwrap") ? bwrapBase() : null,
    chroot: existsSync("/usr/bin/unshare") || existsSync("/bin/unshare") ? chrootWorks() : false,
    netns: runnable("unshare", ["-rn", "true"], 5_000),
  });
  return probe;
}

/** Writes the minimal /etc the bubblewrap jail needs, avoiding the host's own. */
function makeEtc(dir: string, network: boolean): string {
  const etc = join(dir, ".etc");
  mkdirSync(etc, { recursive: true });
  writeFileSync(join(etc, "passwd"), "root:x:0:0:root:/root:/bin/sh\nsandbox:x:1000:1000:sandbox:/sandbox:/bin/sh\n");
  writeFileSync(join(etc, "group"), "root:x:0:\nsandbox:x:1000:\n");
  writeFileSync(join(etc, "nsswitch.conf"), "hosts: files dns\npasswd: files\ngroup: files\n");
  writeFileSync(join(etc, "hosts"), "127.0.0.1 localhost\n::1 localhost\n");
  if (network && existsSync("/etc/resolv.conf")) {
    writeFileSync(join(etc, "resolv.conf"), readFileSync("/etc/resolv.conf"));
  } else {
    writeFileSync(join(etc, "resolv.conf"), "");
  }
  return etc;
}

/**
 * Builds the isolation wrapper for one run directory. `nodeModules` is mounted
 * read-only so require("exceljs") still resolves without exposing the project.
 */
export async function sandboxIsolation(
  dir: string,
  opts: { nodeModules?: string; roDirs?: string[] } = {},
): Promise<SandboxIsolation> {
  const network = process.env.QUILLON_SANDBOX_NETWORK === "1";
  if (process.env.QUILLON_SANDBOX_ISOLATION === "off") {
    return { mode: "none", prefix: [], network: true, detail: "isolation disabled by QUILLON_SANDBOX_ISOLATION=off" };
  }
  const caps = await detect();

  if (caps.bwrap) {
    const etc = makeEtc(dir, network);
    const scratch = join(dir, ".tmp");
    mkdirSync(scratch, { recursive: true });
    const prefix = [
      "bwrap",
      ...caps.bwrap,
      ...(network ? ["--share-net"] : []),
      "--bind",
      scratch,
      "/tmp",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--ro-bind",
      etc,
      "/etc",
      "--ro-bind-try",
      "/etc/ssl",
      "/etc/ssl",
      "--ro-bind-try",
      "/etc/alternatives",
      "/etc/alternatives",
      ...(opts.nodeModules ? ["--ro-bind-try", opts.nodeModules, "/node_modules"] : []),
      ...(opts.roDirs ?? []).flatMap((dir) => ["--ro-bind-try", dir, dir]),
      "--bind",
      dir,
      dir,
      "--chdir",
      dir,
      "--",
    ];
    return {
      mode: "bwrap",
      prefix,
      network,
      detail:
        "bubblewrap jail: read-only root, private /tmp, capabilities dropped, network " +
        (network ? "allowed" : "denied"),
    };
  }

  if (caps.chroot) {
    const root = join(dir, ".root");
    mkdirSync(root, { recursive: true });
    const jail = join(dir, ".jail.sh");
    writeFileSync(jail, JAIL_SCRIPT);
    const statusPath = join(tmpdir(), `quillon-jail-${randomUUID().slice(0, 12)}.status`);
    return {
      mode: "chroot",
      statusPath,
      prefix: [
        "unshare",
        "-rmpf",
        ...(network ? [] : ["-n"]),
        "--",
        "/bin/bash",
        jail,
        root,
        dir,
        opts.nodeModules ?? "",
        network ? "1" : "0",
        ...(opts.roDirs ?? []),
        "--",
      ],
      network,
      detail:
        "chroot jail in a user/mount/pid namespace: read-only /usr,/lib root, private /tmp, " +
        (hasSetpriv() ? "all capabilities dropped" : "capabilities NOT dropped (setpriv missing)") +
        ", network " +
        (network ? "allowed" : "denied"),
    };
  }

  if (caps.netns) {
    return {
      mode: "netns",
      prefix: ["unshare", "-rn", "--"],
      network,
      detail: "network namespace only: the filesystem is still the host's (install bubblewrap for a full jail)",
    };
  }
  return { mode: "none", prefix: [], network: true, detail: "no isolation available on this host" };
}

// A subprocess timeout is a resource limit, not a security boundary: unless the
// code runs inside an OS jail it can read what the platform can read and reach
// the network it can reach. Production therefore always requires isolation, and
// the unjailed escape hatch is honoured outside production only.
export function isolationRequired(): boolean {
  if (process.env.QUILLON_SANDBOX_REQUIRE_ISOLATION === "1") return true;
  if (process.env.NODE_ENV === "production") return true;
  return process.env.QUILLON_SANDBOX_ALLOW_UNJAILED !== "1";
}

// Only modes that hide the host filesystem count. "netns" gives the code a
// private network namespace but the host's filesystem stays visible, so it is a
// network control, not a code jail, and must never satisfy the requirement.
export function isolationSufficient(mode: IsolationMode): boolean {
  return mode === "bwrap" || mode === "chroot";
}

/** Human-readable reason a mode is refused, or null when it is acceptable. */
export function isolationRefusal(mode: IsolationMode): string | null {
  if (isolationSufficient(mode)) return null;
  if (mode === "netns") {
    return "a network namespace alone leaves the host filesystem readable; install bubblewrap for a real jail";
  }
  return "no filesystem-isolating jail is available; install bubblewrap or enable unprivileged user namespaces";
}
