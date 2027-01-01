import { EventEmitter, once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import fs, { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname as machineHostname, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { spawn as spawnChild } from "node:child_process";

const spawnProbe = () => spawnChild("sh", ["-c", "command -v flock >/dev/null 2>&1"], { stdio: "ignore" });
import { describe, expect, it, vi } from "vitest";
import { parseReleaseTag } from "../apps/web/lib/release-version.ts";
import { createImageRunner } from "./image-update.mjs";
import {
  createUpdater,
  createUpdaterHttp,
  interpretBusyResponse,
  isReleaseTag,
  performTunnel,
  readComposeProject,
  readLimitedBody,
  holdRepoLock,
  runComposeTunnel,
} from "./server.mjs";

const SAMPLES = [
  "v2026.09.28",
  "v2026.09.28.2",
  "v2026.09.28.10",
  "v2028.02.29",
  "v1.4.1",
  "2026.09.28",
  "v2026.9.28",
  "v2026.13.01",
  "v2026.09.28.0",
  "v2026.09.28.02",
  "main",
  "v2026.09.28;rm -rf /",
  "",
  "v2026.02.31",
  "v2026.02.29",
  "v2026.04.31",
  "v2026.11.31",
  "v0000.02.29",
  "v0008.02.29",
  "v1999.12.31",
  "v2100.01.01",
  "v2000.02.29",
  "v2099.12.31",
];

function fakeRunner(lines, code) {
  return (_tag, onLine) =>
    new Promise((resolve) => {
      for (const line of lines) onLine(line);
      resolve(code);
    });
}

function make(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "updater-"));
  const updater = createUpdater({
    stateDir: dir,
    runUpdate:
      opts.runUpdate ??
      fakeRunner(
        ["==> STEP backing_up", "==> STEP building", "==> STEP switching", "==> STEP verifying", "==> DONE v2026.10.02"],
        0,
      ),
    acquisitionsRunning: opts.acquisitionsRunning ?? (async () => false),
    sleep: opts.sleep ?? (async () => {}),
    now: () => "2026-10-02T20:00:00.000Z",
    waitPollMs: opts.waitPollMs ?? 1,
    waitLimitMs: opts.waitLimitMs ?? 1000,
    repoCommit: () => "a".repeat(40),
    repoDir: opts.repoDir,
    writeTunnelEnv: opts.writeTunnelEnv,
    composeProject: opts.composeProject,
    runCompose: opts.runCompose,
    acquireRepoLock: opts.acquireRepoLock,
  });
  return { updater, dir };
}

function call(port, { method, path, token, body }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function withServer(updater, token, fn) {
  const server = createServer(createUpdaterHttp(updater, token));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  try {
    return await fn(typeof address === "object" && address ? address.port : 0);
  } finally {
    server.close();
    await once(server, "close");
  }
}

describe("updater", () => {
  it("accepts the same tags as the web release parser", () => {
    for (const sample of SAMPLES) {
      expect(isReleaseTag(sample)).toBe(parseReleaseTag(sample) !== null);
    }
  });

  it("runs an update to done and persists the status", async () => {
    const { updater, dir } = make();
    expect(updater.start("v2026.10.02").accepted).toBe(true);
    await updater.idle();
    expect(updater.status()).toMatchObject({ phase: "done", targetTag: "v2026.10.02" });
    expect(JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).phase).toBe("done");
  });

  it("reports the deploy folder's commit with every status", () => {
    const { updater } = make();
    expect(updater.status().repoCommit).toBe("a".repeat(40));
  });

  it("refuses a non-release ref", () => {
    const { updater } = make();
    expect(updater.start("main")).toEqual({ accepted: false, reason: "bad_tag" });
    expect(updater.start("v2026.10.02; rm -rf /")).toEqual({ accepted: false, reason: "bad_tag" });
    for (const sample of SAMPLES) {
      if (parseReleaseTag(sample)) continue;
      expect(updater.start(sample)).toEqual({ accepted: false, reason: "bad_tag" });
    }
  });

  it("refuses a second update while one is running", async () => {
    const { updater } = make();
    updater.start("v2026.10.02");
    expect(updater.start("v2026.10.02")).toEqual({ accepted: false, reason: "busy" });
    await updater.idle();
  });

  it("maps exit 10 to rolled_back, and says the old version never stopped when the build failed", async () => {
    const { updater } = make({ runUpdate: fakeRunner(["==> STEP building", "==> BUILD_FAILED"], 10) });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(updater.status()).toMatchObject({
      phase: "rolled_back",
      message: "新版本构建没成功，原来的版本一直在运行，没有受影响。",
    });
  });

  it("maps a failed check after the swap to rolled_back with the rollback message", async () => {
    const { updater } = make({
      runUpdate: fakeRunner(["==> STEP switching", "==> STEP verifying", "==> VERIFY_FAILED", "==> ROLLED_BACK"], 10),
    });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(updater.status()).toMatchObject({
      phase: "rolled_back",
      message: "新版本没通过自检，已自动回到原来的版本，一切照常。",
    });
  });

  it("maps exit 30 (edited files in the deploy folder) to a failed update that says why", async () => {
    const { updater } = make({ runUpdate: fakeRunner(["==> LOCAL_CHANGES", " M docker-compose.yml"], 30) });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(updater.status().phase).toBe("failed");
    expect(updater.status().message).toContain("部署目录里有改过的文件");
  });

  it("waits for tasks, and gives up after the limit", async () => {
    const { updater } = make({ acquisitionsRunning: async () => true, waitLimitMs: 0 });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(updater.status()).toMatchObject({ phase: "failed", message: "有任务一直没结束，这次先不更新了。" });
  });

  it("says a task is in progress after a positive probe, until the next probe", async () => {
    let seen = "";
    const { updater } = make({
      waitLimitMs: 10_000,
      acquisitionsRunning: async () => !seen,
      sleep: async () => { seen = updater.status().message; },
    });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(seen).toBe("有任务在进行，等它结束再继续。");
    expect(updater.status().phase).toBe("done");
  });

  it("loads a status persisted as building as failed", () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({
        phase: "building",
        targetTag: "v2026.10.02",
        fromCommit: "c".repeat(40),
        startedAt: "2026-10-02T19:00:00.000Z",
        finishedAt: null,
        message: "正在构建新版本，构建期间一切照常。",
        logTail: "",
      }),
    );
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: fakeRunner([], 0),
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
    });
    expect(updater.status()).toMatchObject({
      phase: "failed",
      message: "更新被中断了，原来的版本仍在运行。",
      finishedAt: "2026-10-02T20:00:00.000Z",
    });
    expect(JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).phase).toBe("failed");
  });

  it("after a restart during the swap, goes back to the recorded commit", async () => {
    for (const phase of ["switching", "verifying"]) {
      const dir = mkdtempSync(join(tmpdir(), "updater-"));
      writeFileSync(
        join(dir, "status.json"),
        JSON.stringify({ phase, targetTag: "v2026.10.02", fromCommit: "c".repeat(40), startedAt: "x", finishedAt: null, message: "", logTail: "" }),
      );
      const calls = [];
      const updater = createUpdater({
        stateDir: dir,
        runUpdate: (args, onLine) => {
          calls.push(args);
          onLine("==> ROLLED_BACK");
          return Promise.resolve(10);
        },
        acquisitionsRunning: async () => false,
        sleep: async () => {},
        now: () => "2026-10-02T20:00:00.000Z",
        waitPollMs: 1,
        waitLimitMs: 1000,
        repoCommit: () => "a".repeat(40),
      });
      // Busy while the rollback runs: a new update must not start on top of it.
      expect(updater.start("v2026.10.03")).toEqual({ accepted: false, reason: "busy" });
      await updater.idle();
      expect(calls).toEqual([["rollback", "c".repeat(40)]]);
      expect(updater.status()).toMatchObject({
        phase: "rolled_back",
        message: "更新中途被打断，已自动回到原来的版本，一切照常。",
        finishedAt: "2026-10-02T20:00:00.000Z",
      });
      expect(updater.status().logTail).toContain("==> ROLLED_BACK");
    }
  });

  it("keeps the phase past the swap when the rollback prints a waiting step, so a restart still rolls back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    let fed = () => {};
    const feeding = new Promise((resolve) => {
      fed = resolve;
    });
    const options = {
      stateDir: dir,
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
    };
    const first = createUpdater({
      ...options,
      runUpdate: (_tag, onLine) => {
        for (const line of [
          `==> FROM ${"c".repeat(40)}`,
          "==> STEP backing_up",
          "==> STEP building",
          "==> STEP switching",
          "==> STEP verifying",
          "==> VERIFY_FAILED — rolling back to c",
          "==> STEP waiting",
          "==> STEP building",
        ]) {
          onLine(line);
        }
        fed();
        // The updater is killed here: the runner never finishes.
        return new Promise(() => {});
      },
    });
    first.start("v2026.10.02");
    await feeding;
    expect(first.status().phase).toBe("switching");
    expect(JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).phase).toBe("switching");
    const calls = [];
    const second = createUpdater({
      ...options,
      runUpdate: (args, onLine) => {
        calls.push(args);
        onLine("==> ROLLED_BACK");
        return Promise.resolve(10);
      },
    });
    await second.idle();
    expect(calls).toEqual([["rollback", "c".repeat(40)]]);
  });

  it("saves the log tail after every line, so a restart keeps the lines right before it", async () => {
    let seen = null;
    let updater;
    const made = make({
      runUpdate: (_tag, onLine) => {
        onLine("==> STEP building");
        onLine("#12 [web 4/9] RUN npm ci");
        onLine("==> BUSY_CHECK busy");
        seen = JSON.parse(readFileSync(join(made.dir, "status.json"), "utf8"));
        return new Promise(() => {});
      },
    });
    updater = made.updater;
    updater.start("v2026.10.02");
    for (let tries = 0; tries < 50 && !seen; tries += 1) await new Promise((resolve) => setTimeout(resolve, 1));
    // Neither line is a step: both must already be in the file a restart would read.
    expect(seen.logTail.split("\n").slice(-2)).toEqual(["#12 [web 4/9] RUN npm ci", "==> BUSY_CHECK busy"]);
    expect(updater.status().logTail.endsWith("==> BUSY_CHECK busy")).toBe(true);
  });

  it("says the old version is coming back as soon as the new one fails its check or its start", async () => {
    for (const failure of ["==> VERIFY_FAILED — rolling back to c", "==> UP_FAILED — rolling back to c"]) {
      let seen = null;
      let updater;
      const made = make({
        runUpdate: (_tag, onLine) => {
          onLine(`==> FROM ${"c".repeat(40)}`);
          onLine("==> STEP switching");
          onLine("==> STEP verifying");
          onLine(failure);
          seen = updater.status();
          return new Promise(() => {});
        },
      });
      updater = made.updater;
      updater.start("v2026.10.02");
      for (let tries = 0; tries < 50 && !seen; tries += 1) await new Promise((resolve) => setTimeout(resolve, 1));
      expect(seen).toMatchObject({
        phase: "switching",
        message: "新版本没通过自检，正在回到原来的版本，网页会短暂打不开。",
      });
    }
  });

  it("says a person is needed when that rollback fails too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ phase: "verifying", targetTag: "v2026.10.02", fromCommit: "c".repeat(40), startedAt: "x", finishedAt: null, message: "", logTail: "" }),
    );
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: () => Promise.resolve(20),
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
    });
    await updater.idle();
    expect(updater.status()).toMatchObject({
      phase: "failed",
      message: "更新中途被打断，自动回退也没成功。请在部署目录运行 ./scripts/deploy.sh 恢复。",
    });
  });

  it("passes the commit an interrupted update was moving to when it resumes a rollback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ phase: "verifying", targetTag: "v2026.10.02", fromCommit: "c".repeat(40), toCommit: "d".repeat(40), startedAt: "x", finishedAt: null, message: "", logTail: "" }),
    );
    const calls = [];
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: (args) => {
        calls.push(args);
        return Promise.resolve(10);
      },
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
    });
    await updater.idle();
    expect(calls).toEqual([["rollback", "c".repeat(40), "d".repeat(40)]]);
  });

  it("maps a resumed rollback that finds the folder changed to failed, needing a person", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ phase: "switching", targetTag: "v2026.10.02", fromCommit: "c".repeat(40), toCommit: "d".repeat(40), startedAt: "x", finishedAt: null, message: "", logTail: "" }),
    );
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: () => Promise.resolve(60),
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
      servingCommit: async () => null,
    });
    await updater.idle();
    expect(updater.status()).toMatchObject({
      phase: "failed",
      needsManualRecovery: true,
      message: "更新中途部署目录被人手动换过版本，更新助手没有再改动它。如果网页不正常，请在部署目录运行 ./scripts/deploy.sh。",
    });
  });

  it("maps an update that finds the folder changed to a plain failed, no person needed", async () => {
    const { updater } = make({
      runUpdate: (_tag, onLine) => {
        onLine(`==> FROM ${"a".repeat(40)}`);
        onLine(`==> TO ${"b".repeat(40)}`);
        return Promise.resolve(60);
      },
    });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(updater.status()).toMatchObject({
      phase: "failed",
      toCommit: "b".repeat(40),
      message: "更新途中部署目录被人手动换过版本，这次先不更新了，更新助手没有再改动它。请在部署目录运行 ./scripts/deploy.sh，跑起来之后就能再更新。",
    });
    expect(updater.status().needsManualRecovery).toBeUndefined();
    // The container was not swapped, so the folder HEAD is not what serves.
    expect(updater.status().servingUnknown).toBe(true);
  });

  it("clears servingUnknown once a recheck sees the web serving the folder HEAD", async () => {
    let serving = "f".repeat(40);
    const calls = [];
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: (args) => {
        calls.push(args);
        return Promise.resolve(calls.length === 1 ? 60 : 0);
      },
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
      servingCommit: async () => serving,
    });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(updater.status().servingUnknown).toBe(true);
    // Updates are refused from here on, so the page must say what unblocks them.
    expect(updater.status().message).toContain("./scripts/deploy.sh");
    await updater.recheckRecovery(); // the web still serves another commit
    expect(updater.status().servingUnknown).toBe(true);
    serving = "a".repeat(40); // the person's deploy.sh finished
    await updater.recheckRecovery();
    expect(updater.status().servingUnknown).toBeUndefined();
    // The "run deploy.sh" advice is stale now: say it is fine again.
    expect(updater.status()).toMatchObject({ phase: "failed", message: "上次更新没成功，之后已经恢复正常，可以再次更新。" });
  });

  it("refuses a new update while servingUnknown, and accepts one once a recheck cleared it", async () => {
    let serving = "f".repeat(40);
    const calls = [];
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: (args) => {
        calls.push(args);
        return Promise.resolve(calls.length === 1 ? 60 : 0);
      },
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
      servingCommit: async () => serving,
    });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(updater.status().servingUnknown).toBe(true);
    // The folder is on somebody's own checkout: an update would check a release tag out over it.
    expect(updater.start("v2026.10.03")).toEqual({ accepted: false, reason: "serving_unknown" });
    expect(calls).toHaveLength(1);
    expect(updater.status().servingUnknown).toBe(true);
    serving = "a".repeat(40); // the person's deploy.sh finished
    await updater.recheckRecovery();
    expect(updater.start("v2026.10.03")).toEqual({ accepted: true });
    await updater.idle();
    expect(updater.status()).toMatchObject({ phase: "done", targetTag: "v2026.10.03" });
    expect(updater.status().servingUnknown).toBeUndefined();
  });

  it("answers 409 serving_unknown over HTTP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ phase: "failed", targetTag: "v2026.10.02", fromCommit: null, startedAt: "x", finishedAt: "y", message: "", logTail: "", servingUnknown: true }),
    );
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: () => Promise.resolve(0),
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
      servingCommit: async () => null,
    });
    const handler = createUpdaterHttp(updater, "t0k3n");
    const req = new PassThrough();
    req.method = "POST";
    req.url = "/update";
    req.headers = { authorization: "Bearer t0k3n" };
    const res = { code: 0, body: "", writeHead(code) { this.code = code; return this; }, end(body) { this.body = body ?? ""; this.done?.(); } };
    const done = new Promise((resolve) => (res.done = resolve));
    handler(req, res);
    req.end(JSON.stringify({ tag: "v2026.10.03" }));
    await done;
    expect(res.code).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ accepted: false, reason: "serving_unknown" });
  });

  it("a cut-off update whose restore finds the folder changed by hand is done with it: servingUnknown, nothing retried", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ phase: "building", targetTag: "v2026.10.02", fromCommit: "c".repeat(40), startedAt: "x", finishedAt: null, message: "", logTail: "" }),
    );
    const boot = (calls) =>
      createUpdater({
        stateDir: dir,
        runUpdate: (args) => {
          calls.push(args);
          return Promise.resolve(60);
        },
        acquisitionsRunning: async () => false,
        sleep: async () => {},
        now: () => "2026-10-02T20:00:00.000Z",
        waitPollMs: 1,
        waitLimitMs: 1000,
        repoCommit: () => "a".repeat(40),
      });
    const first = [];
    const updater = boot(first);
    await updater.idle();
    expect(first).toEqual([["restore", "c".repeat(40)]]);
    expect(updater.status()).toMatchObject({
      phase: "failed",
      servingUnknown: true,
      message: "更新被中断了，之后部署目录被人手动换过版本，更新助手没有再改动它。请在部署目录运行 ./scripts/deploy.sh，跑起来之后就能再更新。",
    });
    expect(updater.status().pendingRestore).toBeUndefined();
    expect(updater.status().needsManualRecovery).toBeUndefined();
    // The flag survives a restart, and the restore is not tried again.
    const second = [];
    const restarted = boot(second);
    await restarted.idle();
    expect(second).toEqual([]);
    expect(restarted.status().servingUnknown).toBe(true);
    expect(restarted.start("v2026.10.03")).toEqual({ accepted: false, reason: "serving_unknown" });
  });

  it("exit 50 whose immediate restore finds the folder changed by hand ends in servingUnknown, not a retry loop", async () => {
    const calls = [];
    const { updater } = make({
      runUpdate: (args, onLine) => {
        calls.push(args);
        if (Array.isArray(args)) return Promise.resolve(60);
        onLine(`==> FROM ${"c".repeat(40)}`);
        onLine("==> RESTORE_FAILED");
        return Promise.resolve(50);
      },
    });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(calls).toEqual(["v2026.10.02", ["restore", "c".repeat(40)]]);
    expect(updater.status()).toMatchObject({ phase: "failed", servingUnknown: true });
    expect(updater.status().pendingRestore).toBeUndefined();
    expect(updater.start("v2026.10.03")).toEqual({ accepted: false, reason: "serving_unknown" });
  });

  it("a new update whose pending restore finds the folder changed by hand does not run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({
        phase: "failed",
        targetTag: "v2026.10.02",
        fromCommit: "c".repeat(40),
        startedAt: "x",
        finishedAt: "y",
        message: "更新被中断了，原来的版本仍在运行。",
        logTail: "",
        pendingRestore: true,
      }),
    );
    const calls = [];
    let restoreCode = 1;
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: (args) => {
        calls.push(args);
        return Promise.resolve(Array.isArray(args) ? restoreCode : 0);
      },
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
    });
    await updater.idle(); // the start-up retry: fails, still pending
    calls.length = 0;
    restoreCode = 60; // somebody checked something else out meanwhile
    expect(updater.start("v2026.10.03")).toEqual({ accepted: true });
    await updater.idle();
    expect(calls).toEqual([["restore", "c".repeat(40)]]); // no update ran
    expect(updater.status()).toMatchObject({
      phase: "failed",
      servingUnknown: true,
      message: "更新被中断了，之后部署目录被人手动换过版本，更新助手没有再改动它。请在部署目录运行 ./scripts/deploy.sh，跑起来之后就能再更新。",
    });
    expect(updater.status().pendingRestore).toBeUndefined();
    expect(updater.start("v2026.10.04")).toEqual({ accepted: false, reason: "serving_unknown" });
  });

  it("maps a failed download to a failed update that points at the proxy setting", async () => {
    const { updater } = make({ runUpdate: () => Promise.resolve(70) });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(updater.status()).toMatchObject({
      phase: "failed",
      message:
        "没能从 GitHub 下载新版本，原来的版本一直在运行。网络不通时，可以在 .env 里设置 HTTPS_PROXY，在部署目录运行 docker compose up -d 让它生效，再点更新。",
    });
  });

  it("maps a manual-deploy lock clash (exit 80) to a failed update that says a deploy is running", async () => {
    const { updater } = make({ runUpdate: () => Promise.resolve(80) });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(updater.status()).toMatchObject({
      phase: "failed",
      message: "正在进行一次手动部署，这次先不更新了，原来的版本一直在运行。手动部署完成后可以再点更新。",
    });
    expect(updater.status().needsManualRecovery).toBeUndefined();
  });

  it("after a restart before the swap, only checks the old commit back out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ phase: "building", targetTag: "v2026.10.02", fromCommit: "c".repeat(40), startedAt: "x", finishedAt: null, message: "", logTail: "" }),
    );
    const calls = [];
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: (args) => {
        calls.push(args);
        return Promise.resolve(0);
      },
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
    });
    await updater.idle();
    expect(calls).toEqual([["restore", "c".repeat(40)]]);
    expect(updater.status()).toMatchObject({ phase: "failed", message: "更新被中断了，原来的版本仍在运行。" });
  });

  it("retries a cut-off restore on the next start, and stops once it succeeded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ phase: "building", targetTag: "v2026.10.02", fromCommit: "c".repeat(40), startedAt: "x", finishedAt: null, message: "", logTail: "" }),
    );
    const boot = (code, calls) =>
      createUpdater({
        stateDir: dir,
        runUpdate: (args) => {
          calls.push(args);
          return code === "hang" ? new Promise(() => {}) : Promise.resolve(code);
        },
        acquisitionsRunning: async () => false,
        sleep: async () => {},
        now: () => "2026-10-02T20:00:00.000Z",
        waitPollMs: 1,
        waitLimitMs: 1000,
        repoCommit: () => "a".repeat(40),
      });
    // First start: the restore is killed before it finishes.
    const first = [];
    boot("hang", first);
    expect(first).toEqual([["restore", "c".repeat(40)]]);
    expect(JSON.parse(readFileSync(join(dir, "status.json"), "utf8"))).toMatchObject({ phase: "failed", pendingRestore: true });
    // Second start: tried again, and it works.
    const second = [];
    const updater = boot(0, second);
    await updater.idle();
    expect(second).toEqual([["restore", "c".repeat(40)]]);
    expect(JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).pendingRestore).toBeUndefined();
    // Third start: nothing left to do.
    const third = [];
    await boot(0, third).idle();
    expect(third).toEqual([]);
  });

  it("a new update first retries a pending restore, and does not start while it keeps failing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({
        phase: "failed",
        targetTag: "v2026.10.02",
        fromCommit: "c".repeat(40),
        startedAt: "x",
        finishedAt: "y",
        message: "更新被中断了，原来的版本仍在运行。",
        logTail: "",
        pendingRestore: true,
      }),
    );
    const calls = [];
    const restoreMessages = [];
    let restoreCode = 1;
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: (args) => {
        calls.push(args);
        if (Array.isArray(args)) {
          // Read from disk to avoid the closure touching `updater` before it is assigned
          // (the constructor runs the start-up retry synchronously).
          restoreMessages.push(JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).message);
          return Promise.resolve(restoreCode);
        }
        return Promise.resolve(0);
      },
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
    });
    await updater.idle(); // the start-up retry, which fails
    calls.length = 0;
    restoreMessages.length = 0;
    expect(updater.start("v2026.10.03")).toEqual({ accepted: true });
    await updater.idle();
    expect(calls).toEqual([["restore", "c".repeat(40)]]); // failed again: no update ran
    expect(restoreMessages).toEqual(["正在把部署目录切回原来的版本…"]); // the message shown while it tries
    expect(updater.status()).toMatchObject({
      phase: "failed",
      pendingRestore: true,
      message: "部署目录没能切回原来的版本，这次先不更新了。请在部署目录运行 ./scripts/deploy.sh。",
    });

    restoreCode = 0;
    calls.length = 0;
    updater.start("v2026.10.03");
    await updater.idle();
    expect(calls).toEqual([["restore", "c".repeat(40)], "v2026.10.03"]);
    expect(updater.status()).toMatchObject({ phase: "done", targetTag: "v2026.10.03" });
    expect(updater.status().pendingRestore).toBeUndefined();
  });

  it("exit 50 records a pending restore and retries it right away", async () => {
    const calls = [];
    let restoreCode = 1;
    const { updater } = make({
      runUpdate: (args, onLine) => {
        calls.push(args);
        if (Array.isArray(args)) return Promise.resolve(restoreCode);
        onLine(`==> FROM ${"c".repeat(40)}`);
        onLine("==> RESTORE_FAILED");
        return Promise.resolve(50);
      },
    });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(calls).toEqual(["v2026.10.02", ["restore", "c".repeat(40)]]);
    expect(updater.status()).toMatchObject({ phase: "failed", pendingRestore: true, message: "更新被中断了，原来的版本仍在运行。" });

    restoreCode = 0;
    calls.length = 0;
    updater.start("v2026.10.03");
    await updater.idle();
    expect(calls[0]).toEqual(["restore", "c".repeat(40)]);
    expect(updater.status().pendingRestore).toBeUndefined();
  });

  it("after a failed rollback, refuses new updates until a recheck finds the web serving the deploy folder HEAD again", async () => {
    let serving = "b".repeat(40);
    const calls = [];
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: (args) => {
        calls.push(args);
        return Promise.resolve(calls.length === 1 ? 20 : 0);
      },
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
      servingCommit: async () => serving,
    });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(updater.status()).toMatchObject({ phase: "failed", needsManualRecovery: true });
    expect(updater.start("v2026.10.03")).toEqual({ accepted: false, reason: "needs_recovery" });
    expect(calls).toHaveLength(1);
    // A person ran deploy.sh: the web now serves the deploy folder's HEAD. Starting an update
    // does not look at that; only the recheck does.
    serving = "a".repeat(40);
    expect(updater.start("v2026.10.03")).toEqual({ accepted: false, reason: "needs_recovery" });
    expect(calls).toHaveLength(1);
    await updater.recheckRecovery();
    expect(updater.status().needsManualRecovery).toBeUndefined();
    expect(updater.status()).toMatchObject({ phase: "failed", message: "上次更新没成功，之后已经恢复正常，可以再次更新。" });
    expect(updater.start("v2026.10.03")).toEqual({ accepted: true });
    await updater.idle();
    expect(calls).toEqual(["v2026.10.02", "v2026.10.03"]);
  });

  it("a recheck leaves the recovery flag alone until the web really serves the deploy folder HEAD", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    const message = "新版本没通过自检，自动回退也没成功。请在部署目录运行 ./scripts/deploy.sh 恢复。";
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ phase: "failed", targetTag: "v2026.10.02", fromCommit: null, startedAt: "x", finishedAt: "y", message, logTail: "", needsManualRecovery: true }),
    );
    let head = "a".repeat(40);
    let serving = "b".repeat(40);
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: () => Promise.resolve(0),
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => head,
      servingCommit: async () => serving,
    });
    const stillFlagged = () => expect(updater.status()).toMatchObject({ needsManualRecovery: true, message });
    await updater.recheckRecovery(); // the web serves another commit
    stillFlagged();
    serving = null; // the web does not answer
    await updater.recheckRecovery();
    stillFlagged();
    head = null; // neither side is known: two nulls are not a match
    await updater.recheckRecovery();
    stillFlagged();
    head = "a".repeat(40);
    serving = "a".repeat(40);
    await updater.recheckRecovery();
    expect(updater.status().needsManualRecovery).toBeUndefined();
  });

  it("a recheck does nothing while a job runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    // Cut off mid-rollback with a flag left from an earlier failure: the resumed rollback is
    // the running job, and a probe now could see the web half way through its swap.
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ phase: "verifying", targetTag: "v2026.10.02", fromCommit: "c".repeat(40), startedAt: "x", finishedAt: null, message: "", logTail: "", needsManualRecovery: true }),
    );
    let release = () => {};
    const blocked = new Promise((resolve) => (release = resolve));
    let probes = 0;
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: () => blocked.then(() => 20),
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
      servingCommit: async () => {
        probes += 1;
        return "a".repeat(40);
      },
    });
    await updater.recheckRecovery();
    expect(probes).toBe(0);
    expect(updater.status().needsManualRecovery).toBe(true);
    release();
    await updater.idle();
  });

  it("a recheck asks the web nothing when no recovery flag is set", async () => {
    let probes = 0;
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: () => Promise.resolve(0),
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
      servingCommit: async () => {
        probes += 1;
        return "a".repeat(40);
      },
    });
    await updater.recheckRecovery();
    expect(probes).toBe(0);
  });

  it("two rechecks at once ask the web once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ phase: "failed", targetTag: "v2026.10.02", fromCommit: null, startedAt: "x", finishedAt: "y", message: "", logTail: "", needsManualRecovery: true }),
    );
    let probes = 0;
    let answer = (_commit) => {};
    const answered = new Promise((resolve) => (answer = resolve));
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: () => Promise.resolve(0),
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
      servingCommit: async () => {
        probes += 1;
        return answered;
      },
    });
    const first = updater.recheckRecovery();
    const second = updater.recheckRecovery();
    answer("a".repeat(40));
    await Promise.all([first, second]);
    expect(probes).toBe(1);
    expect(updater.status().needsManualRecovery).toBeUndefined();
  });

  it("marks a resumed rollback that fails as needing a person too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ phase: "verifying", targetTag: "v2026.10.02", fromCommit: "c".repeat(40), startedAt: "x", finishedAt: null, message: "", logTail: "" }),
    );
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: () => Promise.resolve(20),
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
      servingCommit: async () => null,
    });
    await updater.idle();
    expect(updater.status().needsManualRecovery).toBe(true);
    expect(updater.start("v2026.10.03")).toEqual({ accepted: false, reason: "needs_recovery" });
  });

  it("answers 409 needs_recovery over HTTP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ phase: "failed", targetTag: "v2026.10.02", fromCommit: null, startedAt: "x", finishedAt: "y", message: "", logTail: "", needsManualRecovery: true }),
    );
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: () => Promise.resolve(0),
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
      servingCommit: async () => null,
    });
    const handler = createUpdaterHttp(updater, "t0k3n");
    const req = new PassThrough();
    req.method = "POST";
    req.url = "/update";
    req.headers = { authorization: "Bearer t0k3n" };
    const res = { code: 0, body: "", writeHead(code) { this.code = code; return this; }, end(body) { this.body = body ?? ""; this.done?.(); } };
    const done = new Promise((resolve) => (res.done = resolve));
    handler(req, res);
    req.end(JSON.stringify({ tag: "v2026.10.03" }));
    await done;
    expect(res.code).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ accepted: false, reason: "needs_recovery" });
  });

  it("keeps the saved log tail through a restart recovery, and starts it over for a new update", async () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({
        phase: "verifying",
        targetTag: "v2026.10.02",
        fromCommit: "c".repeat(40),
        startedAt: "x",
        finishedAt: null,
        message: "",
        logTail: "==> STEP building\n==> STEP switching\n==> STEP verifying",
      }),
    );
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: (args, onLine) => {
        onLine(Array.isArray(args) ? "==> ROLLED_BACK" : "==> DONE v2026.10.03");
        return Promise.resolve(Array.isArray(args) ? 10 : 0);
      },
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => "a".repeat(40),
    });
    await updater.idle();
    expect(updater.status().logTail.split("\n")).toEqual([
      "==> STEP building",
      "==> STEP switching",
      "==> STEP verifying",
      "==> ROLLED_BACK",
    ]);
    updater.start("v2026.10.03");
    await updater.idle();
    expect(updater.status().logTail).toBe("==> DONE v2026.10.03");
  });

  it("writes status.json atomically, leaving no temp file behind", async () => {
    const { updater, dir } = make();
    updater.start("v2026.10.02");
    await updater.idle();
    expect(readdirSync(dir).sort()).toEqual(["status.json"]);
  });

  it("maps exit 40 (could not pause new tasks) to a failed update that says nothing was swapped", async () => {
    const { updater } = make({ runUpdate: fakeRunner(["==> HOLD_FAILED"], 40) });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(updater.status()).toMatchObject({
      phase: "failed",
      message: "替换前没能让网页暂停开始新任务，这次先不更新了，原来的版本一直在运行。",
    });
  });

  it("maps exit 41 (wait timeout), exit 42 (compose config / volume failure), and exit 80 LOCK_LOST distinctly", async () => {
    {
      const { updater } = make({ runUpdate: fakeRunner(["==> STILL_BUSY (busy) — refusing unsafe swap"], 41) });
      updater.start("v2026.10.02");
      await updater.idle();
      expect(updater.status()).toMatchObject({
        phase: "failed",
        message: "等了很久仍有任务在进行，这次先不更新了，原来的版本一直在运行。",
      });
    }
    {
      const { updater } = make({ runUpdate: fakeRunner(["==> STILL_BUSY (unreachable) — refusing unsafe swap"], 41) });
      updater.start("v2026.10.02");
      await updater.idle();
      expect(updater.status()).toMatchObject({
        phase: "failed",
        message: "替换前一直没能确认网页已空闲，这次先不更新了，原来的版本一直在运行。",
      });
    }
    {
      const { updater } = make({ runUpdate: fakeRunner(["==> VOLUME_FAILED"], 42) });
      updater.start("v2026.10.02");
      await updater.idle();
      expect(updater.status()).toMatchObject({
        phase: "failed",
        message: "替换前没能准备持久化数据卷，这次先不更新了，原来的版本一直在运行。",
      });
    }
    {
      const { updater } = make({ runUpdate: fakeRunner(["==> COMPOSE_CONFIG_FAILED"], 42) });
      updater.start("v2026.10.02");
      await updater.idle();
      expect(updater.status()).toMatchObject({
        phase: "failed",
        message: "替换前没能读取部署配置，这次先不更新了，原来的版本一直在运行。",
      });
    }
    {
      const { updater } = make({ runUpdate: fakeRunner(["==> LOCK_LOST — before checkout"], 80) });
      updater.start("v2026.10.02");
      await updater.idle();
      expect(updater.status().phase).toBe("failed");
      expect(updater.status().message).toContain("锁丢失");
      expect(updater.status().servingUnknown).toBeUndefined();
    }
    {
      const { updater } = make({ runUpdate: fakeRunner([`==> TO ${"b".repeat(40)}`, "==> LOCK_LOST — during wait"], 80) });
      updater.start("v2026.10.02");
      await updater.idle();
      expect(updater.status()).toMatchObject({ phase: "failed", servingUnknown: true });
      expect(updater.status().message).toContain("锁丢失");
    }
  });

  it("keeps a finished status across a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-"));
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({
        phase: "done",
        targetTag: "v2026.10.02",
        fromCommit: null,
        startedAt: "2026-10-02T19:00:00.000Z",
        finishedAt: "2026-10-02T19:10:00.000Z",
        message: "更新完成。",
        logTail: "",
      }),
    );
    const updater = createUpdater({
      stateDir: dir,
      runUpdate: fakeRunner([], 0),
      acquisitionsRunning: async () => false,
      sleep: async () => {},
      now: () => "2026-10-02T20:00:00.000Z",
      waitPollMs: 1,
      waitLimitMs: 1000,
      repoCommit: () => null,
    });
    expect(updater.status().phase).toBe("done");
    expect(updater.status().message).toBe("更新完成。");
  });

  it("starts neutral, distinguishes failed probes from real work and backs off before updating", async () => {
    const replies = [
      { status: 401, body: '{"busy":true}' },
      { status: 200, body: '{"busy":true}' },
      { status: 302, body: "" },
      { status: 200, body: '{"busy":true}' },
      { status: 200, body: '{"busy":true}' },
      { status: 200, body: '{"busy":false}' },
    ];
    const waits = [];
    const { updater } = make({
      acquisitionsRunning: async () => replies.shift(),
      waitPollMs: 30_000, waitLimitMs: 60_000,
      sleep: async ms => { waits.push([ms, updater.status().message]); },
    });
    updater.start("v2026.10.02");
    expect(updater.status()).toMatchObject({ phase: "waiting", message: "正在检查当前状态，准备更新…" });
    await updater.idle();
    expect(waits).toEqual([
      [2000, "暂时无法确认网页服务状态，正在重试…"],
      [3000, "有任务在进行，等它结束再继续。"],
      [5000, "暂时无法确认网页服务状态，正在重试…"],
      [5000, "有任务在进行，等它结束再继续。"],
      [30000, "有任务在进行，等它结束再继续。"],
    ]);
    expect(updater.status().phase).toBe("done");
  });

  it.each([[1, 3, [1, 1, 1]], [30000, 6000, [2000, 3000, 1000]]])(
    "caps sleeps by the poll limit %i and the remaining time", async (waitPollMs, waitLimitMs, expected) => {
      const waits = [];
      const { updater } = make({
        waitPollMs, waitLimitMs, acquisitionsRunning: async () => true,
        sleep: async ms => { waits.push(ms); },
      });
      updater.start("v2026.10.02");
      await updater.idle();
      expect(waits).toEqual(expected);
      expect(updater.status().phase).toBe("failed");
    },
  );

  it("updates the pre-swap shell wait reason without overwriting rollback progress", async () => {
    const messages = [];
    const { updater } = make({
      runUpdate: async (_tag, onLine) => {
        onLine("==> STEP waiting");
        for (const reason of ["unreachable", "busy", "unexpected"]) {
          onLine("==> BUSY_CHECK " + reason);
          messages.push(updater.status().message);
        }
        onLine("==> STEP switching");
        onLine("==> BUSY_CHECK busy");
        messages.push(updater.status().message);
        return 0;
      },
    });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(messages).toEqual([expect.stringContaining("重试"), expect.stringContaining("有任务在进行"),
      expect.stringContaining("重试"), expect.stringContaining("正在替换")]);
  });

  it("keeps waiting through failed and unparsable busy answers, logging each once, then updates", async () => {
    const replies = [
      { status: 500, body: "nope" },
      { status: 500, body: "nope" },
      { status: 200, body: "<html>login</html>" },
      { status: 0, body: "" },
      { status: 200, body: '{"busy":false}' },
    ];
    let n = 0;
    let started = false;
    const { updater } = make({
      acquisitionsRunning: async () => replies[n++],
      runUpdate: (_tag, onLine) => {
        started = true;
        onLine("==> DONE v2026.10.02");
        return Promise.resolve(0);
      },
    });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(n).toBe(5);
    expect(started).toBe(true);
    expect(updater.status().phase).toBe("done");
    const checks = updater.status().logTail.split("\n").filter((line) => line.startsWith("==> BUSY_CHECK"));
    expect(checks).toEqual(["==> BUSY_CHECK http 500", "==> BUSY_CHECK unparsable", "==> BUSY_CHECK unreachable"]);
  });

  it("gives up with a web-service message when the probe never works", async () => {
    let started = false;
    const { updater } = make({
      acquisitionsRunning: async () => ({ status: 0, body: "" }),
      waitLimitMs: 0,
      runUpdate: () => {
        started = true;
        return Promise.resolve(0);
      },
    });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(started).toBe(false);
    expect(updater.status()).toMatchObject({ phase: "failed", message: "连不上网页服务，这次先不更新了。" });
  });

  it("gives up with the busy message when the web keeps saying busy", async () => {
    const { updater } = make({ acquisitionsRunning: async () => ({ status: 200, body: '{"busy":true}' }), waitLimitMs: 0 });
    updater.start("v2026.10.02");
    await updater.idle();
    expect(updater.status()).toMatchObject({ phase: "failed", message: "有任务一直没结束，这次先不更新了。" });
  });
});

describe("interpretBusyResponse", () => {
  it("trusts only a 200 JSON boolean; everything else counts as busy and is logged", () => {
    expect(interpretBusyResponse(200, '{"busy":true}')).toEqual({ busy: true, failed: false });
    expect(interpretBusyResponse(200, '{"busy":false}')).toEqual({ busy: false, failed: false });
    expect(interpretBusyResponse(401, '{"busy":false}')).toMatchObject({ busy: true, failed: true, log: "==> BUSY_CHECK http 401" });
    expect(interpretBusyResponse(302, "")).toMatchObject({ busy: true, failed: true, log: "==> BUSY_CHECK http 302" });
    expect(interpretBusyResponse(200, '<html>{"busy":false}')).toMatchObject({ busy: true, failed: true, log: "==> BUSY_CHECK unparsable" });
    expect(interpretBusyResponse(200, '{"busy":"no"}')).toMatchObject({ busy: true, failed: true });
    expect(interpretBusyResponse(0, "")).toMatchObject({ busy: true, failed: true, log: "==> BUSY_CHECK unreachable" });
  });
});

describe("readLimitedBody", () => {
  it("rejects once the running total passes the cap, even when each chunk is smaller", async () => {
    const stream = new PassThrough();
    const pending = readLimitedBody(stream, 1024);
    stream.write(Buffer.alloc(600, 0x61));
    stream.write(Buffer.alloc(600, 0x62));
    stream.end();
    await expect(pending).resolves.toEqual({ error: "too_big" });
  });

  it("returns a body that fits", async () => {
    const stream = new PassThrough();
    const pending = readLimitedBody(stream, 1024);
    stream.end('{"tag":"v2026.10.02"}');
    await expect(pending).resolves.toEqual({ body: '{"tag":"v2026.10.02"}' });
  });
});

describe("updater http", () => {
  it("accepts a release commit in source mode without changing the script arguments", async () => {
    const runUpdate = vi.fn(async () => 0);
    const { updater } = make({ runUpdate });
    const tag = "v2026.10.02";
    await withServer(updater, "t0k3n", async (port) => {
      const response = await call(port, {
        method: "POST", path: "/update", token: "t0k3n", body: JSON.stringify({ tag, commit: "a".repeat(40) }),
      });
      expect(response.status).toBe(202);
    });
    await updater.idle();
    expect(runUpdate).toHaveBeenCalledWith(tag, expect.any(Function));
    expect(updater.status()).not.toHaveProperty("expectedCommit");
  });

  it("rejects a missing or wrong token, including one of a different length", async () => {
    const { updater } = make();
    await withServer(updater, "t0k3n", async (port) => {
      expect((await call(port, { method: "GET", path: "/status" })).status).toBe(401);
      expect((await call(port, { method: "GET", path: "/status", token: "nope" })).status).toBe(401);
      expect((await call(port, { method: "GET", path: "/status", token: "t0k3n-longer" })).status).toBe(401);
      const ok = await call(port, { method: "GET", path: "/status", token: "t0k3n" });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body).repoCommit).toBe("a".repeat(40));
    });
  });

  it("does not start an update when the POST body exceeds the cap", async () => {
    let runs = 0;
    const { updater } = make({
      runUpdate: () => {
        runs += 1;
        return Promise.resolve(0);
      },
    });
    const body = JSON.stringify({ tag: "v2026.10.02", padding: "x".repeat(2000) });
    await withServer(updater, "t0k3n", async (port) => {
      const response = await call(port, { method: "POST", path: "/update", token: "t0k3n", body });
      expect(response.status).toBe(400);
    });
    await updater.idle();
    expect(runs).toBe(0);
    expect(updater.status().phase).toBe("idle");
  });

  it("starts an update for a release tag and refuses a second one", async () => {
    let release = () => {};
    const { updater } = make({
      // Hold the job open: a fast fake would finish before the second POST is sent.
      runUpdate: (_tag, onLine) =>
        new Promise((resolve) => {
          release = () => {
            onLine("==> STEP building");
            resolve(0);
          };
        }),
    });
    await withServer(updater, "t0k3n", async (port) => {
      const accepted = await call(port, {
        method: "POST",
        path: "/update",
        token: "t0k3n",
        body: JSON.stringify({ tag: "v2026.10.02" }),
      });
      expect(accepted.status).toBe(202);
      const again = await call(port, {
        method: "POST",
        path: "/update",
        token: "t0k3n",
        body: JSON.stringify({ tag: "v2026.10.02" }),
      });
      expect(again.status).toBe(409);
      release();
    });
    await updater.idle();
    expect(updater.status().phase).toBe("done");
  });
});

const TUNNEL_TOKEN = "abcdefghijklmnopqrst+/_=-XYZ0123456789";
const TUNNEL_HOST = "home.mediaryconnect.app";

function tunnelBody(token = TUNNEL_TOKEN, hostname = TUNNEL_HOST) {
  return JSON.stringify({ token, hostname });
}

describe("POST /tunnel", () => {
  it("rejects a missing bearer before it reads the tunnel request", async () => {
    let writes = 0;
    const { updater } = make({
      writeTunnelEnv() {
        writes += 1;
      },
    });
    await withServer(updater, "t0k3n", async (port) => {
      const response = await call(port, { method: "POST", path: "/tunnel", body: tunnelBody() });
      expect(response.status).toBe(401);
      expect(response.body).not.toContain(TUNNEL_TOKEN);
    });
    expect(writes).toBe(0);
  });

  it("rejects bad json and illegal token or hostname values", async () => {
    let writes = 0;
    const { updater } = make({
      repoDir: "/repo",
      composeProject: async () => "scout",
      writeTunnelEnv() {
        writes += 1;
      },
      runCompose: async () => ({ code: 0, output: "" }),
    });
    const longLabel = `a${"b".repeat(62)}c`;
    const bodies = [
      "{",
      "",
      "null",
      "[]",
      JSON.stringify({ token: "a".repeat(19), hostname: "a.example.com" }),
      JSON.stringify({ token: "a".repeat(4097), hostname: "a.example.com" }),
      JSON.stringify({ token: `${"a".repeat(20)} `, hostname: "a.example.com" }),
      JSON.stringify({ token: `${"a".repeat(20)}\nextra`, hostname: "a.example.com" }),
      JSON.stringify({ token: `${"a".repeat(19)}$`, hostname: "a.example.com" }),
      JSON.stringify({ token: "a".repeat(20), hostname: "localhost" }),
      JSON.stringify({ token: "a".repeat(20), hostname: "Not.Lower.Case" }),
      JSON.stringify({ token: "a".repeat(20), hostname: "-bad.example.com" }),
      JSON.stringify({ token: "a".repeat(20), hostname: "bad-.example.com" }),
      JSON.stringify({ token: "a".repeat(20), hostname: "a..example.com" }),
      JSON.stringify({ token: "a".repeat(20), hostname: "has space.com" }),
      JSON.stringify({ token: "a".repeat(20), hostname: "example.com." }),
      // Same contract as the web: the last label is an alphabetic TLD.
      JSON.stringify({ token: "a".repeat(20), hostname: "a.b" }),
      JSON.stringify({ token: "a".repeat(20), hostname: "name.example.1" }),
      JSON.stringify({ token: "a".repeat(20), hostname: `${longLabel}.com` }),
      JSON.stringify({ token: "a".repeat(20) }),
      JSON.stringify({ hostname: "a.example.com" }),
      JSON.stringify({ token: 12345678901234567890, hostname: "a.example.com" }),
    ];
    await withServer(updater, "t0k3n", async (port) => {
      for (const body of bodies) {
        const response = await call(port, { method: "POST", path: "/tunnel", token: "t0k3n", body });
        expect(response.status).toBe(400);
        expect(JSON.parse(response.body)).toEqual({ ok: false, reason: "invalid_input" });
        expect(response.body).not.toContain("a".repeat(19));
      }
    });
    expect(writes).toBe(0);
  });

  it("rejects a body larger than 8192 bytes and still accepts one past the update cap", async () => {
    let writes = 0;
    const { updater } = make({
      repoDir: "/repo",
      composeProject: async () => "scout",
      writeTunnelEnv() {
        writes += 1;
      },
      runCompose: async () => ({ code: 0, output: "" }),
    });
    const oversized = "x".repeat(8193);
    const token = "a".repeat(1500);
    await withServer(updater, "t0k3n", async (port) => {
      const tooBig = await call(port, { method: "POST", path: "/tunnel", token: "t0k3n", body: oversized });
      expect(tooBig.status).toBe(400);
      expect(JSON.parse(tooBig.body)).toEqual({ ok: false, reason: "invalid_input" });
      const accepted = await call(port, {
        method: "POST",
        path: "/tunnel",
        token: "t0k3n",
        body: JSON.stringify({ token, hostname: "a.example.com" }),
      });
      expect(Buffer.byteLength(JSON.stringify({ token, hostname: "a.example.com" }))).toBeGreaterThan(1024);
      expect(accepted.status).toBe(200);
      expect(JSON.parse(accepted.body)).toEqual({ ok: true });
    });
    expect(writes).toBe(1);
  });

  it("returns 409 while an update is in flight and does not start the tunnel", async () => {
    let release = () => {};
    let writes = 0;
    const { updater } = make({
      runUpdate: () => new Promise((resolve) => {
        release = () => resolve(0);
      }),
      writeTunnelEnv() {
        writes += 1;
      },
      runCompose: async () => ({ code: 0, output: "" }),
    });
    expect(updater.start("v2026.10.02").accepted).toBe(true);
    try {
      await withServer(updater, "t0k3n", async (port) => {
        const response = await call(port, { method: "POST", path: "/tunnel", token: "t0k3n", body: tunnelBody() });
        expect(response.status).toBe(409);
        expect(JSON.parse(response.body)).toEqual({ ok: false, reason: "busy" });
      });
    } finally {
      release();
    }
    await updater.idle();
    expect(writes).toBe(0);
  });

  it("reports busy to start() and to a second tunnel while the first tunnel job is in flight", async () => {
    const { updater } = make({
      repoDir: "/repo",
      composeProject: async () => "scout",
      writeTunnelEnv() {},
      runCompose: async () => ({ code: 0, output: "" }),
    });
    const first = updater.tunnel({ token: TUNNEL_TOKEN, hostname: TUNNEL_HOST });
    expect(first.accepted).toBe(true);
    expect(updater.tunnel({ token: TUNNEL_TOKEN, hostname: TUNNEL_HOST })).toEqual({ accepted: false, reason: "busy" });
    expect(updater.start("v2026.10.02")).toEqual({ accepted: false, reason: "busy" });
    await first.done;
    expect(updater.status().phase).toBe("idle");
    expect(updater.start("v2026.10.02").accepted).toBe(true);
    await updater.idle();
  });

  it("writes .env before starting only cloudflared, and does not touch the update status", async () => {
    const calls = [];
    const { updater, dir } = make({
      repoDir: "/srv/mediary",
      composeProject: async () => {
        calls.push({ op: "project" });
        return "scout";
      },
      writeTunnelEnv(repoDir, input) {
        calls.push({ op: "write", repoDir, input });
      },
      runCompose(argv) {
        calls.push({ op: "compose", argv });
        return { code: 0, output: "cloudflared up\n" };
      },
    });
    await withServer(updater, "t0k3n", async (port) => {
      const response = await call(port, {
        method: "POST",
        path: "/tunnel",
        token: "t0k3n",
        body: JSON.stringify({ token: "a".repeat(4096), hostname: `my-name.${"a".repeat(61)}b.com` }),
      });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ ok: true });
    });
    expect(calls.map((call) => call.op)).toEqual(["project", "write", "compose"]);
    expect(calls[1]).toEqual({
      op: "write",
      repoDir: "/srv/mediary",
      input: { token: "a".repeat(4096), hostname: `my-name.${"a".repeat(61)}b.com` },
    });
    expect(calls[2].argv).toEqual([
      "compose",
      "-p",
      "scout",
      "--project-directory",
      "/srv/mediary",
      "--profile",
      "tunnel",
      "up",
      "-d",
      "--no-deps",
      "cloudflared",
    ]);
    expect(updater.status().phase).toBe("idle");
    expect(() => readFileSync(join(dir, "status.json"), "utf8")).toThrow();
  });

  it("classifies pull failures, redacts the token, and keeps only the last 40 lines", async () => {
    const lines = ["failed to resolve reference", TUNNEL_TOKEN, ...Array.from({ length: 43 }, (_, index) => `line ${index} ${TUNNEL_TOKEN}`)];
    const { updater } = make({
      repoDir: "/repo",
      composeProject: async () => "scout",
      writeTunnelEnv() {},
      runCompose: async () => ({ code: 1, output: lines.join("\n") }),
    });
    await withServer(updater, "t0k3n", async (port) => {
      const response = await call(port, { method: "POST", path: "/tunnel", token: "t0k3n", body: tunnelBody() });
      expect(response.status).toBe(502);
      expect(response.body).not.toContain(TUNNEL_TOKEN);
      const payload = JSON.parse(response.body);
      expect(payload).toEqual({
        ok: false,
        reason: "pull_failed",
        logTail: lines.slice(-40).join("\n").split(TUNNEL_TOKEN).join("[redacted]"),
      });
      expect(payload.logTail).not.toContain("failed to resolve reference");
    });
  });

  it.each([
    ["pull access denied"],
    ["TLS handshake timeout"],
    ["connection reset by peer"],
    ["I/O timeout"],
    ["TooManyRequests"],
    // The most common Docker Hub failure from mainland China (docs/deploy.md); connect.sh
    // already sends it to the DOCKER_MIRROR hint.
    ["Error response from daemon: Get \"https://registry-1.docker.io/v2/\": failed to fetch anonymous token: Get \"https://auth.docker.io/token\": EOF"],
    ["failed to fetch anonymous token: EOF"],
  ])("classifies %s as pull_failed", async (marker) => {
    const { updater } = make({
      repoDir: "/repo",
      composeProject: async () => "scout",
      writeTunnelEnv() {},
      runCompose: async () => ({ code: 2, output: `oops\n${marker}\n` }),
    });
    await withServer(updater, "t0k3n", async (port) => {
      const response = await call(port, { method: "POST", path: "/tunnel", token: "t0k3n", body: tunnelBody() });
      expect(JSON.parse(response.body).reason).toBe("pull_failed");
      expect(response.status).toBe(502);
    });
  });

  it("classifies other compose failures, including a token that merely contains a pull phrase", async () => {
    const tricky = "xxtoomanyrequestsyy12";
    const { updater } = make({
      repoDir: "/repo",
      composeProject: async () => "scout",
      writeTunnelEnv() {},
      runCompose: async () => ({ code: 1, output: `boom ${tricky}\n` }),
    });
    await withServer(updater, "t0k3n", async (port) => {
      const response = await call(port, {
        method: "POST",
        path: "/tunnel",
        token: "t0k3n",
        body: tunnelBody(tricky, "a.example.com"),
      });
      expect(response.status).toBe(502);
      expect(response.body).not.toContain(tricky);
      expect(JSON.parse(response.body)).toEqual({
        ok: false,
        reason: "compose_failed",
        logTail: "boom [redacted]",
      });
    });
  });

  it("returns compose_failed when the project lookup or the .env write fails, without the token or a stack", async () => {
    const projectUpdater = make({
      repoDir: "/repo",
      composeProject: async () => {
        throw new Error(`inspect failed ${TUNNEL_TOKEN}\n    at readComposeProject`);
      },
      writeTunnelEnv() {
        throw new Error("writer should not run");
      },
      runCompose() {
        throw new Error("runner should not run");
      },
    });
    const writeUpdater = make({
      repoDir: "/repo",
      composeProject: async () => "scout",
      writeTunnelEnv() {
        throw new Error(`disk full ${TUNNEL_TOKEN}\n    at writeTunnelEnv`);
      },
      runCompose() {
        throw new Error("runner should not run");
      },
    });
    await withServer(projectUpdater.updater, "t0k3n", async (port) => {
      const response = await call(port, { method: "POST", path: "/tunnel", token: "t0k3n", body: tunnelBody() });
      expect(response.status).toBe(502);
      expect(response.body).not.toContain(TUNNEL_TOKEN);
      expect(JSON.parse(response.body)).toEqual({
        ok: false,
        reason: "compose_failed",
        logTail: "读不到 compose 项目名，没有启动隧道。",
      });
    });
    await withServer(writeUpdater.updater, "t0k3n", async (port) => {
      const response = await call(port, { method: "POST", path: "/tunnel", token: "t0k3n", body: tunnelBody() });
      expect(response.status).toBe(502);
      expect(response.body).not.toContain(TUNNEL_TOKEN);
      expect(response.body).not.toContain("disk full");
      expect(response.body).not.toContain("writeTunnelEnv");
      expect(JSON.parse(response.body)).toEqual({
        ok: false,
        reason: "compose_failed",
        logTail: "写入 .env 失败，配置没有改动。",
      });
    });
  });
});

describe("performTunnel .env rollback", () => {
  it("restores the previous .env when compose fails, and leaves it when compose works", async () => {
    const restored = [];
    const deps = (code) => ({
      repoDir: "/repo",
      composeProject: async () => "scout",
      writeTunnelEnv: () => ({ backup: "/repo/.env.bak-tunnel-x", installed: "TUNNEL_TOKEN=x\n" }),
      restoreTunnelEnv: (dir, backup, fsDeps, installed) => restored.push([dir, backup, installed]),
      runCompose: async () => ({ code, output: "boom\n" }),
    });
    expect((await performTunnel({ token: TUNNEL_TOKEN, hostname: "a.example.com" }, deps(1))).ok).toBe(false);
    // Rolls back only if .env is still what this run wrote.
    expect(restored).toEqual([["/repo", "/repo/.env.bak-tunnel-x", "TUNNEL_TOKEN=x\n"]]);
    expect((await performTunnel({ token: TUNNEL_TOKEN, hostname: "a.example.com" }, deps(0))).ok).toBe(true);
    expect(restored).toHaveLength(1);
  });

  it("still answers with the compose failure when the rollback itself fails", async () => {
    const result = await performTunnel(
      { token: TUNNEL_TOKEN, hostname: "a.example.com" },
      {
        repoDir: "/repo",
        composeProject: async () => "scout",
        writeTunnelEnv: () => ({ backup: null }),
        restoreTunnelEnv: () => {
          throw new Error("disk full");
        },
        runCompose: async () => ({ code: 1, output: "pull access denied\n" }),
      },
    );
    expect(result).toMatchObject({ ok: false, reason: "pull_failed" });
  });
});

describe("tunnel and the repo lock shared with deploy.sh / run-update.sh", () => {
  it("answers busy without touching .env when a manual deploy holds the lock", async () => {
    let wrote = false;
    const result = await performTunnel(
      { token: TUNNEL_TOKEN, hostname: "a.example.com" },
      {
        repoDir: "/repo",
        acquireRepoLock: async () => null,
        composeProject: async () => "scout",
        writeTunnelEnv() {
          wrote = true;
          return { backup: null, installed: "" };
        },
        runCompose: async () => ({ code: 0, output: "" }),
      },
    );
    expect(result).toEqual({ ok: false, reason: "busy" });
    expect(wrote).toBe(false);
  });

  it("holds the lock for the whole write / compose / rollback and releases it once, also on failure", async () => {
    for (const code of [0, 1]) {
      const events = [];
      await performTunnel(
        { token: TUNNEL_TOKEN, hostname: "a.example.com" },
        {
          repoDir: "/repo",
          acquireRepoLock: async (repoDir) => {
            events.push(`lock ${repoDir}`);
            return { release: () => events.push("release") };
          },
          composeProject: async () => "scout",
          writeTunnelEnv() {
            events.push("write");
            return { backup: null, installed: "x" };
          },
          restoreTunnelEnv() {
            events.push("restore");
          },
          runCompose: async () => {
            events.push("compose");
            return { code, output: "" };
          },
        },
      );
      expect(events).toEqual(code === 0 ? ["lock /repo", "write", "compose", "release"] : ["lock /repo", "write", "compose", "restore", "release"]);
    }
  });

  it("returns 409 busy from POST /tunnel when the repo lock is taken", async () => {
    const { updater } = make({
      repoDir: "/repo",
      acquireRepoLock: async () => null,
      composeProject: async () => "scout",
      writeTunnelEnv() {},
      runCompose: async () => ({ code: 0, output: "" }),
    });
    await withServer(updater, "t0k3n", async (port) => {
      const response = await call(port, { method: "POST", path: "/tunnel", token: "t0k3n", body: tunnelBody() });
      expect(response.status).toBe(409);
      expect(JSON.parse(response.body)).toEqual({ ok: false, reason: "busy" });
    });
  });

  function fakeLockChild() {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    child.stdinEnded = false;
    child.stdin.on("finish", () => {
      child.stdinEnded = true;
    });
    return child;
  }

  it("takes the lock through a shell that keeps it until its stdin closes", async () => {
    const child = fakeLockChild();
    let seen;
    const pending = holdRepoLock("/repo/.update.lock", {
      spawn(command, args, options) {
        seen = { command, args, options };
        return child;
      },
    });
    child.stdout.write("locked\n");
    const lock = await pending;
    expect(seen.command).toBe("sh");
    expect(seen.args.slice(-2)).toEqual(["sh", "/repo/.update.lock"]);
    expect(seen.args[1]).toContain("flock -n 9");
    expect(lock).not.toBeNull();
    lock.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.stdinEnded).toBe(true);
  });

  it("reports the lock as taken when the shell exits before saying it holds it", async () => {
    const child = fakeLockChild();
    const pending = holdRepoLock("/repo/.update.lock", { spawn: () => child });
    child.emit("close", 75);
    expect(await pending).toBeNull();
  });

  it("really excludes a second holder where flock exists (Linux)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-lock-"));
    const lockFile = join(dir, ".update.lock");
    const first = await holdRepoLock(lockFile);
    expect(first).not.toBeNull();
    const second = await holdRepoLock(lockFile);
    const hasFlock = await new Promise((resolve) => {
      const probe = spawnProbe();
      probe.on("close", (code) => resolve(code === 0));
    });
    if (hasFlock) expect(second).toBeNull();
    else expect(second).not.toBeNull();
    second?.release();
    first.release();
  });
});

describe("tunnel compose runner", () => {
  it("reads the compose project from the same container label as an update", async () => {
    const calls = [];
    await expect(readComposeProject(async () => " \n")).rejects.toThrow();
    const project = await readComposeProject(async (args) => {
      calls.push(args);
      return " scout \n";
    });
    expect(project).toBe("scout");
    expect(calls).toEqual([
      ["inspect", "-f", '{{ index .Config.Labels "com.docker.compose.project" }}', machineHostname()],
    ]);
  });

  function fakeComposeChild() {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = [];
    child.kill = (signal) => child.killed.push(signal);
    return child;
  }

  function fakeTimers() {
    const armed = [];
    const cleared = new Set();
    return {
      armed,
      cleared,
      setTimeout(fn, ms) {
        armed.push({ fn, ms });
        return armed.length;
      },
      clearTimeout(id) {
        cleared.add(id);
      },
    };
  }

  it("spawns docker with stdin closed and stops it at 250 s, so the whole /tunnel answers before the web gives up at 290 s", async () => {
    const child = fakeComposeChild();
    const timers = fakeTimers();
    let seen;
    let settled = false;
    const pending = runComposeTunnel(
      ["compose", "-p", "scout", "--project-directory", "/repo", "--profile", "tunnel", "up", "-d", "--no-deps", "cloudflared"],
      {
        spawn(command, args, options) {
          seen = { command, args, options };
          return child;
        },
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
      },
    ).then((value) => {
      settled = true;
      return value;
    });
    expect(seen).toEqual({
      command: "docker",
      args: ["compose", "-p", "scout", "--project-directory", "/repo", "--profile", "tunnel", "up", "-d", "--no-deps", "cloudflared"],
      options: { stdio: ["ignore", "pipe", "pipe"] },
    });
    // Node's fetch on the web side stops waiting for response headers after 300 s (undici
    // headersTimeout), whatever its AbortSignal says; the answer must come before that.
    expect(timers.armed[0].ms).toBe(250_000);
    child.stdout.write(`still pulling ${TUNNEL_TOKEN}\n`);
    timers.armed[0].fn();
    expect(child.killed).toEqual(["SIGTERM"]);
    // The job lock is released when this promise settles: not before docker has exited.
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    // Still running after a 10 s grace: SIGKILL.
    expect(timers.armed[1].ms).toBe(10_000);
    timers.armed[1].fn();
    expect(child.killed).toEqual(["SIGTERM", "SIGKILL"]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    child.emit("close", null);
    await expect(pending).resolves.toEqual({ code: 1, output: `still pulling ${TUNNEL_TOKEN}\n`, timedOut: true, pullFailure: false });
    // 15 s project lookup + 250 + 10 + 5 s worst case stays under the web's 290 s client timeout.
    expect(timers.armed[2].ms).toBe(5_000);
  });

  it("settles as soon as docker exits after SIGTERM, without waiting out the grace period", async () => {
    const child = fakeComposeChild();
    const timers = fakeTimers();
    const pending = runComposeTunnel(["compose", "up"], {
      spawn: () => child,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    timers.armed[0].fn();
    child.emit("close", 143);
    await expect(pending).resolves.toEqual({ code: 1, output: "", timedOut: true, pullFailure: false });
    expect(child.killed).toEqual(["SIGTERM"]);
    expect(timers.cleared.has(2)).toBe(true);
  });

  it("keeps a bounded tail of the output but remembers an early pull failure", async () => {
    const child = fakeComposeChild();
    const timers = fakeTimers();
    const pending = runComposeTunnel(["compose", "up"], {
      spawn: () => child,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    child.stderr.write("Error response from daemon: failed to fetch anonymous token: EOF\n");
    const noisy = `${"x".repeat(1023)}\n`;
    for (let i = 0; i < 3 * 1024; i += 1) child.stdout.write(noisy);
    child.emit("close", 1);
    const result = await pending;
    expect(result.output.length).toBeLessThanOrEqual(1024 * 1024);
    expect(result.output.includes("anonymous token")).toBe(false);
    expect(result.pullFailure).toBe(true);
  });

  it("keeps holding on after a child error (a failed kill) until docker actually exits", async () => {
    const child = fakeComposeChild();
    const timers = fakeTimers();
    let settled = false;
    const pending = runComposeTunnel(["compose", "up"], {
      spawn: () => child,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    }).then((value) => {
      settled = true;
      return value;
    });
    timers.armed[0].fn();
    child.emit("error", new Error("kill EPERM"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    child.emit("close", 0);
    await expect(pending).resolves.toMatchObject({ code: 1, timedOut: true });
  });

  it("reports a spawn failure as a failed run once Node closes the child", async () => {
    const child = fakeComposeChild();
    const timers = fakeTimers();
    const pending = runComposeTunnel(["compose", "up"], {
      spawn: () => child,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    // Node emits error, then close with a negative code, when docker cannot be started.
    child.emit("error", Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" }));
    child.emit("close", -2);
    await expect(pending).resolves.toMatchObject({ code: 1, timedOut: false });
  });

  it("gives up waiting 5 s after SIGKILL if docker never reports an exit", async () => {
    const child = fakeComposeChild();
    const timers = fakeTimers();
    const pending = runComposeTunnel(["compose", "up"], {
      spawn: () => child,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    timers.armed[0].fn();
    timers.armed[1].fn();
    timers.armed[2].fn();
    await expect(pending).resolves.toEqual({ code: 1, output: "", timedOut: true, pullFailure: false });
  });
});

describe("updater image", () => {
  it("copies every local module server.mjs imports", () => {
    const source = readFileSync(new URL("./server.mjs", import.meta.url), "utf8");
    const dockerfile = readFileSync(new URL("./Dockerfile", import.meta.url), "utf8");
    const imported = [...source.matchAll(/from\s+["'](\.\/[^"']+)["']/g)].map((match) => match[1].replace(/^\.\//, ""));
    expect(imported).toContain("tunnel-env.mjs");
    const copyLine = dockerfile.split("\n").find((line) => line.startsWith("COPY "));
    const copied = copyLine.replace(/^COPY\s+/, "").replace(/\s+\.\/\s*$/, "").split(/\s+/);
    for (const file of imported) expect(copied).toContain(file);
  });
});

describe("prebuilt image updater", () => {
  const tag = "v2026.12.31";
  const imageRepo = "ghcr.io/fancydirty/mediary-scout";
  function boot(image, initial, overrides = {}) {
    const stateDir = mkdtempSync(join(tmpdir(), "image-updater-"));
    const file = join(stateDir, "status.json");
    if (initial) writeFileSync(file, JSON.stringify(initial));
    const updater = createUpdater({
      mode: "image", imageRepo, image, stateDir, repoDir: stateDir,
      runUpdate: () => { throw Error("source update must not run"); },
      repoCommit: () => { throw Error("git must not run"); },
      acquisitionsRunning: async () => false, now: () => new Date().toISOString(),
      ...overrides,
    });
    return { updater, read: () => JSON.parse(readFileSync(file, "utf8")) };
  }

  async function withFailedStatusWrites(code, run, shouldFail = () => true) {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const write = fs.writeFileSync;
    const fault = vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...args) => {
      if (String(file).endsWith("status.json.tmp") && shouldFail(JSON.parse(args[0]))) {
        throw Object.assign(Error(code), { code });
      }
      return write(file, ...args);
    });
    syncBuiltinESMExports();
    try {
      await run();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(code));
    } finally {
      fault.mockRestore();
      syncBuiltinESMExports();
      warn.mockRestore();
    }
  }

  it("validates the optional release commit over HTTP before scheduling any work", async () => {
    const update = vi.fn(async () => 0);
    const { updater, read } = boot({ update });
    const sha = "af01".repeat(10);
    await withServer(updater, "t0k3n", async (port) => {
      const post = (commit) => call(port, {
        method: "POST", path: "/update", token: "t0k3n", body: JSON.stringify({ tag, commit }),
      });
      for (const bad of ["", "main", sha.slice(1), sha + "0", sha.toUpperCase(), "z".repeat(40), [sha], 42, false, {}]) {
        const response = await post(bad);
        expect(response.status).toBe(400);
        expect(JSON.parse(response.body)).toEqual({ accepted: false, reason: "bad_commit" });
      }
      expect(update).not.toHaveBeenCalled();
      expect((await post(sha)).status).toBe(202);
      await updater.idle();
      expect(update).toHaveBeenCalledWith(tag, expect.objectContaining({ expectedCommit: sha }));
      expect(read()).toMatchObject({ expectedCommit: sha, phase: "done" });
      expect((await post(null)).status).toBe(202);
      await updater.idle();
      expect(read().expectedCommit).toBeNull();
    });
  });

  it.each(["ENOSPC", "EIO"])("restores web despite %s on every recovery status write", async (code) => {
    const initial = {
      phase: "verifying", project: "cinema", originalName: "web", backupName: "web-rollback-test",
      fromContainerId: "a".repeat(64), fromImageId: "sha256:" + "d".repeat(64),
    };
    const old = {
      Id: initial.fromContainerId, Image: initial.fromImageId, Name: "/web", State: { Running: false },
      Config: { Labels: { "com.docker.compose.project": "cinema", "com.docker.compose.service": "web" } },
      Mounts: [{ Destination: "/app/data", Type: "volume", Name: "cinema_data", RW: true }],
    };
    const image = createImageRunner({
      repo: imageRepo,
      engine: async (method, path) => {
        if (path === "/containers/" + machineHostname() + "/json") return { Config: old.Config };
        if (method === "POST" && path === "/containers/" + old.Id + "/start") {
          old.State.Running = true;
          return;
        }
        if (method === "GET" && ["/containers/web/json", "/containers/" + old.Id + "/json"].includes(path)) {
          return structuredClone(old);
        }
        throw Error("unexpected Docker request");
      },
      fetch: async () => Response.json({ status: old.State.Running ? "ok" : "degraded" }),
    });
    const recover = vi.spyOn(image, "recover");
    await withFailedStatusWrites(code, async () => {
      const { updater, read } = boot(image, initial);
      await updater.idle();
      expect(recover).toHaveBeenCalledOnce();
      expect(old.State.Running).toBe(true);
      expect(updater.status().phase).toBe("rolled_back");
      expect(read()).toEqual(initial);
    });
  });

  it("settles a live update without touching web or leaking a rejection on ENOSPC at the switching checkpoint", async () => {
    const old = {
      Id: "a".repeat(64), Image: "sha256:" + "d".repeat(64), Name: "/web", State: { Running: true },
      Config: { Labels: { "com.docker.compose.project": "cinema", "com.docker.compose.service": "web" } },
      Mounts: [{ Destination: "/app/data", Type: "volume", Name: "cinema_data", RW: true }],
      HostConfig: {}, NetworkSettings: { Networks: { cinema_default: {} } },
    };
    const mutations = [];
    const holds = [];
    const image = createImageRunner({
      repo: imageRepo, backup: async () => {}, docker: async () => "1".repeat(40),
      engine: async (method, path) => {
        if (method !== "GET") {
          mutations.push(path);
          throw Error("unexpected Docker mutation");
        }
        if (path === "/containers/" + machineHostname() + "/json") return { Config: old.Config };
        if (path.startsWith("/containers/json?")) {
          return [{ Id: path.includes("postgres") ? "c".repeat(64) : old.Id }];
        }
        if (path === "/containers/" + old.Id + "/json") return structuredClone(old);
        if (path.startsWith("/images/")) return { Id: "sha256:" + "e".repeat(64) };
        throw Error("unexpected Docker request");
      },
      fetch: async (url, options) => {
        if (url.endsWith("/busy")) return Response.json({ busy: false });
        const { hold } = JSON.parse(options.body);
        holds.push(hold);
        return Response.json({ hold });
      },
    });
    const { updater, read } = boot(image);
    const unhandled = vi.fn();
    let checkpoint;
    process.on("unhandledRejection", unhandled);
    try {
      await withFailedStatusWrites("ENOSPC", async () => {
        expect(updater.start(tag)).toEqual({ accepted: true });
        const job = updater.idle();
        // HTTP callers don't await the job. Allow Node to report any unhandled rejection first.
        await new Promise(setImmediate);
        expect(unhandled).not.toHaveBeenCalled();
        await expect(job).resolves.toBeUndefined();
        expect(checkpoint).toMatchObject({ fromContainerId: old.Id, originalName: "web" });
        expect(updater.status()).toMatchObject({ phase: "failed", finishedAt: expect.any(String), holdPending: false });
        expect(updater.status().logTail).toContain("IMAGE_UPDATE_FAILED 1");
        expect(read()).toMatchObject({ phase: "building", holdPending: true });
        expect(mutations).toEqual([]);
        expect(holds).toEqual([true, true, false]);
      }, (status) => {
        if (status.phase === "switching") checkpoint ??= status;
        return Boolean(checkpoint);
      });
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("fails cleanly if the initial live image job cannot be recorded", async () => {
    const update = vi.fn();
    const { updater } = boot({ update });
    await withFailedStatusWrites("ENOSPC", async () => {
      expect(updater.start(tag)).toEqual({ accepted: true });
      await expect(updater.idle()).resolves.toBeUndefined();
      expect(updater.status().phase).toBe("failed");
      expect(update).not.toHaveBeenCalled();
    });
  });

  it("keeps a committed update when cleanup progress and final status cannot be saved", async () => {
    const { updater, read } = boot({
      async update(target, { report }) {
        report({ phase: "done", cleanupPending: true });
        report({ cleanupPending: false });
        return 0;
      },
    });
    await withFailedStatusWrites("ENOSPC", async () => {
      updater.start(tag);
      await expect(updater.idle()).resolves.toBeUndefined();
      expect(updater.status()).toMatchObject({ phase: "done", cleanupPending: false });
      expect(read()).toMatchObject({ phase: "done", cleanupPending: true });
    }, (status) => status.cleanupPending === false);
  });

  it("keeps the rollback result in memory if the volume fills during a live swap", async () => {
    const swapped = Promise.withResolvers();
    const rollback = Promise.withResolvers();
    const { updater, read } = boot({
      async update(target, { report }) {
        report({ phase: "switching", fromContainerId: "a".repeat(64) });
        swapped.resolve();
        await rollback.promise;
        report({ phase: "switching" }, "==> VERIFY_HEALTH_FAILED");
        return 10;
      },
    });
    updater.start(tag);
    await swapped.promise;
    await withFailedStatusWrites("ENOSPC", async () => {
      rollback.resolve(10);
      await updater.idle();
      expect(updater.status().phase).toBe("rolled_back");
      expect(read()).toMatchObject({ phase: "switching", fromContainerId: "a".repeat(64) });
    });
  });

  it("saves image metadata before returning from the progress callback and serializes jobs", async () => {
    let observed;
    let building;
    const { updater, read } = boot({
      async update(target, { report }) {
        report({ phase: "building" });
        building = read();
        report({ phase: "switching", backupName: "web-rollback-test", fromImageId: "image-id" });
        observed = read();
        report({ phase: "verifying" });
        return 0;
      },
    });
    expect(updater.status().repoCommit).toBeNull();
    expect(updater.start(tag)).toEqual({ accepted: true });
    expect(updater.start(tag)).toEqual({ accepted: false, reason: "busy" });
    await updater.idle();
    expect(building.message).toContain("拉取");
    expect(observed).toMatchObject({ phase: "switching", backupName: "web-rollback-test", fromImageId: "image-id" });
    expect(read()).toMatchObject({ phase: "done", targetTag: tag });
  });

  it.each(["switching", "verifying"])("resumes image rollback during %s even with no commit stamp", async (phase) => {
    let resumed;
    const initial = { phase, fromCommit: null, fromImageId: "image-id", backupName: "web-rollback-test" };
    const { updater, read } = boot({
      async recover(status) { resumed = status; return 10; },
    }, initial);
    expect(updater.start(tag).reason).toBe("busy");
    await updater.idle();
    expect(resumed).toMatchObject({ backupName: initial.backupName, fromImageId: initial.fromImageId });
    expect(read().phase).toBe("rolled_back");
    expect(read().pendingRestore).toBeUndefined();
  });

  it("releases an interrupted hold before the swap without a Git restore", async () => {
    let released = false;
    const { updater, read } = boot({ async release() { released = true; } },
      { phase: "waiting", fromCommit: "a".repeat(40), holdPending: true });
    await updater.idle();
    expect(released).toBe(true);
    expect(read().phase).toBe("failed");
    expect(read().pendingRestore).toBeUndefined();
  });

  it("only retries cleanup after an acknowledged success", async () => {
    let cleaned = false;
    const { updater, read } = boot({ async cleanup() { cleaned = true; } }, { phase: "done", cleanupPending: true });
    await updater.idle();
    expect(cleaned).toBe(true);
    expect(read().phase).toBe("done");
    expect(read().cleanupPending).toBeFalsy();
  });

  it.each([[70, "failed", "拉取"], [40, "failed", "暂停"], [41, "failed", "空闲"], [10, "rolled_back", "回到"], [20, "failed", "容器"]])(
    "maps image exit %i to a panel-friendly outcome", async (code, phase, message) => {
      const { updater } = boot({ update: async () => code });
      updater.start(tag);
      await updater.idle();
      expect(updater.status().phase).toBe(phase);
      expect(updater.status().message).toContain(message);
      expect(updater.status().message).not.toContain("deploy.sh");
      if (code === 20) expect(updater.start(tag).reason).toBe("needs_recovery");
    },
  );

  it("rejects invalid settings and explains the missing Compose checkout over authenticated HTTP", async () => {
    let touched = false;
    const { updater } = boot({}, null, {
      imageRepo: "repo/app;id", acquisitionsRunning: async () => { touched = true; return false; },
    });
    await withServer(updater, "t0k3n", async (port) => {
      const post = (path, body) => call(port, { method: "POST", path, token: "t0k3n", body });
      expect((await post("/update", JSON.stringify({ tag: "v2026.02.29" }))).status).toBe(400);
      const response = await post("/update", JSON.stringify({ tag }));
      expect(response.status).toBe(400);
      expect(JSON.parse(response.body).reason).toBe("bad_image_repo");
      const tunnel = await post("/tunnel", tunnelBody());
      expect(tunnel.status).toBe(502);
      expect(JSON.parse(tunnel.body)).toMatchObject({ ok: false, reason: "compose_failed", logTail: expect.stringMatching(/OpenTunnel.*Tailscale/) });
      expect(tunnel.body).not.toContain(TUNNEL_TOKEN);
    });
    expect(touched).toBe(false);
  });
});
