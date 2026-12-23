import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { DEFAULT_ACCOUNT_ID, InMemoryWorkflowRepository, SYNC_LOCAL_CONFIG_KEY } from "@media-track/workflow";
import { NextRequest, type NextResponse } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as agent } from "../../app/api/agent/source-setup/route";
import { POST as settings } from "../../app/api/settings/source-setup/route";
import { POST as install } from "../../app/api/agent/sources/route";
import { isSourceSetupHost } from "../source-setup-host";
import { listConnectorsForUi } from "../connector-registry";
import { agentApiGuard, isSourceSetupBearer } from "./guard";

let repo: InMemoryWorkflowRepository;
let current: string;
vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
vi.mock("../workflow-runtime", () => ({
  getWorkflowRepository: () => repo,
  getCurrentAccountId: async () => current,
}));

const address = "http://192.168.0.2:3300";
const host = new URL(address).host;
const token = () => "ms_setup_" + randomBytes(32).toString("base64url");
const key = token();
const otherKey = token();
const endpoint = (path: string, headers: Record<string, string>, input?: unknown) => new NextRequest(address + "/api/" + path, {
  method: input ? "POST" : "GET",
  headers: { host, "content-type": "application/json", ...headers },
  ...(input ? { body: JSON.stringify(input) } : {}),
});
const browserCall = (input: unknown, cookie = "", headers: Record<string, string> = {}) =>
  settings(endpoint("settings/source-setup", { origin: address, cookie, ...headers }, input));
const claim = (ticket: string, proof = key, operation = "claim", headers: Record<string, string> = {}) =>
  agent(endpoint("agent/source-setup", { authorization: "Bearer " + proof, ...headers }, { operation, ticket }));
const check = (scope?: "sources" | "discovery", secret = key, headers: Record<string, string> = {}) =>
  agentApiGuard(endpoint("agent/" + (scope ?? "config"), { authorization: "Bearer " + secret, ...headers }), scope);

let cookie = "";
let clock = Date.now();
async function begin() {
  const result = await browserCall({ operation: "begin" }, cookie);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toContain("no-store");
  const setCookie = result.headers.get("set-cookie")!;
  expect(setCookie).toMatch(/HttpOnly/i);
  expect(setCookie).toMatch(/SameSite=Strict/i);
  cookie = setCookie.split(";")[0]!;
  const value = await result.json();
  expect(value).toEqual({ status: "waiting", ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), expiresAt: expect.any(String) });
  return value.ticket as string;
}

async function read(response: NextResponse, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const text = await response.text();
  for (const privateValue of [key, otherKey, cookie.split("=")[1], "hidden-password"].filter(Boolean)) {
    expect(text).not.toContain(privateValue);
  }
  return JSON.parse(text);
}
async function approve(ticket: string, proof = key) {
  const claimed = await read(await claim(ticket, proof), 200);
  const response = await browserCall({ operation: "approve", ticket, code: claimed.code }, cookie);
  expect(await read(response, 200)).toMatchObject({ status: "approved" });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock += 24 * 3600_000);
  cookie = "";
  for (const name of ["MEDIA_TRACK_DEMO_MODE", "MEDIA_TRACK_AGENT_TOKEN", "MEDIA_TRACK_DISCOVERY_TOKEN", "MEDIA_TRACK_DESKTOP", "MEDIA_TRACK_PLATFORM_KIND"]) {
    vi.stubEnv(name, undefined);
  }
  current = DEFAULT_ACCOUNT_ID;
  repo = new InMemoryWorkflowRepository();
  await repo.createAccount({ id: current, username: "owner", passwordHash: "hidden-password", isOwner: true,
    groupId: null, createdAt: "2026-10-01T00:00:00Z" });
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

it("requires a matching browser, an explicit code and an independent agent secret before scoped access", async () => {
  const ticket = await begin();
  const status = { operation: "status", ticket };
  expect((await check("discovery"))?.status).toBe(404);
  expect((await check("sources"))?.status).toBe(404);
  expect(await read(await browserCall(status, cookie), 200)).toMatchObject({ status: "waiting" });
  await read(await claim(ticket, "ms_setup_" + ticket), 403);
  await read(await claim(ticket, key, "status"), 403);
  const claimed = await read(await claim(ticket), 200);
  expect(claimed).toEqual({ status: "pending", code: expect.stringMatching(/^\d{6}$/), expiresAt: expect.any(String) });
  expect(await read(await claim(ticket), 200)).toEqual(claimed);
  expect(await read(await browserCall(status, cookie), 200)).toEqual(claimed);
  expect((await check("sources"))?.status).toBe(404);
  const input = { operation: "approve", ticket, code: claimed.code };
  await read(await browserCall(status), 403);
  await read(await browserCall(input), 403);
  await read(await browserCall({ ...input, code: claimed.code === "000000" ? "123456" : "000000" }, cookie), 409);
  await read(await claim(ticket, otherKey), 409);
  await read(await claim(ticket, otherKey, "finish"), 403);
  expect(await check("sources")).not.toBeNull();
  expect(await read(await browserCall(input, cookie), 200)).toMatchObject({ status: "approved" });
  expect(await read(await claim(ticket, key, "status"), 200)).toMatchObject({ status: "approved" });
  expect(await check("sources")).toBeNull();
  expect(await check("discovery")).toBeNull();
  expect((await check())?.status).toBe(404);
  expect((await check("sources", otherKey))?.status).toBe(404);
  expect(isSourceSetupBearer(endpoint("agent/sources", { authorization: "Bearer " + key }))).toBe(true);
  await read(await browserCall({ operation: "begin" }), 409);
  expect(await check("sources")).toBeNull();
  expect(await read(await claim(ticket, key, "finish"), 200)).toEqual({ status: "finished" });
  expect(await read(await browserCall(status, cookie), 200)).toEqual({ status: "finished" });
  expect((await check("sources"))?.status).toBe(404);
  await read(await claim(ticket), 410);
  await read(await browserCall(input, cookie), 410);
});

it("preserves the manager and discovery reader scopes and never promotes the temporary proof", async () => {
  vi.stubEnv("MEDIA_TRACK_AGENT_TOKEN", "control");
  vi.stubEnv("MEDIA_TRACK_DISCOVERY_TOKEN", "reader");
  await approve(await begin());
  expect(await check(undefined, "control")).toBeNull();
  expect(await check("sources", "control")).toBeNull();
  expect(await check("discovery", "reader")).toBeNull();
  expect((await check("sources", "reader"))?.status).toBe(401);
  expect((await check())?.status).toBe(401);
  expect((await check("sources", otherKey))?.status).toBe(401);
  expect((await check("sources", key, { authorization: "Bearer  " + key }))?.status).toBe(401);
  const trace = endpoint("agent/discovery?runId=fixture", { authorization: "Bearer " + key });
  expect((await agentApiGuard(trace, "discovery"))?.status).toBe(401);
  expect(isSourceSetupBearer(endpoint("agent/sources", { authorization: "Bearer control" }))).toBe(false);
  for (const path of ["activity", "config", "patrol", "library", "acquire"]) {
    expect((await agentApiGuard(endpoint("agent/" + path, { authorization: "Bearer " + key })))?.status).toBe(401);
  }
});

it("lets only the initiating browser replace a grant, never revives a stale ticket or extends a deadline", async () => {
  const first = await begin();
  await approve(first);
  const firstCookie = cookie;
  const second = await begin();
  expect(await check("sources")).not.toBeNull();
  await read(await browserCall({ operation: "cancel", ticket: first }, firstCookie), 410);
  await read(await claim(first, key), 410);
  await approve(second, otherKey);
  expect(await check("sources", otherKey)).toBeNull();
  expect(await check("sources", key)).not.toBeNull();
  expect(await read(await browserCall({ operation: "cancel", ticket: second }, cookie), 200)).toEqual({ status: "finished" });
  expect(await check("sources", otherKey)).not.toBeNull();
  const abandoned = await begin();
  vi.setSystemTime(Date.now() + 600_000);
  await read(await claim(abandoned), 410);
  const ticket = await begin();
  const claimed = await read(await claim(ticket), 200);
  const approved = await read(await browserCall({ operation: "approve", ticket, code: claimed.code }, cookie), 200);
  expect(approved).toMatchObject({ status: "approved" });
  vi.setSystemTime(Date.now() + 600_000);
  await read(await browserCall({ operation: "approve", ticket, code: claimed.code }, cookie), 409);
  expect(await read(await claim(ticket, key, "status"), 200)).toEqual({ status: "approved", expiresAt: approved.expiresAt });
  vi.setSystemTime(Date.now() + 1_199_999);
  expect(await check("sources")).toBeNull();
  vi.setSystemTime(Date.now() + 1);
  expect(await check("sources")).not.toBeNull();
  await read(await claim(ticket, key, "status"), 410);
});

it("requires local same-origin owner operations, rejects cross-site and invalid payloads and unapproved origins", async () => {
  for (const headers of [
    { origin: "" }, { origin: "http://evil.example" }, { "sec-fetch-site": "cross-site" },
    { host: "evil.example", origin: "http://evil.example" },
    { "x-forwarded-host": "evil.example" }, { "x-forwarded-proto": "https" },
    { "x-forwarded-for": "203.0.113.4, 10.1.1.1" }, { "x-real-ip": "100.87.0.12" },
    { "cf-ray": "1" }, { "x-mediary-remote": "opentunnel" }, { "x-mediary-remote": "tailscale" },
  ] as Array<Record<string, string>>) {
    await read(await browserCall({ operation: "begin" }, cookie, headers), 403);
  }
  await read(await browserCall({ operation: "begin" }, cookie, { "content-type": "text/plain" }), 415);
  await read(await browserCall({ operation: "begin", ignored: 1 }, cookie), 400);
  await read(await browserCall({ operation: "begin", ignored: "x".repeat(4096) }, cookie), 413);
  const ticket = await begin();
  await read(await claim(ticket, key, "claim", { origin: "http://hostile.example" }), 403);
  await read(await claim(ticket, key, "claim", { host: "192.168.0.3:3300" }), 403);
  await read(await claim(ticket, key, "claim", { host: "192.168.0.2:3301" }), 403);
  await read(await claim(ticket, "not-a-setup-bearer", "claim"), 403);
  await approve(ticket);
  expect(await check("sources", key, {
    "x-forwarded-host": host, "x-forwarded-proto": "http", "x-forwarded-for": "::ffff:192.168.0.88",
  })).toBeNull();
  for (const headers of [
    { host: "192.168.0.2:3301" }, { host: "outside.example" }, { "cf-connecting-ip": "192.168.0.2" },
    { "x-mediary-remote": "tailscale" }, { "sec-fetch-site": "cross-site" }, { origin: address },
  ] as Array<Record<string, string>>) {
    expect(await check("sources", key, headers)).not.toBeNull();
  }
  current = "acct_unauthenticated";
  await read(await browserCall({ operation: "begin" }, cookie), 403);
});

it("rejects unknown tickets and malformed invitations before reading the owner account", async () => {
  const readAccounts = vi.spyOn(repo, "listAccounts");
  await read(await claim(randomBytes(32).toString("base64url")), 410);
  await read(await claim("invalid"), 400);
  await read(await browserCall({ operation: "approve", code: "123456" }), 400);
  expect(readAccounts).not.toHaveBeenCalled();
});

it("accepts canonical LAN hosts only, including supported IPv6 literals", () => {
  for (const name of ["localhost", "127.0.0.1", "127.10.0.1", "10.1.1.2", "172.16.1.2", "172.31.1.2", "192.168.0.2", "[::1]", "[fd21::1]", "[fcff::123]"]) {
    expect(isSourceSetupHost(name), name).toBe(true);
  }
  for (const name of ["", "127.0.0.1.evil", "10.anything", "192.168.2.300", "10.1", "10.0.0.1:3000", "localhost/", "home.lan", "100.99.0.1", "169.254.1.2",
    "172.15.1.2", "172.32.1.2", "[fd7a:115c:a1e0:1::1]", "[fd00:ec2::254]", "[fd00:ec2::23]", "[::ffff:6440:1111]", "[fe80::1]", "[::]", "[2001:db8::1]"]) {
    expect(isSourceSetupHost(name), name).toBe(false);
  }
});

it("rechecks host eligibility, installation mode and the owner before each grant use", async () => {
  for (const name of ["MEDIA_TRACK_DEMO_MODE", "MEDIA_TRACK_DESKTOP"]) {
    await approve(await begin());
    vi.stubEnv(name, "1");
    await read(await browserCall({ operation: "begin" }, cookie), 403);
    expect(await check("sources")).not.toBeNull();
    vi.stubEnv(name, undefined);
  }
  const ticket = await begin();
  await approve(ticket);
  await repo.setAccountSetting(current, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ enabled: true, role: "follower", deviceId: "me" }));
  expect(await check("discovery")).not.toBeNull();
  await read(await browserCall({ operation: "begin" }, cookie), 403);
  await repo.setAccountSetting(current, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ enabled: false }));
  expect(await check("sources")).not.toBeNull();
  await approve(await begin());
  await repo.setAccountPassword(current, "changed");
  expect(await check("sources")).not.toBeNull();
});

it("does not authorize a request if consent is revoked during its asynchronous host check", async () => {
  const ticket = await begin();
  await approve(ticket);
  const role = vi.spyOn(repo, "getAccountSetting").mockImplementationOnce(async () => {
    await read(await browserCall({ operation: "cancel", ticket }, cookie), 200);
    return null;
  });
  expect(await check("sources")).not.toBeNull();
  expect(role).toHaveBeenCalled();
});

it("never commits an installation if the owner cancels while the host is searching", async () => {
  const ticket = await begin();
  await approve(ticket);
  const calls: string[] = [];
  let revoked = false;
  const server = createServer(async (req, res) => {
    calls.push(req.url!);
    if (req.url === "/manifest.json") return res.end(JSON.stringify({
      protocol: "mediary-connector", protocolVersion: 1, name: "本地资料", version: "1.0.0",
      capabilities: { media: ["quark"], subtitles: "none" },
    }));
    revoked = (await browserCall({ operation: "cancel", ticket }, cookie)).ok;
    res.end(JSON.stringify({ status: "ok", results: [
      { kind: "share", title: "测试", brand: "quark", url: "https://pan.quark.cn/s/fixture" },
    ] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const socket = server.address();
    if (!socket || typeof socket === "string") throw new Error("Fixture did not start");
    const response = await install(endpoint("agent/sources", { authorization: "Bearer " + key }, {
      operation: "install", kind: "connector", baseUrl: "http://127.0.0.1:" + socket.port,
      test: { keyword: "测试", channels: ["quark"] },
    }));
    expect(calls).toEqual(["/manifest.json", "/search"]);
    expect(revoked).toBe(true);
    expect(response.status).toBe(403);
    expect(await listConnectorsForUi(repo, current)).toHaveLength(0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it.each(["tailscale", "opentunnel", "proxy"])("approves from %s but binds the agent proof to the configured LAN origin", async entry => {
  const { stampTailnetHeaders } = await import("../tailnet-media");
  const external = entry === "tailscale" ? "http://100.72.1.3" : "https://cinema.example";
  vi.stubEnv("MEDIA_TRACK_LAN_ORIGIN", address);
  vi.stubEnv("MEDIA_TRACK_PROXY_ORIGIN", "https://cinema.example");
  const headers: Record<string,string> = { host: new URL(external).host, origin: external, "x-mediary-remote": entry,
    "x-forwarded-proto": new URL(external).protocol.slice(0,-1) };
  if (entry === "tailscale") stampTailnetHeaders(headers, "derp");
  const start = await browserCall({ operation: "begin" }, "", headers);
  const ticket = (await read(start,200)).ticket;
  const bound = start.headers.get("set-cookie")!.split(";")[0]!;
  const code = (await read(await claim(ticket),200)).code;
  await read(await browserCall({operation:"approve",ticket,code},bound),403);
  await read(await browserCall({operation:"approve",ticket,code},bound,headers),200);
  expect(await check("sources",key)).toBeNull();
  expect(await check("sources",key,headers)).not.toBeNull();
});
