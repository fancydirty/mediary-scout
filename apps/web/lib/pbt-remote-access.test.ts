import { NextRequest } from "next/server";
import { randomBytes } from "node:crypto";
import * as tunnel from "./remote-access";
import { REMOTE_SESSION_COOKIE } from "./request-boundary";
import { proxy } from "../proxy";
import type { RemoteIngressOptions } from "./remote-ingress";
import { EventEmitter, on } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, it, expect, vi, afterEach } from "vitest";
import { DEFAULT_ACCOUNT_ID, InMemoryWorkflowRepository, SYNC_LOCAL_CONFIG_KEY, type WorkflowRepository } from "@media-track/workflow";
import { advertisedLanOrigin, authorizeRemoteRequest, localControlOrigin, revokeRemoteBrowsers, remoteBrowsers } from "./remote-identity";
import { RemoteAccess, supportsRemoteAccess } from "./remote-access";
import { managedFixture } from "./sync/test-worker";
import type { OpenTunnelClientEvent, OpenTunnelPromiseClient } from "@opentunnel/client";

const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => request.headers }));
vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@media-track/workflow", async load => {
  const workflow = await load<typeof import("@media-track/workflow")>();
  return { ...workflow, fetchDistilledModelCatalog: async () => workflow.BUILTIN_FALLBACK_CATALOG };
});

const origin = "https://unit.example";
const lan = "http://192.168.3.19:3300";
const dirs: string[] = [];
const services: RemoteAccess[] = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

afterEach(async () => {
  request.headers = new Headers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const s of services.splice(0)) await s.shutdown();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("remote access", () => {
  it("requires a Docker capability, disables the service on desktop, demo and at build", () => {
    vi.stubEnv("MEDIA_TRACK_DATA_DIR", "/tmp");
    vi.stubEnv("MEDIA_TRACK_REMOTE_ACCESS", "0");
    expect(supportsRemoteAccess()).toBe(false);
    vi.stubEnv("MEDIA_TRACK_REMOTE_ACCESS", "1");
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
    vi.stubEnv("NEXT_PHASE", "");
    expect(supportsRemoteAccess()).toBe(true);
    for (const k of ["MEDIA_TRACK_DESKTOP","MEDIA_TRACK_DEMO_MODE","NEXT_PHASE"]) {
      vi.stubEnv(k,k === "NEXT_PHASE" ? "phase-production-build" : "1");
      expect(supportsRemoteAccess()).toBe(false);
      vi.stubEnv(k,"");
    }
  });

  it("only a local browser can update the saved LAN address", () => {
    const local = {host:"192.168.3.19:3300"};
    expect(localControlOrigin(new Headers(local))).toBe(lan);
    expect(advertisedLanOrigin(lan)).toBe(lan);
    for (const address of [
      "http://localhost:3000",
      "http://127.0.0.1",
      "http://[::1]:3000",
      "http://[::ffff:127.0.0.1]:3000",
      "http://[::ffff:127.255.255.1]:3000",
      "http://[::ffff:7f00:1]:3000",
      "https://cinema.example",
      "http://100.70.4.8",
    ]) {
      expect(advertisedLanOrigin(address)).toBeNull();
    }
    for (const extra of [{"x-mediary-remote":"opentunnel"},{"cf-ray":"here"},{"host":"external.example"}]) {
      expect(localControlOrigin(new Headers({...local,...extra}))).toBeNull();
    }
  });

  it("anonymous visitors reach only the public login assets and the separately guarded player handlers", async () => {
    const verify = vi.fn(async cookie => cookie==="verified");
    const test = (url: string, method = "GET", more = {}) => authorizeRemoteRequest({
      url, method, headers: { "x-mediary-remote":"opentunnel",...more },
    }, verify);
    expect(await test("/")).toBe("login");
    expect(await test("/login")).toBe(true);
    expect(await test("/login","POST",{"next-action":"job"})).toBe(false);
    expect(await test("/_next/static/a.js")).toBe(true);
    expect(await test("/api/agent/run")).toBe(false);
    expect(await test("/api/auth/password","POST",{cookie:"__Host-mt_session=verified"})).toBe(true);
    expect(await test("/api/remote-access","POST",{cookie:"__Host-mt_session=verified"})).toBe(true);
    expect(await test("/Videos/ep/stream")).toBe(true);
    expect(await test("/settings","GET",{cookie:"mt_session=verified"})).toBe("login");
    expect(await test("/settings","GET",{cookie:"__Host-mt_session=bad"})).toBe("login");
    expect(await test("/settings","GET",{cookie:"__Host-mt_session=bad; __Host-mt_session=verified"})).toBe("login");
    expect(await test("/settings","GET",{cookie:"__Host-mt_session=verified"})).toBe(true);
    expect(await test("/settings","POST",{cookie:"__Host-mt_session=verified","next-action":"ok"})).toBe(true);
  });
});

async function fixture(repo: WorkflowRepository = new InMemoryWorkflowRepository()) {
  const directory = await mkdtemp(path.join(tmpdir(),"remote-qa-"));
  dirs.push(directory);
  const accountId = DEFAULT_ACCOUNT_ID;
  if (!await repo.getAccountById(accountId)) await repo.createAccount({
    id: accountId, username: "default", passwordHash:"", isOwner:true, createdAt:"t", groupId:null,
  });
  let identity: {hostname:string} | null = null;
  const hostname = "abc123def456.opentunnel.xyz";
  const ensure = vi.fn(async () => identity = { hostname });
  const closeGate = vi.fn(async () => {});
  const ingress = vi.fn(async (_options: RemoteIngressOptions) => ({ port: 4661, close: closeGate }));
  let stream = new EventEmitter();
  const connect = vi.fn(async (options: { routes: Record<string,string>; signal: AbortSignal }) => {
    const [route] = Object.keys(options.routes);
    expect(options.routes[route!]).toBe("127.0.0.1:4661");
    const ready = identity ?? await Promise.race([
      ensure(),
      new Promise<never>((_, reject) => options.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })),
    ]);
    const events = stream = new EventEmitter();
    const { promise: closed, resolve: close } = deferred<void>();
    return {
      tunnel: ready, urls: { [route!]: "https://" + route + "." + ready.hostname },
      events: (async function* () {
        for await (const [event] of on(events, "event", { close: ["end"] })) yield event;
      })(),
      closed, close: async () => { events.emit("end"); close(); },
    };
  });
  const sdk = {
    tunnel: { get:async()=> identity, ensure, connect },
    dispose: async()=>{},
  } as unknown as OpenTunnelPromiseClient;
  const make = () => {
    const s = new RemoteAccess({directory,port:3000,repo,ingress,client:async()=>sdk});
    services.push(s);
    return s;
  };
  return { repo, directory, make, ingress, closeGate, connect, ensure, event:(e:OpenTunnelClientEvent)=>stream.emit("event",e), lose:()=>{identity=null;} };
}

it("P3 publishes the verified OpenTunnel identity on connect, reconnect and off without waiting for a periodic tick", async () => {
  const t = await managedFixture();
  try {
    const nas = t.device("nas"), viewer = t.device();
    await nas.start();
    await viewer.joinCinema();
    const f = await fixture(nas.repo), access = f.make();
    await f.repo.setAccountPassword(DEFAULT_ACCOUNT_ID, "fixture-password");
    vi.stubEnv("MEDIA_TRACK_REMOTE_ACCESS", "1");
    vi.spyOn(tunnel, "remoteAccess").mockReturnValue(access);
    const expectReplica = (endpoints: unknown[]) => vi.waitFor(async () => {
      await viewer.s.action({ op: "check" });
      expect((await viewer.s.hostEndpoints(viewer.s.mediaScope))?.endpoints).toEqual(endpoints);
    }, { timeout: 2500, interval: 150 });
    await access.enable(null);
    await nextTurn();
    const origin = access.status().address;
    expect(origin).toMatch(/opentunnel\.xyz$/);
    await expectReplica([{ kind: "opentunnel", origin }]);
    f.event({ type: "disconnected", reason: "transport" });
    await expectReplica([{ kind: "opentunnel", origin, reconnecting: true }]);
    await access.disable();
    await expectReplica([]);
  } finally { await t.close(); }
}, 12_000);

it("consent starts one bridge, reuses the original identity, rejects late events, and never silently changes hostname", async () => {
  const f=await fixture();
  const a=f.make();
  a.restore();
  expect(a.status().phase).toBe("off");
  expect(f.ensure).not.toHaveBeenCalled();
  await expect(a.enable(lan)).rejects.toThrow();
  expect(f.connect).not.toHaveBeenCalled();
  expect((await f.repo.getAccountById(DEFAULT_ACCOUNT_ID))?.passwordHash).toBe("");
  await f.repo.setAccountPassword(DEFAULT_ACCOUNT_ID,"owner-password");
  await Promise.all([a.enable(lan),a.enable(null)]);
  expect(a.status().lan).toBe(lan);
  await nextTurn();
  expect(f.ingress).toHaveBeenCalledTimes(1);
  expect(f.connect.mock.calls[0]![0]).not.toMatchObject({ onRouteConflict: "fail" });
  expect(f.ensure).toHaveBeenCalledTimes(1);
  const account = await f.repo.getAccountById(DEFAULT_ACCOUNT_ID);
  expect(account!.passwordHash).toBe("owner-password");
  const file=path.join(f.directory,"access.json");
  expect((await stat(file)).mode & 0o077).toBe(0);
  expect(await readFile(file,"utf8")).not.toContain("owner-password");
  const before=a.status();expect(before.phase).toBe("online");
  expect(before.address).toMatch(/^https:\/\/[a-f0-9]{32}\.abc123def456\.opentunnel\.xyz$/);
  f.event({type:"disconnected",reason:"transport"});await nextTurn();expect(a.status().phase).toBe("reconnecting");
  f.event({type:"connected",session:"next",routes:[]});await nextTurn();expect(a.status().phase).toBe("online");
  await a.shutdown();
  const b=f.make();b.restore();await nextTurn();
  expect(b.status()).toEqual(before);
  await b.disable();f.event({type:"connected",session:"late",routes:[]});
  expect(b.status().phase).toBe("off");
  expect(f.make().status().enabled).toBe(false);
  await b.enable(lan);await nextTurn();
  expect(b.status()).toEqual(before);
  await b.shutdown();f.lose();
  const c=f.make();c.restore();await nextTurn();
  expect(c.status().phase).toBe("error");
  expect(f.ensure).toHaveBeenCalledTimes(1);
}, 30000);

it("a close during certificate issuance never publishes the pending route",async()=>{
  const f=await fixture();
  await f.repo.setAccountPassword(DEFAULT_ACCOUNT_ID,"existing");
  const hold=deferred<{hostname:string}>();
  f.ensure.mockImplementationOnce(()=>hold.promise);
  const s=f.make();await s.enable(lan);await nextTurn();
  expect(f.ensure).toHaveBeenCalledTimes(1);
  const host = f.ingress.mock.calls[0]![0].hostname;
  expect(typeof host === "function" && host()).toBeUndefined();
  await s.disable();
  expect(f.closeGate).toHaveBeenCalled();
  expect(s.status().phase).toBe("off");
  await s.enable(lan);
  await nextTurn();
  expect(s.status().phase).toBe("online");
  hold.resolve({ hostname: "abc123def456.opentunnel.xyz" });
  await nextTurn();
  expect(typeof host === "function" && host()).toBeUndefined();
  expect(s.status().phase).toBe("online");
});

it("revocation exposes neither session id nor another installation's users",async()=>{
  const f=await fixture();
  const now = Date.now();
  const legacy={accountId:DEFAULT_ACCOUNT_ID,id:"kept",expiresAt:new Date(now+30000).toISOString(),createdAt:new Date(now).toISOString()};
  await f.repo.createSession(legacy);
  await f.repo.createSession({...legacy,id:"sess_private",remoteDevice:"Browser",remoteEntry:"proxy",remoteOrigin:origin});
  const devices=await remoteBrowsers(f.repo);
  expect(devices).toHaveLength(1);expect(JSON.stringify(devices)).not.toContain("sess_private");
  await revokeRemoteBrowsers(f.repo,{key:devices[0]!.key});
  expect(await remoteBrowsers(f.repo)).toEqual([]);
  expect(await f.repo.getSession(legacy.id)).toBeTruthy();
});

it("keeps owner credentials unchanged if the volume refuses a write", async () => {
  const f = await fixture();
  const access = f.make();
  await f.repo.setAccountPassword(DEFAULT_ACCOUNT_ID,"owner");
  // A directory in place of the file fails even when tests run as root.
  await mkdir(path.join(f.directory, "access.json"));
  await expect(access.enable(lan)).rejects.toThrow();
  expect((await f.repo.getAccountById(DEFAULT_ACCOUNT_ID))?.passwordHash).toBe("owner");
  expect(access.status().enabled).toBe(false);
  expect(f.connect).not.toHaveBeenCalled();
});

const memberships = [
  { enabled: true, deviceId: "a", role: "follower" },
  { enabled: true, deviceId: "a", role: "primary", cinema: { hostId: "b", standbyIds: ["a"] } },
  { enabled: false, evictionNotice: { quarantined: true } },
];

it.each(memberships)("retires consent and only tunnel logins after a role loss (%j)", async membership => {
  const f = await fixture();
  const accountId = DEFAULT_ACCOUNT_ID;
  const access = f.make();
  await f.repo.setAccountPassword(accountId, "hash");
  await access.enable(lan);
  await nextTurn();
  const session = { accountId, createdAt: "2026-01-01", expiresAt: "2100-01-01" };
  await f.repo.createSession({ ...session, id: "legacy" });
  await f.repo.createSession({ ...session, id: "trusted", remoteDevice: "Web", remoteEntry: "opentunnel", remoteOrigin: access.status().address! });
  await f.repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify(membership));
  await access.reconcile();
  expect(access.status()).toMatchObject({ enabled: false, phase: "off", address: null });
  expect(f.closeGate).toHaveBeenCalled();
  expect(await f.repo.getSession("trusted")).toBeNull();
  expect(await f.repo.getSession("legacy")).toBeTruthy();
  await f.repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ enabled: false }));
  const restarted = f.make();
  restarted.restore();
  await nextTurn();
  expect(restarted.status().phase).toBe("off");
  expect(f.connect).toHaveBeenCalledTimes(1);
});

it("never retries permission loss at startup, but distinguishes a temporary DB outage", async () => {
  const f = await fixture();
  const a = f.make();
  await f.repo.setAccountPassword(DEFAULT_ACCOUNT_ID, "existing");
  await a.enable(lan);
  await nextTurn();
  await a.shutdown();
  const b = f.make();
  vi.spyOn(f.repo, "getAccountById").mockRejectedValueOnce(new Error("offline"));
  b.restore();
  await nextTurn();
  expect(b.status()).toMatchObject({ enabled: true, phase: "error" });
  await f.repo.setAccountSetting(DEFAULT_ACCOUNT_ID, SYNC_LOCAL_CONFIG_KEY, JSON.stringify(memberships[0]));
  b.restore();
  await nextTurn();
  expect(b.status()).toMatchObject({ enabled: false, phase: "off", address: null });
  expect(f.connect).toHaveBeenCalledTimes(1);
});

// Exercise the real password, storage, vault, request and action boundaries.
// Only the tunnel transport, catalog and connector manifest stay offline.
it("R3.42 gives LAN, OpenTunnel and proxy owners the same host controls and enforces the signed lifetimes", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "owner-remote-"));
  dirs.push(dataDir);
  vi.stubEnv("MEDIA_TRACK_POSTGRES_URL", "");
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", path.join(dataDir, "owner.db"));
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", dataDir);
  vi.stubEnv("MEDIA_TRACK_PROXY_ORIGIN", origin);
  vi.stubEnv("MEDIA_TRACK_REMOTE_ACCESS", "1");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
  const rt = await import("./workflow-runtime");
  const repo = rt.getWorkflowRepository(), account = DEFAULT_ACCOUNT_ID;
  const f = await fixture(repo);
  const service = f.make();
  vi.spyOn(tunnel, "remoteAccess").mockReturnValue(service);
  const { POST: change } = await import("../app/api/auth/password/route");
  const { POST: login } = await import("../app/api/auth/login/route");
  const { POST: remote } = await import("../app/api/remote-access/route");
  const { resolveCurrentIsOwner } = await import("./settings-attention-server");
  const { canManageNasUpdates } = await import("./update-permissions");
  const { saveAutoUpdateAction } = await import("../app/update-actions");
  const { prepareLlmRequest } = await import("./llm-request");
  const { readModelCenter, getEnabledConnection, modelCenterView } = await import("./llm-model-center");
  const { readCredential } = await import("./llm-vault");
  const { cueMemoryScope } = await import("./cue/memory-scope");
  const { addOrUpdateConnector } = await import("./connector-registry");
  const actions = await import("../app/actions");
  const password = randomBytes(18).toString("hex");
  const headers = (url: string, entry?: "proxy" | "opentunnel") => new Headers({
    host: new URL(url).host, origin: url, "content-type": "application/json",
    ...(entry && { "x-forwarded-proto": "https", "x-mediary-remote": entry }),
  });
  function post(route: string, body: unknown, h = request.headers) {
    request.headers = h;
    return new NextRequest(new URL(route, h.get("origin")!), { method: "POST", headers: h, body: JSON.stringify(body) });
  }
  const refused: Headers[] = [];
  async function denied(h: Headers) {
    request.headers = h;
    expect(await rt.getCurrentAccountId()).toBe(rt.UNAUTHENTICATED_ACCOUNT_ID);
    expect(await resolveCurrentIsOwner()).toBe(false);
    expect(await canManageNasUpdates()).toBe(false);
    expect((await actions.saveDailySweepTimesAction(["23:57"])).success).toBe(false);
    expect((await actions.savePushSettingsAction({ serverchan: "denied" })).success).toBe(false);
    expect((await actions.getVirtualEmbyTokenAction()).ok).toBe(false);
    expect((await prepareLlmRequest(post("/api/llm/models", {})) as Response).status).toBe(401);
  }
  try {
    expect((await change(post("/api/auth/password", { password }, headers(origin, "proxy")))).status).toBe(403);
    expect((await remote(post("/api/remote-access", { action: "enable" }, headers(lan)))).status).toBe(409);
    expect((await change(post("/api/auth/password", { password }, headers(lan)))).status).toBe(200);
    expect((await remote(post("/api/remote-access", { action: "enable" }))).status).toBe(200);
    await nextTurn();
    const address = service.status().address!;
    expect(address).toMatch(/\.opentunnel\.xyz$/);
    expect((await change(post("/api/auth/password", { clear: true }))).status).toBe(409);
    const connector = await addOrUpdateConnector(repo, account, { baseUrl: "https://source.example/v1" }, {
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async () => Response.json({ protocol: "mediary-connector", protocolVersion: 1, name: "Source", version: "1.0.0",
        capabilities: { media: ["115"], subtitles: "text-v1" } }),
    });
    if (!connector.ok) throw new Error("Test connector missing");
    const sessions = [headers(lan)];
    for (const [entry, url] of [["opentunnel", address], ["proxy", origin]] as const) {
      const h = headers(url, entry);
      refused.push(h, new Headers([...h, ["cookie", "mt_session=obsolete"]]));
      for (const remember of [false, true]) {
        const response = await login(post("/api/auth/login", { password, remember }, h));
        expect(response.status, entry).toBe(200);
        const cookie = response.cookies.get(REMOTE_SESSION_COOKIE)!;
        expect(cookie.secure && cookie.httpOnly).toBe(true);
        expect(cookie.maxAge).toBe(remember ? 2592000 : undefined);
        const valid = new Headers(h);
        valid.set("cookie", REMOTE_SESSION_COOKIE + "=" + cookie.value);
        const row = await rt.currentBrowser(valid);
        expect(row?.remoteEntry).toBe(entry);
        expect(Date.parse(row!.expiresAt) - Date.parse(row!.createdAt)).toBe(remember ? 2592000000 : 28800000);
        const foreign = headers(entry === "proxy" ? address : origin, entry === "proxy" ? "opentunnel" : "proxy");
        foreign.set("cookie", valid.get("cookie")!);
        const stale = new Headers(h);
        stale.set("cookie", "mt_session=" + cookie.value);
        refused.push(foreign, stale);
        sessions.push(valid);
      }
    }
    for (const [i, h] of sessions.entries()) {
      request.headers = h;
      const actionHeaders = new Headers(h);
      actionHeaders.set("next-action", "settings");
      expect((await proxy(post("/settings", {}, actionHeaders))).headers.get("x-middleware-next")).toBe("1");
      expect(await resolveCurrentIsOwner()).toBe(true);
      expect(await canManageNasUpdates()).toBe(true);
      expect(await rt.requireAuthenticatedAccountId()).toBe(account);
      const tag = "local-" + i, key = "isolated-model-token-" + i, time = "0" + i + ":00";
      const result = await actions.saveLlmConfigAction({ baseURL: "http://127.0.0.1:11434/v1", modelId: tag, apiKey: key });
      expect(result).toMatchObject({ success: true });
      const { state } = await readModelCenter(repo, account);
      expect(modelCenterView(state).routing.defaultRef?.modelId).toBe(tag);
      expect(JSON.stringify(modelCenterView(state))).not.toContain(key);
      expect(await readCredential(repo, account, getEnabledConnection(state, state.routing.defaultRef!)!)).toBe(key);
      const prepared = await prepareLlmRequest(post("/api/llm/models", {}));
      expect("apiKey" in prepared && prepared.apiKey === key).toBe(true);
      const enabled = i % 2 === 1;
      expect((await actions.toggleConnectorAction({ connectorId: connector.item.id, enabled })).ok).toBe(true);
      const sources = await actions.getSourceEditorAction("connector", cueMemoryScope(repo, account));
      expect(sources).toMatchObject({ ok: true, connectors: [{ enabled }] });
      await repo.upsertConnectedStorage({ id: tag, accountId: account, provider: "quark", providerUid: "user-" + i,
        payload: {}, createdAt: new Date().toISOString() });
      expect(await actions.settingsDriveAnchorAction(tag)).toBe(tag);
      expect((await actions.unbindStorageAction(tag)).ok).toBe(true);
      expect(await repo.listConnectedStorages(account)).toHaveLength(0);
      expect((await actions.saveAssrtTokenAction(tag)).success).toBe(true);
      expect(await repo.getAccountSetting(account, rt.ASSRT_TOKEN_SETTING_KEY)).toBe(tag);
      expect((await actions.saveDailySweepTimesAction([time])).success).toBe(true);
      expect(await rt.getDailySweepTimes(repo)).toEqual([time]);
      expect((await actions.savePushSettingsAction({ serverchan: tag })).success).toBe(true);
      expect(await repo.getAccountSetting(account, "push_serverchan")).toBe(tag);
      expect((await actions.setVirtualEmbyEnabledAction(true)).ok).toBe(true);
      const rotated = await actions.regenerateVirtualEmbyTokenAction();
      expect(rotated.ok && !!rotated.token).toBe(true);
      expect((await actions.getVirtualEmbyTokenAction()).token === rotated.token).toBe(true);
      expect((await saveAutoUpdateAction(true, time)).ok).toBe(true);
      expect(await rt.getAutoUpdateSettings(repo)).toEqual({ enabled: true, time });
    }
    for (const h of refused) await denied(h);
    for (const h of sessions.slice(1)) {
      const other = new Headers(h);
      other.set("origin", "https://foreign.example");
      other.set("next-action", "settings");
      expect((await proxy(post("/settings", {}, other))).status).toBe(403);
      expect((await actions.savePushSettingsAction({ serverchan: "forbidden" })).success).toBe(false);
      expect((await prepareLlmRequest(post("/api/llm/models", {})) as Response).status).toBe(403);
    }
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
    expect((await login(post("/api/auth/login", { password }, sessions[1]))).status).toBe(403);
    expect(await canManageNasUpdates()).toBe(false);
    await expect(actions.saveDailySweepTimesAction(["23:57"])).rejects.toThrow(/只读/);
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    expect((await change(post("/api/auth/password", { password: password + "2", currentPassword: password }, sessions[1]))).status).toBe(200);
    for (const h of sessions.slice(1)) await denied(h);
    expect(await repo.getAccountSetting(account, "push_serverchan")).toBe("local-4");
    expect(await rt.getDailySweepTimes(repo)).toEqual(["04:00"]);
  } finally {
    await service.shutdown();
    if ("close" in repo && typeof repo.close === "function") await repo.close();
  }
}, 30000);

it("R3.43 reloads a paid B after unpaid A leaves without reassigning the installation's tunnel", async () => {
  const { managedFixture } = await import("./sync/test-worker");
  const { second } = await import("../../../packages/workflow/tests/fixtures/cinema.js");
  const site = await managedFixture();
  const nas = site.device("nas");
  const f = await fixture(nas.repo);
  const access = f.make();
  try {
    await nas.repo.setAccountPassword(DEFAULT_ACCOUNT_ID, "fixture-password-hash");
    await access.enable(lan);
    await nextTurn();
    const remote = await access.reconcile();
    expect(remote.phase).toBe("online");
    await nas.login(site.address);
    const first = await nas.s.accountView();
    expect(first).toMatchObject({ email: site.address, accountState: "inactive", enabled: false });
    expect(await access.reconcile()).toEqual(remote);
    await nas.s.action({ op: "leave" });
    expect((await nas.s.accountView()).email).toBeUndefined();
    site.f.pay();
    await nas.login(second);
    const paid = await nas.s.accountView();
    expect(paid).toMatchObject({ email: second, accountState: "active", enabled: false, passEnd: site.f.state.passEnd });
    expect(paid.scope).not.toBe(first.scope);
    await expect(nas.s.accountView(first)).rejects.toMatchObject({ code: "partition_changed" });
    await access.shutdown();
    await nas.s.close();
    const reloaded = nas.open();
    const after = await reloaded.accountView();
    expect(after).toMatchObject({ email: second, accountState: "active", passEnd: site.f.state.passEnd });
    expect(JSON.stringify(after)).not.toContain(site.address);
    const resumed = new RemoteAccess({ directory: f.directory, port: 3000, repo: reloaded.repository });
    services.push(resumed);
    expect(await resumed.reconcile()).toMatchObject({ enabled: true, address: remote.address });
    expect(f.ensure).toHaveBeenCalledTimes(1);
    expect(f.connect).toHaveBeenCalledTimes(1);
    await reloaded.action({ op: "leave" });
    expect((await reloaded.accountView()).email).toBeUndefined();
  } finally {
    await access.shutdown();
    await site.close();
  }
}, 30000);
