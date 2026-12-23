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

function request(url: string, fields: Record<string,string>, input: unknown, method = "POST") {
  requestHeaders = new Headers({ ...fields, "content-type": "application/json" });
  return new NextRequest(origin + "/api/auth/" + url, { method, headers: requestHeaders, body: JSON.stringify(input) });
}
async function boot() {
  vi.resetModules();
  vi.stubEnv("MEDIA_TRACK_POSTGRES_URL", "");
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  vi.stubEnv("MEDIA_TRACK_PROXY_ORIGIN", origin);
  vi.stubEnv("MEDIA_TRACK_REMOTE_ACCESS", "0");
  vi.stubEnv("MEDIA_TRACK_COOKIE_SECURE", "0");
  const runtime = await import("./workflow-runtime");
  const { POST: change } = await import("../app/api/auth/password/route");
  const { POST: login } = await import("../app/api/auth/login/route");
  const { POST: logout } = await import("../app/api/auth/logout/route");
  const { DELETE: revoke } = await import("../app/api/auth/session/route");
  return { runtime, repo: runtime.getWorkflowRepository(), login, change, logout, revoke };
}
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); requestHeaders = new Headers(); });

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
  expect((await change(request("password",changeFields,{password:password+"2"}))).status).toBe(200);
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
