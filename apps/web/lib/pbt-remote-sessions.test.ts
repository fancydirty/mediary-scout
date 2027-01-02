import { randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import fc from "fast-check";
import { DEFAULT_ACCOUNT_ID, signSession } from "@media-track/workflow";
import { stampTailnetHeaders } from "./tailnet-media";
import { REMEMBER_SECONDS, REMOTE_SESSION_COOKIE } from "./request-boundary";
import { deviceKey, remoteBrowsers } from "./remote-identity";

let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));
vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
const origin = "https://cinema.example";
const scope = { remoteOrigin: origin, remoteEntry: "proxy" as const };
const remote = { host: "cinema.example", "x-forwarded-proto": "https", "x-mediary-remote": "proxy", origin };
const password = randomBytes(18).toString("hex");
const lan = { host: "192.168.1.2:3000", origin: "http://192.168.1.2:3000" };

function request(url: string, fields: Record<string,string>, input: unknown, method = "POST") {
  requestHeaders = new Headers({ ...fields, "content-type": "application/json" });
  return new NextRequest((fields.origin ?? origin) + "/api/auth/" + url, { method, headers: requestHeaders, body: JSON.stringify(input) });
}
async function boot() {
  vi.resetModules();
  vi.stubEnv("MEDIA_TRACK_POSTGRES_URL", "");
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", "");
  vi.stubEnv("MEDIA_TRACK_PROXY_ORIGIN", origin);
  vi.stubEnv("MEDIA_TRACK_REMOTE_ACCESS", "0");
  vi.stubEnv("MEDIA_TRACK_COOKIE_SECURE", "0");
  vi.stubEnv("MEDIA_TRACK_REQUIRE_LAN_AUTH", "0");
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
  const runtime = await import("./workflow-runtime");
  const { POST: change } = await import("../app/api/auth/password/route");
  const { POST: login } = await import("../app/api/auth/login/route");
  const { POST: logout } = await import("../app/api/auth/logout/route");
  const { DELETE: revoke } = await import("../app/api/auth/session/route");
  const { GET: session } = await import("../app/api/auth/session/route");
  const { GET: bootstrap } = await import("../app/api/auth/bootstrap/route");
  const { proxy } = await import("../proxy");
  return { runtime, repo: runtime.getWorkflowRepository(), login, change, logout, revoke, session, bootstrap, proxy };
}
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); requestHeaders = new Headers(); });

it("keeps the LAN operator signed in across enabling and rotation, gates anonymous writes and resets on clear", async () => {
  const { runtime, repo, login, change, logout, revoke, session, bootstrap, proxy } = await boot();
  vi.stubEnv("MEDIA_TRACK_PROXY_ORIGIN", "");
  vi.stubEnv("MEDIA_TRACK_COOKIE_SECURE", "");
  const visit = (headers: Record<string, string>, path = "/settings") => {
    requestHeaders = new Headers(headers);
    return new NextRequest(lan.origin + path, { headers });
  };
  const update = (data: unknown, h: Record<string, string> = lan) => change(request("password", h, data));
  expect((await proxy(visit(lan))).status).toBe(200);
  expect((await update({ requireLanAuth: true })).status).toBe(409);
  expect((await update({ password })).status).toBe(200);
  expect((await proxy(visit(lan))).status).toBe(200);
  expect((await update({ requireLanAuth: true, currentPassword: "wrong" })).status).toBe(401);
  expect((await update({ requireLanAuth: true, currentPassword: password }, { ...lan, origin })).status).toBe(403);
  const enabled = await update({ requireLanAuth: true, currentPassword: password });
  expect(enabled.status).toBe(200);
  expect(enabled.cookies.get("mt_session")).toMatchObject({ httpOnly: true, maxAge: REMEMBER_SECONDS });
  expect(enabled.headers.get("set-cookie")).not.toMatch(/Secure|Domain=/i);
  const owner = { ...lan, cookie: "mt_session=" + enabled.cookies.get("mt_session")!.value };
  expect((await proxy(visit(owner))).status).toBe(200);
  expect(await runtime.requireAuthenticatedAccountId()).toBe(DEFAULT_ACCOUNT_ID);
  expect(await (await bootstrap(visit(lan))).json()).toMatchObject({ remote: false, entry: "lan", passwordSet: true });
  expect((await proxy(visit(lan))).status).toBe(307);
  await expect(runtime.requireAuthenticatedAccountId()).rejects.toThrow();
  for (const body of [{ password: "hacked" }, { clear: true }, { requireLanAuth: false }]) {
    expect((await update(body)).status).toBe(401);
    expect((await update(body, owner)).status).toBe(401);
  }
  expect((await proxy(request("session", lan, {}, "DELETE"))).status).toBe(401);
  const row = await runtime.currentBrowser(new Headers(owner));
  expect(row).toMatchObject({ remoteEntry: "lan", remoteOrigin: lan.origin });
  expect(await (await session(visit(owner))).json()).toEqual({ key: deviceKey(row!.id) });
  const second = await login(request("login", lan, { password, remember: false }));
  expect(second.status).toBe(200);
  expect(second.headers.get("set-cookie")).not.toMatch(/Secure|Max-Age|Expires/i);
  const other = { ...lan, cookie: "mt_session=" + second.cookies.get("mt_session")!.value };
  expect((await proxy(visit(other))).status).toBe(200);
  const devices = await remoteBrowsers(repo, deviceKey(row!.id));
  expect(devices).toMatchObject([{ entry: "lan", origin: lan.origin }]);
  expect((await revoke(request("session", owner, { key: devices[0]!.key }, "DELETE"))).status).toBe(200);
  expect((await proxy(visit(other))).status).toBe(307);
  const rotated = await update({ password: password + "2", currentPassword: password }, owner);
  expect(rotated.status).toBe(200);
  const replacement = { ...lan, cookie: "mt_session=" + rotated.cookies.get("mt_session")!.value };
  expect((await proxy(visit(owner))).status).toBe(307);
  expect((await proxy(visit(replacement))).status).toBe(200);
  expect((await logout(request("logout", replacement, {}))).cookies.get("mt_session")?.maxAge).toBe(0);
  expect((await proxy(visit(replacement))).status).toBe(307);
  const next = await login(request("login", lan, { password: password + "2" }));
  const unlocked = { ...lan, cookie: "mt_session=" + next.cookies.get("mt_session")!.value };
  expect((await update({ clear: true, currentPassword: password + "2" }, unlocked)).status).toBe(200);
  expect(await remoteBrowsers(repo)).toEqual([]);
  expect((await update({ password })).status).toBe(200);
  expect((await proxy(visit(lan))).status).toBe(200);
}, 30000);

it("forces only configured LAN passwords, never trades public and LAN cookies or sessions, exempts desktop and verified tailnet", async () => {
  const { runtime, login, change, proxy, bootstrap } = await boot();
  vi.stubEnv("MEDIA_TRACK_REQUIRE_LAN_AUTH", "1");
  const visit = (headers: Record<string, string>) => new NextRequest(lan.origin + "/", { headers });
  expect((await proxy(visit(lan))).status).toBe(200);
  const saved = await change(request("password", lan, { password }));
  const token = saved.cookies.get("mt_session")?.value;
  expect(token).toBeTruthy();
  const owner = { ...lan, cookie: "mt_session=" + token };
  expect((await change(request("password", owner, { requireLanAuth: false, currentPassword: password }))).status).toBe(409);
  const publicToken = (await login(request("login", remote, { password }))).cookies.get(REMOTE_SESSION_COOKIE)!.value;
  for (const headers of [
    { ...remote, cookie: owner.cookie }, { ...remote, cookie: REMOTE_SESSION_COOKIE + "=" + token },
    { ...lan, cookie: "mt_session=" + publicToken }, { ...lan, cookie: REMOTE_SESSION_COOKIE + "=" + token },
    { ...owner, host: "192.168.1.2:4000" }, { ...owner, "x-forwarded-proto": "https" },
    { ...owner, cookie: owner.cookie + "; " + owner.cookie }, { ...owner, "x-mediary-remote": "tailscale" },
  ]) {
    requestHeaders = new Headers(headers);
    expect((await proxy(visit(headers))).status).toBe(307);
    expect(await runtime.getCurrentAccountId()).toBe(runtime.UNAUTHENTICATED_ACCOUNT_ID);
  }
  const tail = { host: "100.84.0.8" };
  stampTailnetHeaders(tail, "direct");
  expect((await proxy(visit(tail))).status).toBe(200);
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "1");
  requestHeaders = new Headers({ host: "127.0.0.1:45000" });
  expect((await proxy(visit({ host: "127.0.0.1:45000" }))).status).toBe(200);
  expect(await runtime.getCurrentAccountId()).toBe(DEFAULT_ACCOUNT_ID);
  expect(await runtime.currentBrowser(new Headers(owner))).toBeNull();
  expect(await (await bootstrap(visit(lan))).json()).toEqual({ remote: false, passwordSet: false });
}, 30000);

it("does not activate an unusable HTTP gate when Secure cookies are forced", async () => {
  const { runtime, change, proxy, login } = await boot();
  await runtime.setSingleUserPassword(password);
  vi.stubEnv("MEDIA_TRACK_COOKIE_SECURE", "1");
  const response = await change(request("password", lan, { requireLanAuth: true, currentPassword: password }));
  expect(response.status).toBe(409);
  expect(response.headers.get("set-cookie")).toBeNull();
  expect((await proxy(new NextRequest(lan.origin, { headers: lan }))).status).toBe(200);
  vi.stubEnv("MEDIA_TRACK_REQUIRE_LAN_AUTH", "1");
  expect((await login(request("login", lan, { password }))).status).toBe(409);
});

it("fails closed when the LAN policy or a gated password cannot be read", async () => {
  const { runtime, repo, proxy } = await boot();
  const req = new NextRequest(lan.origin, { headers: lan });
  const read = vi.spyOn(repo, "getSetting").mockRejectedValue(new Error("unavailable"));
  expect((await proxy(req)).status).toBe(503);
  expect(await runtime.getCurrentAccountId(req.headers)).toBe(runtime.UNAUTHENTICATED_ACCOUNT_ID);
  read.mockRestore();
  vi.stubEnv("MEDIA_TRACK_REQUIRE_LAN_AUTH", "1");
  vi.spyOn(repo, "getAccountById").mockRejectedValue(new Error("unavailable"));
  expect((await proxy(req)).status).toBe(503);
  expect(await runtime.getCurrentAccountId(req.headers)).toBe(runtime.UNAUTHENTICATED_ACCOUNT_ID);
});

it("refuses public first setup, permits signed private setup and binds both absolute lifetimes to one origin", async () => {
  const { runtime, repo, login, change, logout, revoke } = await boot();
  expect((await change(request("password",remote,{ password }))).status).toBe(403);
  const tail = { host: "100.84.0.8", origin: "http://100.84.0.8" };
  expect((await change(request("password",tail,{ password }))).status).toBe(403);
  stampTailnetHeaders(tail, "unknown");
  expect((await change(request("password",tail,{ password }))).status).toBe(200);
  expect((await login(request("login",tail,{password}))).status).toBe(403);
  const cookies: string[] = [];
  for (const remember of [false, true]) {
    const response = await login(request("login",remote,remember ? {password,remember} : {password}));
    expect(response.status).toBe(200);
    const header = response.headers.get("set-cookie")!;
    expect(header).toMatch(/^__Host-mt_session=/);
    for (const attr of ["Secure", "HttpOnly", "SameSite=lax", "Path=/"]) expect(header.toLowerCase()).toContain(attr.toLowerCase());
    expect(header).not.toMatch(/Domain=/i);
    if (remember) expect(header).toContain("Max-Age=" + REMEMBER_SECONDS);
    else expect(header).not.toMatch(/Max-Age|Expires/i);
    const cookie = response.cookies.get(REMOTE_SESSION_COOKIE)!.value;
    cookies.push(cookie);
    const row = await runtime.browserSession(cookie,scope);
    expect(row).toMatchObject(scope);
    expect(Date.parse(row!.expiresAt) - Date.parse(row!.createdAt)).toBe((remember ? REMEMBER_SECONDS : 8*3600)*1000);
    expect(await runtime.browserSession(cookie,{...scope,remoteEntry:"opentunnel"})).toBeNull();
    await fc.assert(fc.asyncProperty(fc.integer({min:1,max:65535}),async port => {
      expect(await runtime.browserSession(cookie,{...scope,remoteOrigin:origin+":"+port})).toBeNull();
    }),{numRuns:8});
    const h = new Headers({...remote, cookie:REMOTE_SESSION_COOKIE+"="+cookie});
    requestHeaders = h;
    expect(await runtime.requireAuthenticatedAccountId()).toBe(DEFAULT_ACCOUNT_ID);
    expect((await runtime.currentBrowser(h))?.expiresAt).toBe(row!.expiresAt);
    h.append("cookie", REMOTE_SESSION_COOKIE+"="+cookie);
    expect(await runtime.currentBrowser(h)).toBeNull();
  }
  const first = await runtime.browserSession(cookies[0]!,scope);
  const others = await remoteBrowsers(repo,deviceKey(first!.id));
  expect(others).toHaveLength(1);
  const fields = {...remote, cookie:REMOTE_SESSION_COOKIE+"="+cookies[0]};
  expect((await revoke(request("session", fields,{key:deviceKey(first!.id)},"DELETE"))).status).toBe(409);
  expect((await revoke(request("session", fields,{key:others[0]!.key},"DELETE"))).status).toBe(200);
  expect(await runtime.browserSession(cookies[1]!,scope)).toBeNull();
  expect(await runtime.browserSession(cookies[0]!,scope)).toBeTruthy();
  const third = await login(request("login",remote,{password}));
  const thirdCookie = third.cookies.get(REMOTE_SESSION_COOKIE)!.value;
  const response = await logout(request("logout",fields,{}));
  expect(response.cookies.get(REMOTE_SESSION_COOKIE)?.maxAge).toBe(0);
  expect(await runtime.browserSession(cookies[0]!,scope)).toBeNull();
  expect(await runtime.browserSession(thirdCookie,scope)).toBeTruthy();
  const changeFields = {...remote,cookie:REMOTE_SESSION_COOKIE+"="+thirdCookie};
  expect((await change(request("password",changeFields,{password:password+"2"}))).status).toBe(401);
  expect((await change(request("password",changeFields,{password:password+"2",currentPassword:password}))).status).toBe(200);
  expect(await runtime.browserSession(thirdCookie,scope)).toBeNull();
  expect(await remoteBrowsers(repo)).toEqual([]);
}, 30000);

it("rejects every old limited login and expired or non-owner session, including correctly signed ones", async () => {
  const { repo, runtime } = await boot();
  const stamp = new Date();
  const live = { accountId: DEFAULT_ACCOUNT_ID, createdAt:stamp.toISOString(), expiresAt:new Date(+stamp+60_000).toISOString() };
  for (const delta of [{}, { remoteDevice:"Safari" }, { remoteDevice:"Tailscale · Chrome" },
    { ...scope, remoteDevice:"Browser", accountId:"old-account" }, { ...scope, remoteDevice:"Browser", expiresAt:stamp.toISOString() }]) {
    const id = randomBytes(16).toString("hex");
    await repo.createSession({...live,...delta,id});
    expect(await runtime.browserSession(signSession(id,await runtime.getSessionSecret()),scope)).toBeNull();
  }
}, 30000);

it("rejects an otherwise valid login when the verified password changes before insert", async () => {
  const { runtime, repo, login } = await boot();
  await runtime.setSingleUserPassword(password);
  const insert = repo.createSession.bind(repo);
  vi.spyOn(repo,"createSession").mockImplementationOnce(async (session, expected) => {
    await repo.setAccountPassword(DEFAULT_ACCOUNT_ID, "replacement");
    return insert(session, expected);
  });
  const response = await login(request("login",remote,{password}));
  expect(response.status).toBe(401);
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(await remoteBrowsers(repo)).toEqual([]);
}, 30000);

it("accepts a 16,360-character password at login with remember=true and preserves replacement session on stale logout", async () => {
  const { runtime, login, change, logout } = await boot();
  const longPassword = "p".repeat(16_360);
  const tail = { host: "100.84.0.8", origin: "http://100.84.0.8" };
  stampTailnetHeaders(tail, "direct");
  expect((await change(request("password", tail, { password: longPassword }))).status).toBe(200);

  const first = await login(request("login", remote, { password: longPassword, remember: true }));
  expect(first.status).toBe(200);
  const firstCookie = first.cookies.get(REMOTE_SESSION_COOKIE)!.value;
  const firstRow = await runtime.browserSession(firstCookie, scope);
  expect(firstRow).toBeTruthy();

  const replacement = await login(request("login", remote, { password: longPassword, remember: false }));
  expect(replacement.status).toBe(200);
  const replacementCookie = replacement.cookies.get(REMOTE_SESSION_COOKIE)!.value;

  const staleLogout = await logout(request(
    "logout",
    { ...remote, cookie: REMOTE_SESSION_COOKIE + "=" + replacementCookie },
    { sessionKey: deviceKey(firstRow!.id) },
  ));
  expect(staleLogout.status).toBe(409);
  expect(await staleLogout.json()).toEqual({ ok: false, mismatch: true });
  expect(staleLogout.headers.has("set-cookie")).toBe(false);
  expect(await runtime.browserSession(replacementCookie, scope)).toBeTruthy();
}, 30000);
