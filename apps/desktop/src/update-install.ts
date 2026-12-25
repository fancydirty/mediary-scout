import { execFile, spawn, type ChildProcess } from "node:child_process";
import type { Dirent } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { appVersionFromTag } from "./release-version.js";
import type { PreparedUpdate } from "./silent-update.js";

export const UPDATES_DIR_NAME = ".desktop-updates";

export function bootOkReceiptPath(userData: string, version: string): string {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("无效的启动回执版本号");
  return path.join(userData, UPDATES_DIR_NAME, `boot-ok-${version}`);
}

const execute = promisify(execFile);

export async function stopServerForUpdate(server: ChildProcess, timeoutMs = 4_500) {
  if (server.exitCode !== null || server.signalCode !== null) throw new Error("本机服务已退出");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("本机服务未能及时停止")), timeoutMs);
    function finish(error?: Error) {
      clearTimeout(timer);
      server.off("exit", exited);
      server.off("error", finish);
      if (error) reject(error);
      else resolve();
    }
    function exited(code: number | null, signal: NodeJS.Signals | null) {
      // Next's standalone cleanup exits with 128 + SIGTERM after closing
      // its listeners. Node can also report the signal directly.
      finish(code === 0 || code === 143 || signal === "SIGTERM" ? undefined : new Error("本机服务异常退出"));
    }
    server.once("exit", exited);
    server.once("error", finish);
    try {
      if (!server.kill("SIGTERM")) finish(new Error("无法停止本机服务"));
    } catch (error) {
      finish(error as Error);
    }
  });
}

/** Apple's sqlite3 uses the online backup API, including committed WAL pages.
 * The filename in the dot command is constant. User paths are argv/cwd only. */
export async function backupDatabase(database: string, tag: string) {
  if (!appVersionFromTag(tag) || !(await lstat(database)).isFile()) throw new Error("升级备份路径无效");
  const dir = path.dirname(database);
  const temp = await mkdtemp(path.join(dir, ".pre-update-"));
  const prefix = path.basename(database) + ".pre-update-";
  const output = path.join(dir, prefix + tag + ".bak");
  try {
    const sqlite = (...args: string[]) => execute("/usr/bin/sqlite3",
      ["-batch", "-bail", "-init", "/dev/null", ...args], { cwd: temp, timeout: 120_000 });
    await sqlite("-readonly", database, ".backup snapshot.db");
    const file = path.join(temp, "snapshot.db");
    // A WAL-mode copy may need a writable directory just to open read-only.
    // Make the backup independently readable without any -wal/-shm sidecar.
    if ((await sqlite(file, "PRAGMA journal_mode=DELETE; PRAGMA integrity_check;")).stdout.trim() !== "delete\nok") {
      throw new Error("升级备份校验失败");
    }
    await chmod(file, 0o600);
    const fd = await open(file, "r");
    try { await fd.sync(); } finally { await fd.close(); }
    await rename(file, output);
    const directory = await open(dir, "r");
    try { await directory.sync(); } finally { await directory.close(); }
    const previous = (await readdir(dir, { withFileTypes: true })).filter(f => f.isFile() &&
      f.name.startsWith(prefix) && f.name.endsWith(".bak") && appVersionFromTag(f.name.slice(prefix.length, -4)) &&
      path.join(dir, f.name) !== output);
    const dated = await Promise.all(previous.map(async f => {
      const file = path.join(dir, f.name);
      return { file, time: (await lstat(file)).mtimeMs };
    }));
    for (const { file } of dated.sort((a, b) => b.time - a.time || b.file.localeCompare(a.file)).slice(2)) await rm(file);
    return output;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// The two same-volume moves are individually atomic. Retain the previous bundle
// until the newly launched app writes its boot-ok receipt after passing /api/health.
// On launch error, crash or timeout, restore previous before attempting to reopen.
// Only positional parameters carry paths. The renderer has no control over them.
// Pure POSIX /bin/sh + base macOS tools only (zero Xcode CLT dependency).
export const SWAP_APP = String.raw`
pid=$1
target=$2
staged=$3
opener=$4
receipt=$5
max_polls=180
[ $# -ge 6 ] && [ -n "$6" ] && max_polls=$6
poll_interval=0.25
[ $# -ge 7 ] && [ -n "$7" ] && poll_interval=$7
previous="$target.prev-$pid"
failed="$target.failed-$pid"
[ -n "$receipt" ] && [ -d "$target" ] && [ ! -L "$target" ] || exit 1
/bin/rm -f "$receipt"
if [ -e "$previous" ] || [ -L "$previous" ] || ! /bin/mv "$target" "$previous"; then
  "$opener" -n "$target" || :
  exit 1
fi
target_procs() {
  /bin/ps -axo pid=,comm= 2>/dev/null | TARGET_PREFIX="$target/Contents/" SELF_PID="$$" /usr/bin/awk '
    BEGIN { p = ENVIRON["TARGET_PREFIX"]; self = ENVIRON["SELF_PID"] }
    {
      proc_pid = $1
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
      if (proc_pid != self && index($0, p) == 1) print proc_pid
    }
  ' || :
}
rollback() {
  trap - HUP INT TERM
  if [ -e "$previous" ] || [ -L "$previous" ]; then
    if [ -e "$target" ] || [ -L "$target" ]; then
      /bin/rm -rf "$failed"
      /bin/mv "$target" "$failed" || exit 1
    fi
    if /bin/mv "$previous" "$target"; then
      /bin/rm -rf "$failed"
      "$opener" -n "$target" || :
    fi
  fi
  exit 1
}
trap rollback HUP INT TERM
/bin/mv "$staged" "$target" || rollback
if ! "$opener" -n "$target"; then
  /bin/mv "$target" "$staged" 2>/dev/null || :
  rollback
fi
ready=0
seen_alive=0
dead_checks=0
i=0
while [ "$i" -lt "$max_polls" ]; do
  if [ -f "$receipt" ] && [ ! -L "$receipt" ]; then
    ready=1
    break
  fi
  if [ "$max_polls" -ge 8 ] && [ $((i % 4)) -eq 3 ]; then
    alive=$(target_procs)
    if [ -n "$alive" ]; then
      seen_alive=1
      dead_checks=0
    elif [ "$seen_alive" -eq 1 ]; then
      dead_checks=$((dead_checks + 1))
      if [ "$dead_checks" -ge 3 ]; then
        break
      fi
    fi
  fi
  /bin/sleep "$poll_interval"
  i=$((i + 1))
done
if [ "$ready" -ne 1 ] && [ -f "$receipt" ] && [ ! -L "$receipt" ]; then
  ready=1
fi
if [ "$ready" -ne 1 ]; then
  pids=$(target_procs)
  if [ -n "$pids" ]; then
    for p in $pids; do /bin/kill -TERM "$p" 2>/dev/null || :; done
    /bin/sleep 0.5
    pids=$(target_procs)
    for p in $pids; do /bin/kill -KILL "$p" 2>/dev/null || :; done
  fi
  if [ -f "$receipt" ] && [ ! -L "$receipt" ]; then
    ready=1
  else
    rollback
  fi
fi
trap - HUP INT TERM
/bin/rm -f "$receipt"
/bin/rm -rf "$previous"
/bin/rmdir "$(/usr/bin/dirname "$staged")" 2>/dev/null || :
`;

export const INSTALL_SCRIPT = String.raw`
set -eu
while kill -0 "$1" 2>/dev/null; do /bin/sleep 0.2; done
# Recheck staged code after the parent is gone, before touching the old app.
if [ -L "$3" ] || ! /usr/bin/codesign --verify --deep --strict "$3" ||
   ! /usr/bin/codesign --verify --strict "$5" "$3" ||
   [ "$(/usr/bin/plutil -extract CFBundleShortVersionString raw -o - "$3/Contents/Info.plist")" != "$6" ]; then
  "$4" -n "$2" || :
  exit 1
fi
boot_polls=180
[ $# -ge 8 ] && [ -n "$8" ] && boot_polls=$8
boot_interval=0.25
[ $# -ge 9 ] && [ -n "$9" ] && boot_interval=$9
set -- "$1" "$2" "$3" "$4" "$7" "$boot_polls" "$boot_interval"
` + SWAP_APP;

async function launchHelper(update: PreparedUpdate, receipt: string) {
  const child = spawn("/bin/sh", ["-c", INSTALL_SCRIPT, "mediary-update", String(process.pid),
    update.targetApp, update.stagedApp, "/usr/bin/open", update.requirement, update.version, receipt, "180", "0.25"], {
    detached: true, stdio: "ignore", cwd: "/", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

async function listPartitionDatabases(userData: string, explicitPartition?: string): Promise<string[]> {
  const cinemasDir = path.join(userData, "cinemas");
  const found = new Set<string>();
  let entries: Dirent[];
  try {
    entries = await readdir(cinemasDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") entries = [];
    else throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^cinema_[a-f0-9]{32}$/.test(entry.name)) continue;
    const dbPath = path.join(cinemasDir, entry.name, "cinema.sqlite");
    try {
      const info = await lstat(dbPath);
      if (!info.isFile()) throw new Error("托管片库数据库路径异常");
      found.add(dbPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  if (explicitPartition && /^[a-f0-9]{32}$/.test(explicitPartition)) {
    const dbPath = path.join(cinemasDir, "cinema_" + explicitPartition, "cinema.sqlite");
    if (!found.has(dbPath)) {
      try {
        const info = await lstat(dbPath);
        if (!info.isFile()) throw new Error("托管片库数据库路径异常");
        found.add(dbPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  return [...found].sort();
}

export async function installPreparedUpdate(update: PreparedUpdate, input: {
  userData: string; partition?: string | undefined; server: ChildProcess;
  stopPlayer: () => Promise<void>;
  launch?: (update: PreparedUpdate, receipt: string) => Promise<void>;
}) {
  const receipt = bootOkReceiptPath(input.userData, update.version);
  await input.stopPlayer();
  await stopServerForUpdate(input.server);
  await backupDatabase(path.join(input.userData, "mediary.db"), update.tag);
  // Scan all persisted managed partitions on disk instead of trusting the
  // transient playback permit (which clears partition after lease expiry).
  // Backups remain *inside* each partition so revocation removes every copy.
  for (const cinemaDb of await listPartitionDatabases(input.userData, input.partition)) {
    await backupDatabase(cinemaDb, update.tag);
  }
  await mkdir(path.dirname(receipt), { recursive: true, mode: 0o700 });
  await rm(receipt, { force: true });
  await (input.launch ?? launchHelper)(update, receipt);
}
