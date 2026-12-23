import { afterEach, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { PlaybackCutoff, type PlaybackPermit } from "./playback-cutoff.js";
import { MpvPlayerManager } from "./mpv-player.js";
import { isCheckoutUrl } from "./external-links.js";
import { protectedKey } from "./sync-keys.js";
import { buildServerEnv } from "./server-launch.js";

afterEach(() => { vi.useRealTimers(); });

it("viewer deadline survives wall clock rollback, sleep and unresponsive renderer", () => {
  vi.useFakeTimers();
  fc.assert(fc.property(fc.integer({ min: 1, max: 86_400_000 }), fc.boolean(), fc.integer({ min: 0, max: 200000 }), (ms, sleep, rollback) => {
    let now = 0, boot = 10_000;
    const stop = vi.fn();
    const cutoff = new PlaybackCutoff(() => now, stop, () => boot);
    const grant: PlaybackPermit = { view: "cinema", role: "viewer", deadline: ms, partition: "one", version: 1 };
    cutoff.update(grant);
    expect(cutoff.allowed()).toBe(true);
    vi.setSystemTime(Date.now() - rollback);
    now = ms - 1;
    boot += ms - 1;
    vi.advanceTimersByTime(ms - 1);
    expect(cutoff.allowed()).toBe(true);
    expect(stop).not.toHaveBeenCalled();
    boot++;
    if (sleep) cutoff.wake(); // Only the boot clock advances during suspend.
    else { now++; vi.advanceTimersByTime(1); }
    expect(stop).toHaveBeenCalledTimes(1);
    expect(cutoff.allowed()).toBe(false);
    cutoff.update(grant);
    expect(cutoff.allowed()).toBe(false);
    cutoff.dispose();
  }), { seed: 520411, numRuns: 100, examples: [[1, false, 0], [2, true, 0], [2, false, 0]] });
});

it("uses the boot deadline even before the wake notification arrives", () => {
  vi.useFakeTimers();
  let boot = 1000;
  const stop = vi.fn();
  const cutoff = new PlaybackCutoff(() => 0, stop, () => boot);
  cutoff.update({ view: "cinema", role: "viewer", deadline: 5000, partition: "one", version: 1 });
  boot += 5000;
  expect(cutoff.allowed()).toBe(false);
  expect(stop).toHaveBeenCalledOnce();
  cutoff.dispose();
});

it("known refund, eviction, account change and invalid elapsed time invalidate even a pending next track", () => {
  vi.useFakeTimers();
  fc.assert(fc.property(fc.constantFrom("expired", "removed", "wiping", "recheck", "switch", "clock"), reason => {
    let now = 100;
    const stop = vi.fn();
    const cutoff = new PlaybackCutoff(() => now, stop, () => 100);
    const frame: PlaybackPermit = { view: "cinema", role: "standby", deadline: 86400100, partition: "one", version: 1 };
    cutoff.update(frame);
    const token = cutoff.signal;
    if (reason === "switch") cutoff.update({ ...frame, partition: "two", version: 2 });
    else if (reason === "clock") { now = 99; cutoff.wake(); }
    else cutoff.update({ view: "locked", version: 2, partition: "one" });
    cutoff.update(frame);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(token.aborted).toBe(true);
    expect(cutoff.allowed()).toBe(reason === "switch");
    cutoff.dispose();
  }), { seed: 520412, numRuns: 60 });
});

it("does not kill the current host on natural expiry, but stops immediately on loss of the host assignment", () => {
  vi.useFakeTimers();
  const stop = vi.fn();
  const cutoff = new PlaybackCutoff(() => 0, stop, () => 0);
  cutoff.update({ view: "cinema", role: "host", partition: "host", version: 1 });
  vi.advanceTimersByTime(2 * 86_400_000);
  cutoff.update({ view: "solo", partition: "host", version: 2 });
  expect(cutoff.allowed()).toBe(true);
  expect(stop).not.toHaveBeenCalled();
  cutoff.update({ view: "locked", partition: "host", version: 3 });
  expect(stop).toHaveBeenCalledTimes(1);
  cutoff.dispose();
});

it("does not spawn or prefetch with an invalidated permit", async () => {
  const player = new MpvPlayerManager();
  const spawnImpl = vi.fn();
  const cleanup = vi.fn();
  const result = await player.launch({ title: "expired", url: "http://127.0.0.1:1/stream" }, {
    authorize: () => false, binaryPath: "mpv", spawnImpl, onCleanup: cleanup,
  });
  expect(result.ok).toBe(false);
  expect(spawnImpl).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledOnce();
});

it("only accepts exact HTTPS checkout origins without user information", () => {
  for (const host of ["sync.mediaryscout.app", "sync-test.mediaryscout.app", "pancake.waffo.ai"]) {
    expect(isCheckoutUrl("https://" + host + "/checkout?ref=sample")).toBe(true);
    for (const other of ["http://" + host, "https://" + host + ".invalid", "https://" + host + ":8443/", "https://www@" + host]) {
      expect(isCheckoutUrl(other)).toBe(false);
    }
  }
  expect(isCheckoutUrl("iina://weblink?url=https://sync.mediaryscout.app")).toBe(false);
});

it("rejects unavailable key protection and strips test pins from a packaged app", () => {
  const root = mkdtempSync(join(tmpdir(), "s4-key-"));
  try {
    const id = "a".repeat(32);
    const storage = { isEncryptionAvailable: () => false, getSelectedStorageBackend: () => "unknown" as const,
      encryptString: vi.fn(), decryptString: vi.fn() };
    expect(() => protectedKey(storage, root, "create", id)).toThrow("unavailable");
    expect(storage.encryptString).not.toHaveBeenCalled();
    expect(() => readFileSync(join(root, id))).toThrow();
    const launched = buildServerEnv({ sqlitePath: join(root, "test.db"), port: 3400, packaged: true,
      baseEnv: { MEDIARY_SYNC_TEST_BUILD: "1", LEASE_PUBLIC_KEYS: "test", MEDIARY_SYNC_URL: "https://sync-test.mediaryscout.app" } });
    expect(launched).not.toHaveProperty("MEDIARY_SYNC_TEST_BUILD");
    expect(launched).not.toHaveProperty("LEASE_PUBLIC_KEYS");
    expect(launched).not.toHaveProperty("MEDIARY_SYNC_URL");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("kills a live process before a delayed next-track callback can load or prefetch another episode", async () => {
  const manager = new MpvPlayerManager();
  let child: ChildProcess | undefined;
  let now = 1;
  let stopped: Promise<void> | undefined;
  const cutoff = new PlaybackCutoff(() => now, () => { stopped = manager.stop({ cutoff: true }); }, () => now);
  cutoff.update({ view: "cinema", role: "viewer", deadline: 30_000, partition: "cinema", version: 1 });
  const allow = cutoff.signal;
  const cleaned = vi.fn();
  const second = vi.fn();
  const loads: string[] = [];
  let entered!: () => void, resolve!: () => void;
  const pending = new Promise<void>(done => { entered = done; });
  const resume = new Promise<void>(done => { resolve = done; });
  const server = createServer(socket => {
    socket.on("error", (err: NodeJS.ErrnoException) => {
      if (!allow.aborted || (err.code !== "EPIPE" && err.code !== "ECONNRESET")) throw err;
    });
    createInterface({ input: socket }).on("line", line => {
      const { command, request_id } = JSON.parse(line);
      if (allow.aborted) return;
      socket.write(JSON.stringify({ request_id, error: "success" }) + "\n");
      if (command[0] === "loadfile") {
        loads.push(command[1]);
        socket.write('{"event":"file-loaded"}\n{"event":"end-file","reason":"eof"}\n');
      }
    });
  });
  try {
    const result = await manager.launch({ title: "E1", url: "http://127.0.0.1/one" }, {
      binaryPath: "process-fixture", authorize: () => !allow.aborted && cutoff.allowed(),
      spawnImpl: ((_bin: string, args: string[]) => {
        const prefix = "--input-ipc-server=";
        server.listen(args.find(arg => arg.startsWith(prefix))!.slice(prefix.length));
        child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        return child;
      }) as typeof spawn,
      onCleanup: cleaned,
      resolveNextTrack: async () => {
        entered();
        await resume;
        if (!allow.aborted) second();
        return { track: { title: "E2", url: "http://127.0.0.1/two" } };
      },
    });
    expect(result.ok).toBe(true);
    await pending;
    expect(child!.pid).toBeGreaterThan(0);
    expect(child!.exitCode).toBeNull();
    now = 30_000;
    cutoff.wake();
    await stopped;
    resolve();
    await new Promise(done => setImmediate(done));
    expect(child!.signalCode).toBe("SIGKILL");
    expect(() => process.kill(child!.pid!, 0)).toThrow();
    expect(cleaned).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(loads).toEqual(["http://127.0.0.1/one"]);
  } finally {
    resolve();
    cutoff.dispose();
    await manager.stop({ cutoff: true });
    server.close();
  }
});
