import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID as owner,
  InMemoryWorkflowRepository,
  SYNC_LOCAL_CONFIG_KEY,
} from "@media-track/workflow";
import { remoteBrowsers, revokeRemoteBrowsers } from "./remote-identity";
import { TAILNET_DEVICE_PREFIX } from "./request-boundary";
import { TailnetAccess, decodeTailnetState, supportsTailnet } from "./tailnet-access";

const lan = "http://192.168.0.55:3300";
const ip = "http://100.77.55.1";
const tls = "https://mediary.example.ts.net";
const authUrl = "https://login.tailscale.com/a/abcdefghijkl";
const done: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const finish of done.splice(0).reverse()) await finish();
  vi.unstubAllEnvs();
});

class Helper extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  killed = false;
  constructor() {
    super();
    this.stdin.once("finish", () => this.kill());
  }
  state(value: object) {
    this.stdout.write(JSON.stringify(value) + "\n");
  }
  kill() {
    if (this.killed) return false;
    this.killed = true;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", 0);
    return true;
  }
}

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "private-theater-"));
  done.push(() => rm(directory, { recursive: true, force: true }));
  const repo = new InMemoryWorkflowRepository();
  if (!(await repo.getAccountById(owner)))
    await repo.createAccount({
      id: owner,
      username: "test",
      passwordHash: "hash",
      isOwner: true,
      createdAt: "t",
      groupId: null,
    });
  await repo.setAccountPassword(owner, "hash");
  const helpers: Helper[] = [];
  const closes = vi.fn(async () => {});
  const service = new TailnetAccess({
    directory,
    repo,
    port: 3000,
    binary: "no-secret",
    ingress: async () => ({ port: 3421, close: closes }),
    start: () => {
      const h = new Helper();
      helpers.push(h);
      return h as unknown as ChildProcessWithoutNullStreams;
    },
  });
  done.push(() => service.shutdown());
  const launch = async (https = false) => {
    await service.enable(lan, https);
    await tick();
    const h = helpers.at(-1)!;
    const cfg = JSON.parse(h.stdin.read().toString());
    expect(cfg).toMatchObject({ port: 3421, https, directory: path.join(directory, "node") });
    expect(cfg.secret).toMatch(/^[a-zA-Z0-9_-]{43}$/);
    return h;
  };
  return { repo, helpers, closes, service, launch, directory };
}

it("starts only with an explicit Docker capability and never during a build, demo or on desktop", () => {
  vi.stubEnv("MEDIA_TRACK_TAILNET_BIN", "/app/bin/mediary-tailnet");
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", "/app/data");
  vi.stubEnv("MEDIA_TRACK_TAILNET", "0");
  expect(supportsTailnet()).toBe(false);
  vi.stubEnv("MEDIA_TRACK_TAILNET", "1");
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  expect(supportsTailnet()).toBe(true);
  for (const key of ["MEDIA_TRACK_DESKTOP", "MEDIA_TRACK_DEMO_MODE"]) {
    vi.stubEnv(key, "1");
    expect(supportsTailnet()).toBe(false);
    vi.stubEnv(key, "0");
  }
  vi.stubEnv("NEXT_PHASE", "phase-production-build");
  expect(supportsTailnet()).toBe(false);
});

it("does not store auth links or accept stale updates after local cancellation or handoff", async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom("cancel", "handoff", "password", "eviction"), async (change) => {
      const { repo, helpers, closes, service, launch, directory } = await fixture();
      expect(service.status().enabled).toBe(false);
      service.restore();
      await tick();
      expect(helpers.length).toBe(0);
      const h = await launch();
      h.state({ phase: "login", authUrl, other: "untrusted" });
      await tick();
      expect(service.status()).toMatchObject({ phase: "login", authUrl });
      const onDisk = path.join(directory, "access.json");
      expect((await stat(onDisk)).mode & 0o077).toBe(0);
      expect(await readFile(onDisk, "utf8")).not.toContain(authUrl);
      h.state({ phase: "approval" });
      h.state({ phase: "online", address: ip });
      await tick();
      expect(service.status()).not.toHaveProperty("authUrl");
      const pair = await service.issuePairing();
      expect(pair.url.startsWith(ip + "/login#pair=")).toBe(true);
      if (change === "password") await repo.setAccountPassword(owner, "");
      if (change === "handoff" || change === "eviction")
        await repo.setAccountSetting(
          owner,
          SYNC_LOCAL_CONFIG_KEY,
          JSON.stringify(
            change === "handoff"
              ? { enabled: true, role: "follower", deviceId: "a", cinema: { hostId: "b", standbyIds: [] } }
              : { enabled: false, evictionNotice: { quarantined: true } },
          ),
        );
      if (change === "cancel") await service.disable();
      else await service.reconcile();
      expect(service.pairingStatus()).toBeNull();
      expect(h.killed).toBe(true);
      expect(service.status()).toMatchObject({ phase: "off", enabled: false });
      expect(JSON.parse(await readFile(onDisk, "utf8")).enabled).toBe(false);
      expect(closes).toHaveBeenCalled();
      service.restore();
      await tick();
      expect(helpers.length).toBe(1);
    }),
    { examples: [["cancel"], ["handoff"], ["password"], ["eviction"]], numRuns: 6 },
  );
});

it("HTTPS needs explicit permission and a helper-approved certificate name", async () => {
  const { service, helpers, launch } = await fixture();
  const first = await launch();
  first.state({ phase: "online", address: ip, canHttps: false });
  await tick();
  await expect(service.enable(lan, true)).rejects.toThrow();
  expect(first.killed).toBe(false);
  first.state({ phase: "online", address: ip, canHttps: true });
  await tick();
  const second = await launch(true);
  expect(first.killed).toBe(true);
  second.state({ phase: "online", address: tls, canHttps: true });
  await tick();
  expect(service.status().address).toBe(tls);
  await service.enable(lan, true);
  expect(helpers).toHaveLength(2);
  expect((await service.issuePairing()).url.startsWith(tls + "/login#pair=")).toBe(true);
  expect(await service.whileDisabled(async () => true)).toBe(false);
  await service.disable();
  expect(await service.whileDisabled(async () => true)).toBe(true);
});

it("each switch revokes only its own signed browsers", async () => {
  const { service, repo, launch } = await fixture();
  await launch();
  const entry = { accountId: owner, createdAt: "2026-01-01", expiresAt: "2100-01-01" };
  await repo.createSession({ ...entry, id: "original", remoteDevice: "Safari" });
  await repo.createSession({ ...entry, id: "private", remoteDevice: TAILNET_DEVICE_PREFIX + "Safari" });
  expect((await remoteBrowsers(repo, true)).map((d) => d.label)).toEqual(["Safari"]);
  const p = await remoteBrowsers(repo);
  expect(p).toHaveLength(1);
  await revokeRemoteBrowsers(repo, p[0]!.key, true);
  expect(await repo.getSession("original")).toBeTruthy();
  await revokeRemoteBrowsers(repo);
  expect(await repo.getSession("private")).toBeTruthy();
  await repo.createSession({ ...entry, id: "reconnected", remoteDevice: "Firefox" });
  await service.disable();
  expect(await repo.getSession("private")).toBeFalsy();
  expect(await repo.getSession("reconnected")).toBeTruthy();
});

it("rejects unrelated control URLs, private service names and downgrades", () => {
  for (const u of [
    authUrl + "?token=secret",
    "https://login.tailscale.com.invalid/a/abcdefgh",
    "file:///a/abcdefgh",
    "https://example.com/",
  ]) {
    expect(() => decodeTailnetState(JSON.stringify({ phase: "login", authUrl: u }), false)).toThrow();
  }
  for (const [address, https] of [
    [ip, true],
    [tls, false],
    ["http://localhost:3000", false],
    ["https://example.com", true],
  ] as const) {
    expect(() => decodeTailnetState(JSON.stringify({ phase: "online", address }), https)).toThrow();
  }
});

it("reconnecting or restarting the helper without disabling never signs out a browser", async () => {
  const { repo, launch, service } = await fixture();
  const h = await launch();
  h.state({ phase: "online", address: ip });
  await tick();
  const code = await service.issuePairing();
  await repo.createSession({
    accountId: owner,
    id: "retained",
    remoteDevice: TAILNET_DEVICE_PREFIX + "Safari",
    createdAt: "2026-01-01",
    expiresAt: "2100-01-01",
  });
  h.state({ phase: "reconnecting", address: ip });
  await tick();
  expect(service.status().address).toBe(ip);
  expect(service.pairingStatus()?.key).toBe(code.key);
  h.kill();
  await tick();
  expect(service.status().phase).toBe("error");
  await launch();
  expect(await repo.getSession("retained")).toBeTruthy();
});
