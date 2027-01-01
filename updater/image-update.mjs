// Image mode never needs a checkout. Only the updater has access to this socket.
// Keep Docker's inspect data (especially Config.Env) out of logs and the shared state volume.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { request } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { createGzip } from "node:zlib";

const PROJECT = "com.docker.compose.project";
const SERVICE = "com.docker.compose.service";
const COMMIT = /^[0-9a-f]{40}$/;
const ID = /^[0-9a-f]{64}$/;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const STOP_SECONDS = 30;
const POLL_MS = 2000;

// Retry short worker ticks promptly. The fourth retry reaches the 15 s
// grace period on older web images. Keep run-update.sh's wait_idle in sync.
const EARLY_POLLS_MS = [2000, 3000, 5000, 5000];
export function busyPollMs(attempt, limit = 30_000) {
  return Math.min(EARLY_POLLS_MS[attempt] ?? limit, limit);
}

export function busyWaitMessage(reason) {
  return reason === "busy" ? "有任务在进行，等它结束再继续。" : "暂时无法确认网页服务状态，正在重试…";
}

// Same calendar and sequence rule as apps/web/lib/release-version.ts.
const TAG_RE = /^v(20\d{2})\.(0[1-9]|1[0-2])\.(0[1-9]|[12]\d|3[01])(?:\.([2-9]|[1-9]\d+))?$/;

export function isReleaseTag(value) {
  if (typeof value !== "string") return false;
  const match = TAG_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  return calendar.getUTCMonth() === month - 1 && calendar.getUTCDate() === day;
}

// Repository only. No scheme, credentials, flags, digest, or embedded tag.
export function isImageRepo(repo) {
  if (typeof repo !== "string" || !repo || repo.length > 255) return false;
  const parts = repo.split("/");
  if (parts.length > 1 && (/[.:]/.test(parts[0]) || parts[0] === "localhost")) {
    const registry = /^([a-z0-9.-]+)(?::([1-9]\d{0,4}))?$/.exec(parts.shift());
    if (!registry || Number(registry[2]) > 65535) return false;
    if (!registry[1].split(".").every((s) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))) return false;
  }
  return parts.every((part) => /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(part));
}

function dockerEngine(method, path, body) {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath: "/var/run/docker.sock", method, path, signal: AbortSignal.timeout(90000),
      headers: { "content-type": "application/json" },
    }, async (res) => {
      try {
        let data = "";
        res.setEncoding("utf8");
        for await (const chunk of res) {
          data += chunk;
          if (data.length > 8 * 1024 * 1024) throw Error("Docker response too large");
        }
        if (res.statusCode >= 300 && res.statusCode !== 304) {
          throw Object.assign(Error("Docker HTTP " + res.statusCode), { statusCode: res.statusCode });
        }
        resolve(data ? JSON.parse(data) : null);
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

const exec = promisify(execFile);
async function dockerCommand(args, timeout = 15000) {
  const result = exec("docker", args, { timeout, killSignal: "SIGKILL", encoding: "utf8" });
  result.child.stdin.end();
  return (await result).stdout;
}

// Stream into a private temp file. gzip can finish normally after pg_dump fails,
// so require BOTH the child exit code and the entire pipeline before publishing.
export async function backupDatabase(id, dir, stamp, spawnFn = spawn) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const files = await readdir(dir);
  const dumps = files.filter((s) => /^pre-update-\d{8}-\d{6}(?:-\d{3})?\.sql\.gz$/.test(s));
  for (const file of files) {
    if (/^pre-update-\d{8}-\d{6}(?:-\d{3})?\.sql\.gz\.tmp$/.test(file)) await rm(join(dir, file));
  }
  const name = "pre-update-" + stamp + ".sql.gz";
  const tmp = join(dir, name + ".tmp");
  const child = spawnFn("docker", ["exec", id, "pg_dump", "-U", "mediatrack", "-d", "mediatrack"], {
    stdio: ["ignore", "pipe", "ignore"], timeout: 3600000, killSignal: "SIGKILL",
  });
  const stream = pipeline(child.stdout, createGzip(), createWriteStream(tmp, { mode: 0o600, flags: "wx" }));
  try {
    const [[code]] = await Promise.all([once(child, "close"), stream]);
    if (code !== 0) throw Error("pg_dump failed");
    await rename(tmp, join(dir, name));
  } catch (error) {
    child.kill("SIGKILL");
    await stream.catch(() => {});
    await rm(tmp, { force: true });
    throw error;
  }
  for (const file of dumps.filter((s) => s !== name).sort().reverse().slice(4)) await rm(join(dir, file));
}

function createSpec(old, image) {
  const config = { ...old.Config, Image: image };
  if (config.Hostname === old.Id.slice(0, 12) || config.Hostname === old.Id) delete config.Hostname;
  // Copy network configuration only. Runtime endpoint IDs, assigned IPs and MACs
  // belong to the stopped container and cannot be shared with its replacement.
  const endpoints = {};
  for (const [name, network] of Object.entries(old.NetworkSettings.Networks)) {
    const endpoint = {};
    for (const key of ["Aliases", "IPAMConfig", "Links", "DriverOpts", "GwPriority"]) {
      if (network[key] != null) endpoint[key] = network[key];
    }
    endpoints[name] = endpoint;
  }
  if (!Object.keys(endpoints).length || old.HostConfig.AutoRemove) throw Error("unsafe web config");
  return { ...config, HostConfig: old.HostConfig, NetworkingConfig: { EndpointsConfig: endpoints } };
}

function dataVolume(c) {
  const mount = c.Mounts.find((m) => m.Destination === "/app/data");
  if (!mount?.Name || mount.Type !== "volume" || mount.RW === false) throw Error("missing writable /app/data");
  return mount.Name;
}

function webInProject(c, project) {
  return c?.Config?.Labels?.[PROJECT] === project && c.Config.Labels[SERVICE] === "web";
}

function hasConfiguredHealthcheck(container) {
  const test = container.Config?.Healthcheck?.Test;
  return Array.isArray(test) && test.length > 0 && test[0] !== "NONE";
}

function dockerReady(container) {
  const state = container.State;
  return state.Running === true && (state.Health?.Status === "healthy" ||
    (state.Health == null && !hasConfiguredHealthcheck(container)));
}

function seconds(value, fallback) {
  return /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= 86400 ? Number(value) : fallback;
}

export function createImageRunner(options) {
  const {
    repo, token, webBase = "http://web:3000", engine = dockerEngine, docker = dockerCommand,
    backup = (id, stamp) => backupDatabase(id, process.env.UPDATER_BACKUP_DIR || "/backups", stamp),
    fetch: webFetch = fetch, sleep: delay = sleep, now = Date.now,
    waitLimitMs = seconds(process.env.UPDATER_WAIT_LIMIT_S, 1800) * 1000, verifyLimitMs = 180000,
    pullLimitMs = seconds(process.env.UPDATER_PULL_LIMIT_S, 1800) * 1000,
  } = options;
  const inspect = (id) => engine("GET", "/containers/" + encodeURIComponent(id) + "/json");
  const optionalInspect = async (id) => {
    try {
      return await inspect(id);
    } catch (e) {
      if (e.statusCode === 404) return null;
      throw e;
    }
  };
  const action = (id, op) => engine("POST", "/containers/" + id + "/" + op);
  const stop = (id) => action(id, "stop?t=" + STOP_SECONDS);
  const remove = (id) => engine("DELETE", "/containers/" + id);
  const renameTo = (id, name) => action(id, "rename?name=" + encodeURIComponent(name));
  const projectName = async () => {
    const project = (await inspect(hostname())).Config.Labels[PROJECT];
    if (!project || !/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw Error("missing project");
    return project;
  };
  async function running(project, service) {
    const filters = { label: [PROJECT + "=" + project, SERVICE + "=" + service], status: ["running"] };
    const found = await engine("GET", "/containers/json?filters=" + encodeURIComponent(JSON.stringify(filters)));
    if (found.length !== 1 || !ID.test(found[0].Id)) throw Error("expected one running " + service);
    return found[0].Id;
  }
  async function commit(id) {
    const sha = (await docker(["exec", id, "cat", "/app/BUILD_COMMIT"])).trim();
    return COMMIT.test(sha) ? sha : null;
  }

  async function web(path, hold) {
    try {
      const res = await webFetch(webBase.replace(/\/$/, "") + "/api/" + path, {
        method: hold === undefined ? "GET" : "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: hold === undefined ? undefined : JSON.stringify({ hold }),
        redirect: "manual", signal: AbortSignal.timeout(5000),
      });
      const body = await res.text();
      return res.status === 200 ? body : null;
    } catch {
      return null;
    }
  }
  const release = () => web("update/hold", false);
  const hold = async () => (await web("update/hold", true)) === '{"hold":true}';

  async function drain(report, rollback = false) {
    if (!await hold()) return 40;
    const deadline = now() + waitLimitMs;
    let lastReason;
    let attempt = 0;
    let unanswered = 0;
    while (now() < deadline) {
      if (!await hold() && !rollback) return 40;
      const busy = await web("update/busy");
      if (busy === '{"busy":false}') return 0;
      const reason = busy === '{"busy":true}' ? "busy" : busy === null ? "unreachable" : "unexpected";
      if (rollback) {
        unanswered = reason === "busy" ? 0 : unanswered + 1;
        if (unanswered >= 2) break;
      } else if (reason !== lastReason) {
        report({ phase: "waiting", message: busyWaitMessage(reason) }, "==> BUSY_CHECK " + reason);
        lastReason = reason;
      }
      await delay(Math.min(busyPollMs(attempt++), Math.max(0, deadline - now())));
    }
    return 41;
  }

  async function healthy(id) {
    const deadline = now() + verifyLimitMs;
    do {
      const container = await inspect(id);
      const state = container.State;
      if (container.Id !== id || state.Running !== true || state.Health?.Status === "unhealthy") return false;
      const body = await web("health");
      if (body !== null) {
        // A 200 from a login page or a proxy is not the web readiness probe.
        try {
          if (JSON.parse(body)?.status !== "ok") return false;
        } catch {
          return false;
        }
        if (dockerReady(container)) return true;
      }
      await delay(POLL_MS);
    } while (now() < deadline);
    return false;
  }

  // All destructive operations target immutable container IDs. Never stop a
  // replacement deployed by a person while the updater was down.
  async function original(status, allowRemoved = false) {
    const { project, fromContainerId, fromImageId, originalName, backupName } = status;
    if (!ID.test(fromContainerId) || !IMAGE_ID.test(fromImageId) || !NAME.test(originalName) ||
        !NAME.test(backupName) || !backupName.startsWith(originalName + "-rollback-") ||
        project !== await projectName()) throw Error("invalid rollback metadata");
    const old = await optionalInspect(fromContainerId);
    if (!old && allowRemoved) return null;
    if (!webInProject(old, project) || old.Id !== fromContainerId || old.Image !== fromImageId ||
        !["/" + originalName, "/" + backupName].includes(old.Name)) throw Error("original web changed");
    return old;
  }

  async function recover(status) {
    const { originalName, newContainerId, project, toImageId } = status;
    let paused = false;
    try {
      const old = await original(status);
      const current = await optionalInspect(originalName);
      if (current && current.Id !== old.Id) {
        // Docker may have created the replacement just before a lost response
        // or crash. It cannot have been started until its ID was persisted.
        // A resolved tag can change between pull and create. If we already
        // have the exact created ID we can discard it even in that case.
        const ours = newContainerId
          ? current.Id === newContainerId
          : current.State.Status === "created" && current.Image === toImageId;
        if (!ours || !webInProject(current, project) || !ID.test(current.Id)) return 20;
        if (current.State.Running) {
          paused = true;
          await drain(null, true);
          await stop(current.Id);
        }
        await remove(current.Id);
      }
      if (old.Name !== "/" + originalName) await renameTo(old.Id, originalName);
      let snapshot = await inspect(old.Id);
      if (snapshot.Id !== old.Id || snapshot.Name !== "/" + originalName) return 20;
      if (snapshot.State.Running) {
        // Moby can finish an interrupted stop long after its grace period.
        // Await a stop by ID even if the first request never reached Docker.
        await stop(old.Id);
        snapshot = await inspect(old.Id);
      }
      if (snapshot.Id !== old.Id || snapshot.Name !== "/" + originalName || snapshot.State.Running !== false) return 20;
      await action(old.Id, "start");
      if (!await healthy(old.Id)) return 20;
      const restored = await inspect(originalName);
      return restored.Id === old.Id && dockerReady(restored) && dataVolume(restored) === dataVolume(old) ? 10 : 20;
    } catch {
      if (paused) await release();
      return 20;
    }
  }

  async function cleanup(status) {
    const current = await inspect(status.originalName);
    if (!webInProject(current, status.project) || current.Id !== status.newContainerId ||
        current.Image !== status.toImageId || !dockerReady(current)) throw Error("web changed");
    const old = await original(status, true);
    if (!old) return; // DELETE succeeded before a crash or lost response.
    if (old.Name !== "/" + status.backupName || old.State.Running) throw Error("backup changed");
    await remove(old.Id);
  }

  async function isRestored(status) {
    const project = await projectName();
    const current = await inspect(await running(project, "web"));
    return current.Image === status.fromImageId && current.Name === "/" + status.originalName &&
      webInProject(current, project) && dataVolume(current) === status.dataVolume && await healthy(current.Id);
  }

  async function update(tag, options) {
    const { report, expectedCommit } = typeof options === "function" ? { report: options } : options;
    if (!isReleaseTag(tag) || tag.length > 128 || !isImageRepo(repo)) return 2;
    const image = repo + ":" + tag;
    const stamp = new Date(now()).toISOString().replace(/[-:.Z]/g, "").replace("T", "-").replace(/(\d{3})$/, "-$1");
    let failure = 1;
    let held = false;
    let rollback;
    let step = "DISCOVERY";
    try {
      const project = await projectName();
      const id = await running(project, "web");
      const postgres = await running(project, "postgres");
      const old = await inspect(id);
      if (!old.State.Running || !webInProject(old, project) || old.Id !== id || !IMAGE_ID.test(old.Image)) return 1;
      const originalName = old.Name.slice(1);
      if (!NAME.test(originalName)) return 1;
      const fromCommit = await commit(id).catch(() => null);
      const state = {
        project, originalName, fromContainerId: id, fromImageId: old.Image, fromCommit,
        backupName: originalName + "-rollback-" + stamp, dataVolume: dataVolume(old),
      };
      step = "BACKUP";
      report({ phase: "backing_up", fromCommit, fromImageId: old.Image });
      await backup(postgres, stamp);

      step = "PULL";
      failure = 70;
      report({ phase: "building" });
      // Registry traffic goes through the Docker daemon, including its proxy.
      await docker(["pull", "--quiet", image], pullLimitMs);
      const pulled = await engine("GET", "/images/" + encodeURIComponent(image) + "/json");
      step = "VERIFY_REVISION";
      const revision = pulled.Config?.Labels?.["org.opencontainers.image.revision"] ?? null;
      if (!IMAGE_ID.test(pulled.Id) || (revision !== null && !COMMIT.test(revision))) throw Error("bad image metadata");
      if (expectedCommit != null && revision !== expectedCommit) throw Error("wrong release revision");
      Object.assign(state, { toImageId: pulled.Id, toCommit: revision });

      step = "PRE_SWAP";
      failure = 1;
      report({ toCommit: revision, holdPending: true });
      held = true;
      const gate = await drain(report);
      if (gate) return gate;
      if (await running(project, "web") !== id || await running(project, "postgres") !== postgres) return 1;
      const current = await inspect(id);
      if (current.Name !== old.Name || !current.State.Running || dataVolume(current) !== state.dataVolume ||
          current.State.StartedAt !== old.State.StartedAt) return 1;
      const spec = createSpec(current, image);

      // Synchronous write-then-rename through the server. No stop until this
      // succeeds, and no start until the replacement ID is on disk as well.
      report({ ...state, phase: "switching", holdPending: false });
      rollback = state;
      step = "STOP";
      await stop(id);
      held = false;
      step = "RENAME";
      await renameTo(id, state.backupName);
      step = "CREATE";
      const created = await engine("POST", "/containers/create?name=" + encodeURIComponent(originalName), spec);
      if (!ID.test(created.Id)) throw Error("missing replacement id");
      state.newContainerId = created.Id;
      report({ newContainerId: created.Id });
      const candidate = await inspect(created.Id);
      if (candidate.Image !== pulled.Id || dataVolume(candidate) !== state.dataVolume) throw Error("unexpected image or volume");
      step = "START";
      await action(created.Id, "start");

      report({ phase: "verifying" });
      step = "VERIFY_COMMIT";
      const actual = await commit(created.Id);
      const expected = expectedCommit ?? revision;
      if (!actual || (expected ? actual !== expected : actual === fromCommit)) throw Error("wrong BUILD_COMMIT");
      step = "VERIFY_HEALTH";
      if (!await healthy(created.Id)) throw Error("health failed");
      step = "VERIFY_CONTAINER";
      const serving = await inspect(originalName);
      if (serving.Id !== created.Id || !dockerReady(serving) || dataVolume(serving) !== state.dataVolume ||
          await running(project, "web") !== created.Id) throw Error("web changed");

      // Commit before removing the only rollback container. If killed during
      // cleanup, restart can retry deletion, never undo a completed update.
      report({ phase: "done", toCommit: actual, cleanupPending: true });
      rollback = null;
      try {
        await cleanup(state);
        report({ cleanupPending: false });
      } catch {
        report({}, "==> BACKUP_CONTAINER_CLEANUP_PENDING");
      }
      return 0;
    } catch {
      // A full status volume must never prevent rollback.
      try {
        report(rollback ? { phase: "switching", message: "新版本未通过检查，正在恢复原容器。" } : {}, "==> " + step + "_FAILED");
      } catch { /* the last durable checkpoint still identifies the original */ }
      return rollback ? await recover(rollback) : failure;
    } finally {
      if (held) await release();
    }
  }

  return { update, recover, release, cleanup, isRestored };
}
