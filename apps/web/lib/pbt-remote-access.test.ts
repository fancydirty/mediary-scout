import { EventEmitter, on } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, it, expect, vi, afterEach } from "vitest";
import fc from "fast-check";
import { DEFAULT_ACCOUNT_ID, InMemoryWorkflowRepository, SYNC_LOCAL_CONFIG_KEY, verifyPassword } from "@media-track/workflow";
import { BrowserPairing, PAIR_WINDOW_MS, authorizeRemoteRequest, localControlOrigin, revokeRemoteBrowsers, remoteBrowsers } from "./remote-identity";
import { RemoteAccess, supportsRemoteAccess } from "./remote-access";
import type { OpenTunnelClientEvent, OpenTunnelPromiseClient } from "@opentunnel/client";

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

  it("an invitation is bound to the active hostname, password and a single exchange", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: PAIR_WINDOW_MS - 1 }), fc.string({maxLength: 30}), (delta, junk) => {
      const codes = new BrowserPairing();
      const first = codes.issue(origin, "hash", 1);
      const {url,expires,key} = codes.issue(origin, "hash", 10);
      const code = url.split("#pair=")[1]!;
      codes.clear(first.key);
      expect(codes.status(10)).toEqual({ key, confirmed: false });
      expect(key).not.toBe(code);
      expect(url.split("#")[0]).toBe(origin + "/login");
      expect(codes.take(first.url.split("=")[1]!,origin,"hash",10)).toBe(false);
      expect(codes.take(code,origin,"new-hash",10)).toBe(false);
      expect(codes.take(code,origin + ".elsewhere","hash",10)).toBe(false);
      expect(codes.take(junk,origin,"hash",10)).toBe(false);
      expect(codes.take(code,origin,"hash",10+delta)).toBe(true);
      expect(codes.take(code,origin,"hash",10+delta)).toBe(false);
      codes.confirm(code);
      expect(codes.status(10+delta)).toEqual({ key, confirmed: true });
      expect(codes.status(expires)).toBeNull();
      const cancelled = codes.issue(origin,"hash",10);
      codes.clear(cancelled.key);
      expect(codes.take(cancelled.url.split("=")[1]!,origin,"hash",11)).toBe(false);
      const another = codes.issue(origin,"hash",10);
      expect(codes.take(another.url.split("=")[1]!,origin,"hash",expires)).toBe(false);
    }));
  });

  it("only a local browser can control this installation", () => {
    const local = {host:"192.168.3.19:3300"};
    expect(localControlOrigin(new Headers(local))).toBe(lan);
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
    expect(await test("/api/auth/password","POST",{cookie:"__Host-mt_session=verified"})).toBe(false);
    expect(await test("/api/remote-access","POST",{cookie:"__Host-mt_session=verified"})).toBe(false);
    expect(await test("/Videos/ep/stream")).toBe(true);
    expect(await test("/settings","GET",{cookie:"mt_session=verified"})).toBe("login");
    expect(await test("/settings","GET",{cookie:"__Host-mt_session=bad"})).toBe("login");
    expect(await test("/settings","GET",{cookie:"__Host-mt_session=bad; __Host-mt_session=verified"})).toBe("login");
    expect(await test("/settings","GET",{cookie:"__Host-mt_session=verified"})).toBe(true);
    expect(await test("/settings","POST",{cookie:"__Host-mt_session=verified","next-action":"ok"})).toBe(true);
  });
});

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(),"remote-qa-"));
  dirs.push(directory);
  const repo = new InMemoryWorkflowRepository();
  const accountId = DEFAULT_ACCOUNT_ID;
  if (!await repo.getAccountById(accountId)) await repo.createAccount({
    id: accountId, username: "default", passwordHash:"", isOwner:true, createdAt:"t", groupId:null,
  });
  let identity: {hostname:string} | null = null;
  const hostname = "abc123def456.opentunnel.xyz";
  const ensure = vi.fn(async () => identity = { hostname });
  const closeGate = vi.fn(async () => {});
  const ingress = vi.fn(async (_options: { hostname: string | (() => string | undefined) }) => ({ port: 4661, close: closeGate }));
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

it("consent starts one bridge, reuses the original identity, rejects late events, and never silently changes hostname", async () => {
  const f=await fixture();
  const a=f.make();
  a.restore();
  expect(a.status().phase).toBe("off");
  expect(f.ensure).not.toHaveBeenCalled();
  const [pass,next] = await Promise.all([a.enable(lan), a.enable(lan)]);
  expect(pass?.length).toBeGreaterThanOrEqual(20);
  expect(next).toBeNull();
  await nextTurn();
  expect(f.ingress).toHaveBeenCalledTimes(1);
  expect(f.connect.mock.calls[0]![0]).not.toMatchObject({ onRouteConflict: "fail" });
  expect(f.ensure).toHaveBeenCalledTimes(1);
  const account = await f.repo.getAccountById(DEFAULT_ACCOUNT_ID);
  expect(await verifyPassword(pass!,account!.passwordHash)).toBe(true);
  const file=path.join(f.directory,"access.json");
  expect((await stat(file)).mode & 0o077).toBe(0);
  expect(await readFile(file,"utf8")).not.toContain(pass);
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
  await f.repo.createSession({...legacy,id:"sess_private",remoteDevice:"Browser"});
  const devices=await remoteBrowsers(f.repo);
  expect(devices).toHaveLength(1);expect(JSON.stringify(devices)).not.toContain("sess_private");
  await revokeRemoteBrowsers(f.repo,devices[0]!.key);
  expect(await remoteBrowsers(f.repo)).toEqual([]);
  expect(await f.repo.getSession(legacy.id)).toBeTruthy();
});

it("never leaves an undisclosed random password behind if the volume refuses a write", async () => {
  const f = await fixture();
  const access = f.make();
  // A directory in place of the file fails even when tests run as root.
  await mkdir(path.join(f.directory, "access.json"));
  await expect(access.enable(lan)).rejects.toThrow();
  expect((await f.repo.getAccountById(DEFAULT_ACCOUNT_ID))?.passwordHash).toBe("");
  expect(access.status().enabled).toBe(false);
  expect(f.connect).not.toHaveBeenCalled();
});

const memberships = [
  { enabled: true, deviceId: "a", role: "follower" },
  { enabled: true, deviceId: "a", role: "primary", cinema: { hostId: "b", standbyIds: ["a"] } },
  { enabled: false, evictionNotice: { quarantined: true } },
];

it.each(memberships)("retires consent, invitations and only tunnel logins after a role loss (%j)", async membership => {
  const f = await fixture();
  const accountId = DEFAULT_ACCOUNT_ID;
  const access = f.make();
  await f.repo.setAccountPassword(accountId, "hash");
  await access.enable(lan);
  await nextTurn();
  await access.issuePairing();
  const session = { accountId, createdAt: "2026-01-01", expiresAt: "2100-01-01" };
  await f.repo.createSession({ ...session, id: "legacy" });
  await f.repo.createSession({ ...session, id: "trusted", remoteDevice: "Web" });
  await f.repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify(membership));
  await expect(access.issuePairing()).rejects.toThrow();
  expect(access.pairingStatus()).toBeNull();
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
