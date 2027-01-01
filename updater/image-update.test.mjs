import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { backupDatabase, createImageRunner, isImageRepo } from "./image-update.mjs";

const repo = "ghcr.io/fancydirty/mediary-scout";
const tag = "v2026.12.31.2";
const oldId = "a".repeat(64);
const newId = "b".repeat(64);
const pgId = "c".repeat(64);
const fromImageId = "sha256:" + "d".repeat(64);
const toImageId = "sha256:" + "e".repeat(64);
const from = "1".repeat(40);
const to = "2".repeat(40);
const name = "cinema-web-1";
const labels = (service) => ({
  "com.docker.compose.project": "cinema",
  "com.docker.compose.service": service,
  "com.docker.compose.config-hash": "unchanged",
});

function fixture(fault = "") {
  const calls = [];
  const inspections = [];
  const saved = {};
  const history = [];
  const old = {
    Id: oldId, Image: fromImageId, Name: "/" + name, State: { Running: true },
    Config: {
      Hostname: oldId.slice(0, 12), Image: repo + ":latest",
      Labels: labels("web"), Env: ["SECRET=private", "HOSTNAME=0.0.0.0"], WorkingDir: "/app",
      ExposedPorts: { "3000/tcp": {} }, Healthcheck: { Test: ["CMD", "true"] },
    },
    HostConfig: {
      Binds: ["cinema_data:/app/data:rw", "cinema_state:/updater-state:ro"],
      PortBindings: { "3000/tcp": [{ HostPort: "3300" }] },
      RestartPolicy: { Name: "unless-stopped" }, NetworkMode: "cinema_default",
      ExtraHosts: ["host.docker.internal:host-gateway"], LogConfig: { Type: "json-file", Config: { "max-size": "10m" } },
    },
    Mounts: [{ Destination: "/app/data", Type: "volume", Name: "cinema_data", RW: true }],
    NetworkSettings: { Networks: {
      cinema_default: { Aliases: [name, "web"], IPAddress: "172.18.0.4", EndpointID: "stale", NetworkID: "net1" },
      private: { Aliases: ["movies"], IPAMConfig: { IPv4Address: "10.1.1.2" }, NetworkID: "net2" },
    } },
  };
  const containers = [old];
  const mutations = [];
  let body;
  let atStop;
  let atCleanup;
  const engine = async (method, path, data) => {
    const url = new URL(path, "http://docker");
    const parts = url.pathname.split("/").map(decodeURIComponent);
    if (method === "GET" && path === "/containers/" + hostname() + "/json") {
      calls.push("project");
      return { Config: { Labels: labels("updater") } };
    }
    if (url.pathname === "/containers/json") {
      const filters = JSON.parse(url.searchParams.get("filters"));
      if (!filters.label.includes("com.docker.compose.project=cinema")) throw Error("wrong project");
      const service = filters.label.find((v) => v.startsWith("com.docker.compose.service=")).split("=")[1];
      calls.push("find " + service);
      if (fault === "duplicate " + service) return [{ Id: oldId }, { Id: newId }];
      if (service === "postgres") return [{ Id: pgId }];
      return containers.filter((c) => c.State.Running).map(({ Id }) => ({ Id }));
    }
    if (parts[1] === "images") {
      calls.push("image");
      return { Id: toImageId, Config: { Labels: fault.startsWith("unlabelled") ? {} : {
        "org.opencontainers.image.revision": fault === "bad label" ? "unknown" : fault === "stale" ? from : to,
      } } };
    }
    if (url.pathname === "/containers/create") {
      mutations.push("create " + url.searchParams.get("name"));
      body = data;
      if (fault === "create") throw Error("create failed");
      containers.push({
        ...structuredClone(old), Name: "/" + url.searchParams.get("name"), Id: newId,
        Image: fault === "retagged" ? fromImageId : toImageId,
        Config: data, State: { Running: false, Status: "created" },
        ...(fault === "mount" ? { Mounts: [{ ...old.Mounts[0], Name: "wrong" }] } : {}),
      });
      if (fault === "lost create reply") throw Error("timeout");
      return { Id: newId };
    }
    const c = containers.find((item) => item.Id === parts[2] || item.Name === "/" + parts[2]);
    if (!c) throw Object.assign(Error("missing"), { statusCode: 404 });
    const which = c.Id === oldId ? "old" : "new";
    if (method === "GET" && parts[3] === "json") {
      calls.push("inspect " + which);
      inspections.push(parts[2]);
      return structuredClone(c);
    }
    if (method === "DELETE") {
      if (c.State.Running || url.searchParams.get("v")) throw Error("unsafe delete");
      if (c === old) atCleanup = structuredClone(saved);
      mutations.push("remove " + which);
      containers.splice(containers.indexOf(c), 1);
      return;
    }
    mutations.push(parts[3] + " " + which);
    if (parts[3] === "stop") {
      if (c === old) atStop = structuredClone(saved);
      c.State.Running = false;
    } else if (parts[3] === "rename") {
      if (fault === "rename" && c === old) throw Error("rename failed");
      c.Name = "/" + url.searchParams.get("name");
    } else if (parts[3] === "start") {
      if (fault === "restart" || (fault === "start" && c !== old)) throw Error("start failed");
      c.State.Running = true;
      c.State.Status = "running";
      if (c === old || fault !== "missing health") c.State.Health = { Status: "healthy" };
      if (c !== old && fault === "unhealthy") c.State.Health = { Status: "unhealthy" };
      if (c !== old && fault === "starting") c.State.Health = { Status: "starting" };
      if (c !== old && fault === "exited") c.State = { Running: false, Status: "exited" };
    } else throw Error(path);
  };
  let holds = 0;
  let polls = 0;
  let time = 0;
  const deps = {
    repo, token: "test-token", engine, waitLimitMs: 60000, verifyLimitMs: 4000,
    now: () => time, sleep: async (ms) => { time += ms; },
    docker: async (args, timeout) => {
      if (args[0] === "pull") {
        calls.push(["pull", args.at(-1), timeout]);
        if (fault === "pull") throw Error("failed to pull");
        return "";
      }
      if (args[0] === "exec" && args.slice(2).join(" ") === "cat /app/BUILD_COMMIT") {
        calls.push(args[1] === oldId ? "from" : "to");
        if (args[1] === oldId) return fault === "no stamp" ? "unknown" : from;
        return ["commit", "stale", "unlabelled unchanged"].includes(fault) ? from : to;
      }
      throw Error("unexpected command");
    },
    backup: async (id) => {
      calls.push(["backup", id]);
      if (fault === "backup") throw Error("pg_dump failed");
    },
    fetch: async (url, options) => {
      if (url === "http://web:3000/api/health") {
        const active = containers.find((c) => c.State.Running);
        calls.push(active === old ? "health old" : "health new");
        if (!active || (active !== old && fault === "health")) {
          return Response.json({ status: "degraded" }, { status: 503 });
        }
        if (active !== old && fault === "html") return new Response("<html>Login</html>", { status: 200 });
        if (active !== old && fault === "degraded") return Response.json({ status: "degraded" });
        return Response.json({ status: "ok" });
      }
      if (options.headers.authorization !== "Bearer test-token" || options.redirect !== "manual") throw Error("bad auth");
      if (url.endsWith("/hold") && options.method === "POST") {
        const { hold } = JSON.parse(options.body);
        calls.push(hold ? "hold" : "release");
        if (hold && (++holds === 2 && fault === "refresh" || fault === "hold")) return new Response("login");
        return Response.json({ hold });
      }
      calls.push("busy");
      if (fault === "busy") return Response.json({ busy: true });
      if (fault === "unexpected") return Response.json({ busy: "false" });
      if (fault === "unreachable") throw Error("unreachable");
      return Response.json({ busy: ++polls === 1 });
    },
  };
  const report = (patch) => {
    history.push(patch);
    Object.assign(saved, patch);
    if (fault === "disk full" && patch.phase === "switching") throw Error("disk full");
  };
  const runner = createImageRunner(deps);
  return {
    calls, inspections, saved, history, old, containers, mutations, runner, report, deps,
    run: (expectedCommit) => runner.update(tag, { report, expectedCommit }),
    snapshots: () => ({ body, atStop, atCleanup }),
  };
}

describe("image update transaction", () => {
  it("retries early, reports only changed wait reasons and swaps only on explicit idle", async () => {
    const f = fixture();
    const answers = [new Response("", { status: 500 }), new Response("login"), Response.json({ busy: true }),
      Response.json({ busy: true }), Response.json({ busy: true }), Response.json({ busy: false })];
    const waits = [], logs = [];
    const runner = createImageRunner({
      ...f.deps,
      fetch: async (url, opts) => url.endsWith("/busy") ? answers.shift() : f.deps.fetch(url, opts),
      sleep: async ms => { waits.push(ms); await f.deps.sleep(ms); },
    });
    expect(await runner.update(tag, (patch, line) => {
      f.report(patch);
      if (line) logs.push(line);
    })).toBe(0);
    expect(waits).toEqual([2000, 3000, 5000, 5000, 30000]);
    expect(f.history.filter(p => p.phase === "waiting").map(p => p.message)).toEqual([
      expect.stringContaining("重试"), expect.stringContaining("重试"), expect.stringContaining("有任务在进行"),
    ]);
    expect(logs).toEqual(["==> BUSY_CHECK unreachable", "==> BUSY_CHECK unexpected", "==> BUSY_CHECK busy"]);
  });

  it("swaps an idle instance without a waiting phase or a sleep", async () => {
    const f = fixture();
    const runner = createImageRunner({
      ...f.deps,
      fetch: async (url, opts) => url.endsWith("/busy") ? Response.json({ busy: false }) : f.deps.fetch(url, opts),
    });
    expect(await runner.update(tag, f.report)).toBe(0);
    expect(f.deps.now()).toBe(0);
    expect(f.history.some(p => p.phase === "waiting")).toBe(false);
  });

  it("backs up, pulls, drains and swaps only web, persisting both sides of the swap", async () => {
    const f = fixture();
    expect(await f.run()).toBe(0);
    const { body, atStop, atCleanup } = f.snapshots();
    expect(f.calls).toContain("project");
    expect(f.calls).toContain("find postgres");
    expect(f.calls).toContain("find web");
    expect(f.calls.filter((x) => Array.isArray(x) || ["hold", "busy", "from", "to", "health new"].includes(x))).toEqual([
      "from", ["backup", pgId], ["pull", repo + ":" + tag, expect.any(Number)],
      "hold", "hold", "busy", "hold", "busy", "to", "health new",
    ]);
    expect(f.mutations).toEqual(["stop old", "rename old", "create " + name, "start new", "remove old"]);
    expect(atStop).toMatchObject({
      phase: "switching", project: "cinema", originalName: name, fromContainerId: oldId,
      backupName: expect.stringMatching(/^cinema-web-1-rollback-/), fromImageId, toImageId, fromCommit: from, toCommit: to,
    });
    expect(atCleanup).toMatchObject({ phase: "done", cleanupPending: true, newContainerId: newId });
    expect(JSON.stringify(f.history)).not.toContain("private");
    expect(f.history.map((p) => p.phase).filter(Boolean)).toEqual(["backing_up", "building", "waiting", "switching", "verifying", "done"]);
    const { Hostname: _, ...config } = f.old.Config;
    expect(body).toMatchObject({ ...config, Image: repo + ":" + tag });
    expect(body).not.toHaveProperty("Hostname");
    expect(body.HostConfig).toEqual(f.old.HostConfig);
    expect(body.NetworkingConfig.EndpointsConfig).toEqual({
      cinema_default: { Aliases: [name, "web"] },
      private: { Aliases: ["movies"], IPAMConfig: { IPv4Address: "10.1.1.2" } },
    });
    expect(f.containers.map((c) => c.Id)).toEqual([newId]);
  });

  it.each(["no stamp", "unlabelled"])("accepts a verified new commit with %s and retains a custom hostname", async (fault) => {
    const f = fixture(fault);
    f.old.Config.Hostname = "my-cinema";
    expect(await f.run()).toBe(0);
    expect(f.saved.toCommit).toBe(to);
    expect(f.snapshots().body.Hostname).toBe("my-cinema");
  });

  it.each(["stale", "unlabelled"])("rejects %s images before hold when the release commit is known", async (fault) => {
    const f = fixture(fault);
    expect(await f.run(to)).toBe(70);
    expect(f.calls).toContain("image");
    expect(f.calls).not.toContain("hold");
    expect(f.mutations).toEqual([]);
    expect(f.containers).toEqual([f.old]);
    expect(f.old.State.Running).toBe(true);
  });

  it("accepts the release commit only after checking the running BUILD_COMMIT", async () => {
    const f = fixture();
    expect(await f.run(to)).toBe(0);
    expect(f.calls).toContain("to");
    expect(f.snapshots().atCleanup).toMatchObject({ phase: "done", toCommit: to });
    expect(f.containers.map((c) => c.Id)).toEqual([newId]);
  });

  it("restores the original when the label matches the release but the running BUILD_COMMIT does not", async () => {
    const f = fixture("commit");
    expect(await f.run(to)).toBe(10);
    expect(f.calls).toContain("to");
    expect(f.mutations).not.toContain("remove old");
    expect(f.containers).toEqual([f.old]);
    expect(f.old.State.Running).toBe(true);
  });

  it.each(["html", "degraded", "unhealthy", "exited"])("rolls back immediately on %s candidate health", async (fault) => {
    const f = fixture(fault);
    const sleeps = [];
    const runner = createImageRunner({
      ...f.deps,
      sleep: async (ms) => {
        if (f.mutations.includes("start new") && !f.mutations.includes("remove new")) sleeps.push(ms);
        await f.deps.sleep(ms);
      },
    });
    expect(await runner.update(tag, f.report)).toBe(10);
    expect(sleeps).toEqual([]);
    expect(f.mutations).not.toContain("remove old");
    expect(f.mutations).toContain("remove new");
    expect(f.containers).toEqual([f.old]);
    expect(f.old.State.Running).toBe(true);
    expect(f.calls).toContain("health old");
  });

  it("waits for Docker health on the exact candidate ID even when HTTP is already ready", async () => {
    const f = fixture("starting");
    const runner = createImageRunner({
      ...f.deps,
      sleep: async (ms) => {
        await f.deps.sleep(ms);
        const candidate = f.containers.find((c) => c.Id === newId);
        if (candidate) candidate.State.Health.Status = "healthy";
      },
    });
    expect(await runner.update(tag, f.report)).toBe(0);
    expect(f.containers[0].State.Health.Status).toBe("healthy");
    // One pre-start ID inspection and at least two checks after start.
    expect(f.inspections.filter((id) => id === newId).length).toBeGreaterThanOrEqual(3);
  });

  it("times out and rolls back when configured Docker health is missing despite successful HTTP probes", async () => {
    const f = fixture("missing health");
    expect(await f.run()).toBe(10);
    expect(f.calls.filter((call) => call === "health new")).toHaveLength(2);
    expect(f.mutations).not.toContain("remove old");
    expect(f.mutations.slice(-4)).toEqual(["stop new", "remove new", "rename old", "start old"]);
    expect(f.containers).toEqual([f.old]);
    expect(f.old.State.Running).toBe(true);
    expect(f.calls).toContain("health old");
  });

  it.each([undefined, { Test: [] }, { Test: ["NONE"] }])("accepts HTTP readiness with no enabled healthcheck (%j)", async (healthcheck) => {
    const f = fixture("missing health");
    f.old.Config.Healthcheck = healthcheck;
    expect(await f.run()).toBe(0);
    expect(f.mutations.at(-1)).toBe("remove old");
  });

  it.each([
    ["pull", 70], ["bad label", 70], ["hold", 40], ["refresh", 40], ["busy", 41],
    ["unexpected", 41], ["unreachable", 41], ["backup", 1], ["duplicate web", 1], ["duplicate postgres", 1],
  ])("never swaps on %s", async (fault, code) => {
    const f = fixture(fault);
    expect(await f.run()).toBe(code);
    expect(f.mutations).toEqual([]);
    if (code === 70 || code === 1) expect(f.calls).not.toContain("hold");
    else expect(f.calls.at(-1)).toBe("release");
  });

  it("will not stop web when the journal cannot be saved", async () => {
    const f = fixture("disk full");
    expect(await f.run()).not.toBe(0);
    expect(f.mutations).toEqual([]);
    expect(f.calls.at(-1)).toBe("release");
  });

  it.each(["rename", "create", "lost create reply", "retagged", "start", "health", "mount", "commit", "unlabelled unchanged"])("rolls back %s without another pull", async (fault) => {
    const f = fixture(fault);
    expect(await f.run()).toBe(10);
    expect(f.calls.filter((x) => x[0] === "pull")).toHaveLength(1);
    expect(f.containers).toEqual([f.old]);
    expect(f.old).toMatchObject({ Name: "/" + name, State: { Running: true } });
    expect(f.calls).toContain("health old");
    expect(f.mutations).not.toContain("remove old");
    if (fault === "retagged") expect(f.mutations).not.toContain("start new");
    if (fault === "health") expect(f.mutations.slice(-4)).toEqual(["stop new", "remove new", "rename old", "start old"]);
  });

  it("can repeat cleanup after the original was removed but the last status write was interrupted", async () => {
    const f = fixture();
    expect(await f.run()).toBe(0);
    f.mutations.length = 0;
    await expect(f.runner.cleanup(f.snapshots().atCleanup)).resolves.toBeUndefined();
    expect(f.mutations).toEqual([]);
  });

  it("returns 20 and keeps the original if it cannot be restarted", async () => {
    const f = fixture("restart");
    expect(await f.run()).toBe(20);
    expect(f.containers).toEqual([f.old]);
    expect(f.old.State.Running).toBe(false);
  });

  it.each(["before stop", "stopped", "renamed", "created", "verifying", "restored"])("resumes safely when interrupted at %s", async (point) => {
    const f = fixture("health");
    await f.run();
    const { atStop, body } = f.snapshots();
    f.mutations.length = f.calls.length = 0;
    f.old.State.Running = point === "before stop" || point === "restored";
    if (["renamed", "created", "verifying"].includes(point)) f.old.Name = "/" + atStop.backupName;
    if (["created", "verifying"].includes(point)) {
      f.containers.push({ ...f.old, Id: newId, Image: toImageId, Config: body, Name: "/" + name,
        State: { Running: point === "verifying", Status: point === "verifying" ? "running" : "created" } });
    }
    const status = point === "verifying" ? { ...atStop, phase: "verifying", newContainerId: newId } : atStop;
    expect(await f.runner.recover(status)).toBe(10);
    if (point === "before stop") expect(f.mutations).toEqual(["stop old", "start old"]);
    expect(f.containers).toEqual([f.old]);
    expect(f.old.Name).toBe("/" + name);
    expect(f.old.State.Running).toBe(true);
    expect(f.calls).toContain("health old");
    expect(f.calls.filter(Array.isArray)).toEqual([]);
  });

  it("refuses to remove another deployment under the original name", async () => {
    const f = fixture("health");
    await f.run();
    f.old.Name = "/" + f.saved.backupName;
    f.old.State.Running = false;
    f.containers.push({ ...f.old, Id: pgId, Name: "/" + name, State: { Running: true } });
    f.mutations.length = 0;
    expect(await f.runner.recover(f.saved)).toBe(20);
    expect(f.mutations).toEqual([]);
  });

  it.each([29_000, 33_000, 45_000])("synchronizes with an interrupted Docker stop completing at %i ms", async (finishAt) => {
    const f = fixture();
    const checkpoint = {
      phase: "switching", project: "cinema", originalName: name, fromContainerId: oldId,
      backupName: name + "-rollback-test", fromImageId, toImageId, dataVolume: "cinema_data",
    };
    const advance = async (ms) => {
      await f.deps.sleep(ms);
      if (!f.calls.includes("daemon stopped old") && f.deps.now() >= finishAt) {
        f.old.State = { Running: false, Status: "exited" };
        f.calls.push("daemon stopped old");
      }
    };
    const runner = createImageRunner({
      ...f.deps, sleep: advance,
      engine: async (method, path) => {
        // A second stop waits for the daemon to finish the first one.
        if (method === "POST" && path.startsWith("/containers/" + oldId + "/stop")) {
          await advance(Math.max(0, finishAt - f.deps.now()));
        }
        if (method === "POST" && path === "/containers/" + oldId + "/start") f.calls.push("start old");
        return f.deps.engine(method, path);
      },
    });
    expect(await runner.recover(checkpoint)).toBe(10);
    // Even if recovery returned early, the outstanding stop still completes.
    await advance(finishAt);
    expect(f.old.State.Running).toBe(true);
    expect(f.mutations).toEqual(["stop old", "start old"]);
    expect(f.calls.slice(f.calls.indexOf("daemon stopped old"))).toEqual([
      "daemon stopped old", "inspect old", "start old", "inspect old", "health old", "inspect old",
    ]);
  });

  it("rejects bad tags and repositories before Docker", async () => {
    const f = fixture();
    for (const bad of ["v2026.02.29", "v2026.12.31.1", "main", tag + ";id"]) {
      expect(await f.runner.update(bad, f.report)).toBe(2);
    }
    for (const bad of ["", "https://host/image", "-e", "host/name:tag", "host/../x", "host/name\n",
      "user@host/name", "host:99999/name", "a/b c", "a/$(id)", "a/b;id", "host//a", "host/a@sha256:123"]) {
      expect(isImageRepo(bad)).toBe(false);
      expect(await createImageRunner({ ...f.deps, repo: bad }).update(tag, f.report)).toBe(2);
    }
    for (const good of [repo, "docker.io/user/mediary-scout", "localhost:5000/group/team__one/web"]) {
      expect(isImageRepo(good)).toBe(true);
    }
    expect(f.calls).toEqual([]);
  });
});

describe("image mode pg_dump", () => {
  it("publishes only successful gzip streams and retains the newest five private backups", async () => {
    const dir = mkdtempSync(join(tmpdir(), "image-backup-"));
    try {
      const spawn = vi.fn(() => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.kill = vi.fn();
        setImmediate(() => {
          child.stdout.end("database contents");
          child.emit("close", spawn.mock.calls.length === 1 ? 1 : 0);
        });
        return child;
      });
      const dump = () => backupDatabase(pgId, dir, "20261231-120000", spawn);
      await expect(dump()).rejects.toThrow();
      expect(readdirSync(dir)).toEqual([]);
      for (let n = 1; n <= 5; n++) writeFileSync(join(dir, "pre-update-20261230-12000" + n + ".sql.gz"), "");
      await dump();
      expect(spawn.mock.calls[0].slice(0, 2)).toEqual(["docker", ["exec", pgId, "pg_dump", "-U", "mediatrack", "-d", "mediatrack"]]);
      expect(readdirSync(dir)).toHaveLength(5);
      expect(readdirSync(dir)).not.toContain("pre-update-20261230-120001.sql.gz");
      const file = join(dir, "pre-update-20261231-120000.sql.gz");
      expect(gunzipSync(readFileSync(file)).toString()).toBe("database contents");
      if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
