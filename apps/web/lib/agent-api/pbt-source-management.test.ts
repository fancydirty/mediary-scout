import { createServer } from "node:http";
import { NextRequest } from "next/server";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID as owner, InMemoryWorkflowRepository, SYNC_LOCAL_CONFIG_KEY } from "@media-track/workflow";
import { CONNECTOR_REGISTRY_KEY, listConnectorsForUi, readConnectorBindings, recordConnectorSearchHealth, removeConnector, reprobeConnector, resetConnectorProbeRateLimitForTests, setConnectorEnabled } from "../connector-registry";
import { sourceSetupForDrive } from "../cue/source-setup";
import { mediaProvider } from "../discovery-sources";
import { GET as list, POST as query } from "../../app/api/agent/discovery/route";
import { POST } from "../../app/api/agent/sources/route";
import { POST as invite } from "../../app/api/settings/source-setup/route";
import { POST as claim } from "../../app/api/agent/source-setup/route";

const state = vi.hoisted(() => ({ repo: null as InMemoryWorkflowRepository | null }));
vi.mock("server-only", () => ({}));
vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
vi.mock("../workflow-runtime", async load => ({
  ...await load<typeof import("../workflow-runtime")>(), getWorkflowRepository: () => state.repo!, getCurrentAccountId: async () => owner,
}));

const admin = "fixture-owner-token";
const reader = "fixture-read-only";
const accessKey = "fixture-source-token";
const test = { keyword: "独立片目", channels: ["quark"] };
const enabled = { media: ["quark", "115"], subtitles: "none" };
let mode: "good" | "empty" | "subtitle" | "mismatch" | "fault" | "partial" | "stale" | "lost";
let requests: string[];
let listQueries: Array<string | null>;
let onSearch: (() => Promise<void>) | undefined;
let baseUrl: string;
let repo: InMemoryWorkflowRepository;
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const part of req) chunks.push(part);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  const parsedUrl = new URL(req.url!, "http://localhost");
  const path = parsedUrl.pathname;
  requests.push(path);
  if (path.startsWith("/compat/")) {
    const answer = (value: unknown) => res.end(JSON.stringify(value));
    if (path.endsWith(".json")) return res.writeHead(404).end();
    if (path === "/compat/api/health" && !req.headers.authorization) {
      return answer({ status: "ok", auth_enabled: true, channels_count: 3, plugin_count: 4 });
    }
    if (path === "/compat/api/auth/login" && !req.headers.authorization &&
        body.username === "fixture-user" && body.password === "fixture-password") {
      return answer({ username: body.username, expires_at: 4_000_000_000, token: accessKey });
    }
    if (req.headers.authorization !== "Bearer " + accessKey) return res.writeHead(401).end();
    if (path === "/compat/api/auth/verify") return answer({ valid: true });
    if (path === "/compat/api/search" && body.kw === test.keyword) {
      return answer({ code: 0, data: { total: 1, results: [{ title: "样片", channel: "local",
        links: [{ type: "quark", url: "https://pan.quark.cn/s/Test" }] }] } });
    }
    return res.writeHead(400).end();
  }
  if (req.headers.authorization !== "Bearer " + accessKey) { res.writeHead(401).end(); return; }
  const json = (data: unknown) => res.end(JSON.stringify(data));
  if (path === "/v1/manifest.json") return json({ protocol: "mediary-connector", protocolVersion: 1, name: "试映", version: "1.0.0",
    capabilities: mode === "subtitle" ? { media: [], subtitles: "text-v1" } : enabled });
  if (path === "/v1/subtitles/search") return json({ status: "ok", results: [{ ref: "raw", title: "秘密", lang: "zh" }] });
  if (path === "/v1/subtitles/fetch") return json({ filename: "zh.srt", text: "1\n00:00:01,100 --> 00:00:04,000\n正文" });
  if (mode === "lost") await repo.setAccountSetting(owner, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ enabled: true, role: "follower" }));
  if (mode === "stale") {
    const [existing] = await listConnectorsForUi(repo, owner);
    if (existing) await setConnectorEnabled(repo, owner, existing.id, false);
  }
  await onSearch?.();
  const hit = { kind: "share", title: "片目", url: "https://pan.quark.cn/s/Test", password: "hide-me", brand: "quark" };
  if (path === "/v1/list") {
    const q = parsedUrl.searchParams.get("q");
    listQueries.push(q);
    if (q !== test.keyword) { res.writeHead(400).end(); return; }
    return json({ ok: true, rows: mode === "empty" ? [] : [hit] });
  }
  if (mode === "fault") return json({ status: "fault", reason: "upstream", results: [] });
  if (mode === "mismatch") return json({ status: "ok", results: [{ ...hit, url: "https://115.com/s/else", brand: "115" }] });
  if (mode === "partial") return json({ status: "degraded", reason: "timeout", results: [hit] });
  if (path !== "/v1/search" || body.keyword !== test.keyword || !body.channels?.includes("quark")) {
    res.writeHead(400).end(); return;
  }
  return json({ status: "ok", results: mode === "empty" ? [] : [hit] });
});
const request = (value?: unknown, token = admin) => new NextRequest("http://localhost/api/agent/" + (value ? "sources" : "discovery"), {
  method: value ? "POST" : "GET", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  ...(value ? { body: JSON.stringify(value) } : {}),
});
const save = (extra: object = {}) => ({ operation: "install", kind: "connector", baseUrl, accessKey, test, ...extra });

beforeEach(async () => {
  vi.stubEnv("MEDIA_TRACK_AGENT_TOKEN", admin);
  vi.stubEnv("MEDIA_TRACK_DISCOVERY_TOKEN", reader);
  for (const k of ["MEDIA_TRACK_DEMO_MODE", "MEDIA_TRACK_DESKTOP", "MEDIA_TRACK_PLATFORM_KIND", "PROWLARR_BASE_URL", "PROWLARR_API_KEY"]) vi.stubEnv(k, undefined);
  mode = "good"; requests = []; listQueries = []; onSearch = undefined;
  repo = state.repo = new InMemoryWorkflowRepository();
  if (!await repo.getAccountById(owner)) await repo.createAccount({ id: owner, username: "owner", passwordHash: "none", groupId: null, isOwner: true, createdAt: new Date().toISOString() });
  await repo.upsertConnectedStorage({ id: "d", provider: "quark", providerUid: "demo", payload: { cookie: "fixture-cookie" }, accountId: owner, createdAt: new Date().toISOString() });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const socket = server.address();
  if (!socket || typeof socket === "string") throw new Error("Fixture did not listen");
  baseUrl = "http://127.0.0.1:" + socket.port + "/v1";
  resetConnectorProbeRateLimitForTests();
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.unstubAllEnvs();
});

it("refuses unprivileged actions, mixed payloads and demo or viewing devices before probing a source", async () => {
  for (const token of [reader, "wrong"]) expect((await POST(request(save(), token))).status).toBe(401);
  for (const bad of [{ test: undefined }, { test: { ...test, channels: ["unknown"] } }, { command: "untrusted" },
    { kind: "connector", definition: {} }, { operation: "acquire" }, { test: { ...test, episode: 1 } }, { accessKey: admin },
    { baseUrl: baseUrl + "?secret=" + accessKey }]) expect((await POST(request(save(bad)))).ok, JSON.stringify(bad)).toBe(false);
  expect((await POST(request(save({ extra: "a".repeat(600000) })))).status).toBe(413);
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
  expect((await POST(request(save()))).status).toBe(403);
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", undefined);
  await repo.setAccountSetting(owner, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ enabled: true, role: "follower" }));
  expect((await POST(request(save()))).status).toBe(403);
  expect(requests).toEqual([]);
  expect(await listConnectorsForUi(repo, owner)).toEqual([]);
});

it("checks a real query, keeps new registrations separate from updates and honors revisions on enable and disable", async () => {
  const saved = await POST(request(save()));
  expect(saved.status).toBe(200);
  expect(saved.headers.get("Cache-Control")).toContain("no-store");
  const result = await saved.json();
  expect(result).toMatchObject({ ok: true, source: { revision: 1, kind: "connector", enabled: true },
    check: { sourceId: result.source.id, media: { status: "found", matched: ["quark"] } } });
  expect(requests).toEqual(["/v1/manifest.json", "/v1/search"]);
  expect(JSON.stringify(result)).not.toMatch(/fixture-|127\.0|hide-me|https?:|片目/);
  const { id } = result.source;
  const inventory = await (await list(request(undefined, reader))).json();
  expect(inventory).toMatchObject({ environment: { role: "standalone" }, channels: ["quark"], sources: [{ id, revision: 1, lastMedia: { outcome: "found", matched: ["quark"] } }] });
  expect((await POST(request(save()))).status).toBe(409);
  const toggle = (rev: number, on: boolean) => POST(request({ operation: "setEnabled", id, rev, enabled: on }));
  expect((await toggle(1, false)).status).toBe(200);
  expect((await toggle(1, true)).status).toBe(409);
  expect((await (await toggle(2, true)).json()).source).toMatchObject({ revision: 3, enabled: true });
  const next = await POST(request(save({ replace: { id, rev: 3 }, accessKey: undefined })));
  expect(await next.json()).toMatchObject({ ok: true, source: { id, revision: 4 } });
  expect((await readConnectorBindings(repo, owner))[0]?.bearerToken).toBe(accessKey);
  expect(await repo.listActiveWorkflowRuns(owner)).toEqual([]);
  expect((await query(request({ operation: "install" }, reader))).status).toBe(400);
});

it("only an authorized recheck can clear an old probe failure, without replacing the binding or its key", async () => {
  const reserveWorkflowRun = vi.spyOn(repo, "reserveWorkflowRun");
  const { source: { id } } = await (await POST(request(save()))).json();
  await recordConnectorSearchHealth(repo, owner, id, 1, "fault", "timeout", "lastProbe");
  const before = await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY);
  const body = { operation: "recheck", id, rev: 1, test };
  expect((await POST(request(body, reader))).status).toBe(401);
  const read = await query(request({ operation: "verify", sourceId: id, ...test }, reader));
  expect(await read.json()).toMatchObject({ manifest: { status: "ok" }, media: { status: "found" } });
  expect(await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY)).toEqual(before);
  expect(await (await list(request(undefined, reader))).json()).toMatchObject({ sources: [{ id, lastProbe: "fault" }] });
  const r = await POST(request(body));
  expect(r.status).toBe(200);
  const result = await r.json();
  expect(result).toMatchObject({ source: { id, revision: 1, enabled: true }, check: { media: { status: "found", matched: ["quark"] } } });
  expect(JSON.stringify(result)).not.toMatch(/fixture-|127\.0|hide-me|https?:|片目/);
  expect(await readConnectorBindings(repo, owner)).toMatchObject([{ bearerToken: accessKey, item: {
    id, rev: 1, baseUrl, lastProbe: { status: "ok" }, lastHealth: { outcome: "found", matched: ["quark"] },
  } }]);
  const found = await query(request({ operation: "search", ...test }, reader));
  expect(await found.json()).toMatchObject({ status: "found", total: 1 });
  expect(reserveWorkflowRun).not.toHaveBeenCalled();
  expect(await repo.listActiveWorkflowRuns(owner)).toEqual([]);
});

it("keeps the result of the real query across successive failures, partial responses and recoveries", async () => {
  const { source: { id } } = await (await POST(request(save()))).json();
  const outcomes = { good: ["ok", "found"], empty: ["ok", "empty"], fault: ["fault", "failed"],
    partial: ["degraded", "partial"] } as const;
  await fc.assert(fc.asyncProperty(fc.constantFrom("good", "empty", "fault", "partial"), async next => {
    resetConnectorProbeRateLimitForTests();
    mode = next;
    const result = await POST(request({ operation: "recheck", id, rev: 1, test }));
    expect(result.status).toBe(200);
    const [status, outcome] = outcomes[next];
    expect(await result.json()).toMatchObject({ check: { media: { status: outcome } } });
    expect(await listConnectorsForUi(repo, owner)).toMatchObject([{
      id, rev: 1, enabled: true, lastProbe: { status: "ok" }, lastHealth: { status, outcome },
    }]);
    if (next === "partial") {
      const searched = await query(request({ operation: "search", ...test }, reader));
      expect(await searched.json()).toMatchObject({ status: "partial", total: 1, candidates: [{ channel: "quark" }] });
    }
  }), { examples: [["fault"], ["partial"], ["empty"], ["good"]], numRuns: 12 });
});

it("does not let a delayed recheck overwrite a newer observation, a changed binding or a role change", async () => {
  const { source: { id } } = await (await POST(request(save()))).json();
  const body = { operation: "recheck", id, rev: 1, test };
  const old = await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY);
  for (const bad of [{ baseUrl }, { accessKey }, { check: { manifest: { status: "ok" } } }]) {
    expect((await POST(request({ ...body, ...bad }))).status).toBe(400);
  }
  expect((await POST(request({ ...body, rev: 2 }))).status).toBe(409);
  expect(await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY)).toEqual(old);
  onSearch = async () => { await recordConnectorSearchHealth(repo, owner, id, 1, "fault", "newer", "lastProbe"); };
  expect((await POST(request(body))).status).toBe(409);
  expect(await listConnectorsForUi(repo, owner)).toMatchObject([{ lastProbe: { status: "fault", message: "newer" } }]);
  onSearch = undefined;
  mode = "stale";
  expect((await POST(request(body))).status).toBe(409);
  expect(await listConnectorsForUi(repo, owner)).toMatchObject([{ rev: 2, enabled: false, lastProbe: { status: "fault" } }]);
  expect((await POST(request({ ...body, rev: 2 }))).status).toBe(409);
  await setConnectorEnabled(repo, owner, id, true);
  const enabled = await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY);
  mode = "lost";
  expect((await POST(request({ ...body, rev: 3 }))).status).toBe(403);
  expect(await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY)).toEqual(enabled);
});

it("cannot overwrite an installed source with incomplete, misrouted, unverified or stale results", async () => {
  const { source } = await (await POST(request(save()))).json();
  const stateBefore = await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY);
  const update = { replace: { id: source.id, rev: 1 } };
  await fc.assert(fc.asyncProperty(fc.constantFrom("empty", "mismatch", "fault", "partial", "bad-key", "wrong-id", "wrong-url", "old-rev"), async failure => {
    resetConnectorProbeRateLimitForTests();
    requests.length = 0;
    mode = failure === "bad-key" || failure === "wrong-id" || failure === "old-rev" || failure === "wrong-url" ? "good" : failure;
    const extra = failure === "bad-key" ? { accessKey: "superseded" } :
      failure === "wrong-id" ? { replace: { id: crypto.randomUUID(), rev: 1 } } :
      failure === "wrong-url" ? { baseUrl: baseUrl + "/other" } :
      failure === "old-rev" ? { replace: { id: source.id, rev: 42 } } : {};
    const response = await POST(request(save({ ...update, ...extra })));
    if (failure === "wrong-id" || failure === "wrong-url" || failure === "old-rev") {
      expect(response.status, failure).toBe(409);
      expect(requests, failure).toEqual([]);
    } else {
      expect(response.ok, failure).toBe(false);
    }
    expect(await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY)).toBe(stateBefore);
    expect((await readConnectorBindings(repo, owner))[0]?.bearerToken).toBe(accessKey);
  }), { numRuns: 18, examples: [["empty"], ["mismatch"], ["fault"], ["partial"], ["bad-key"], ["wrong-id"], ["wrong-url"], ["old-rev"]] });
  mode = "stale";
  resetConnectorProbeRateLimitForTests();
  expect((await POST(request(save(update)))).status).toBe(409);
  expect((await listConnectorsForUi(repo, owner))[0]).toMatchObject({ enabled: false, rev: 2 });
});

it("rechecks host authority after probing", async () => {
  mode = "lost";
  expect((await POST(request(save()))).ok).toBe(false);
  expect(await listConnectorsForUi(repo, owner)).toEqual([]);
});

it("supports a subtitle-only service based on real inline text and does not return it", async () => {
  mode = "subtitle";
  const res = await POST(request(save({ test: { keyword: "片目" } })));
  const data = await res.json();
  expect(data).toMatchObject({ ok: true, check: { subtitles: { search: { status: "found" }, fetch: { status: "found" } } } });
  expect(JSON.stringify(data)).not.toMatch(/正文|秘密|fixture-/);
});

it("installs a JSON definition through the same registry only after live channels match", async () => {
  const definition = { protocol: "mediary-source", schemaVersion: 1, id: "fixture", version: "1.0.0", name: "示例",
    channels: ["quark"], auth: "bearer", request: { method: "GET", path: "/list", fields: { keyword: "q" } },
    response: { results: "rows", success: { path: "ok", equals: true }, fields: { title: "title", url: "url" } } };
  const input = { kind: "http-json", definition };
  expect((await POST(request(save({ ...input, test: { ...test, channels: ["115"] } })))).ok).toBe(false);
  requests.length = 0;
  listQueries.length = 0;
  const data = await (await POST(request(save(input)))).json();
  expect(data).toMatchObject({ ok: true, source: { revision: 1, kind: "http-json" }, check: { media: { status: "found", matched: ["quark"] } } });
  expect(requests).toEqual(["/v1/list"]);
  expect(listQueries).toEqual([test.keyword]);
  expect(JSON.stringify(data)).not.toMatch(/127\.0|fixture-source-token/);
  mode = "lost";
  expect((await POST(request(save({ ...input, replace: { id: data.source.id, rev: 1 } })))).ok).toBe(false);
  expect((await listConnectorsForUi(repo, owner))[0]!.rev).toBe(1);
});

it.each(["connector", "http-json"])("only routes the requested gap through a scoped %s after rechecks and updates", async kind => {
  const definition = { protocol: "mediary-source", schemaVersion: 1, id: "fixture", version: "1.0.0", name: "示例",
    channels: ["quark", "115"], auth: "bearer", request: { method: "GET", path: "/list", fields: { keyword: "q" } },
    response: { results: "rows", success: { path: "ok", equals: true }, fields: { title: "title", url: "url", channel: "brand" } } };
  const body = kind === "connector" ? { kind } : { kind, definition };
  await repo.upsertConnectedStorage({ id: "other", provider: "pan115", providerUid: "other", payload: { cookie: "fixture" }, accountId: owner, createdAt: new Date().toISOString() });
  const result = await (await POST(request(save({ ...body, scope: "tested" })))).json();
  expect(result).toMatchObject({ ok: true, source: { capabilities: { media: ["quark"] } } });
  const { id } = result.source;
  const inspect = async () => {
    const inventory = await (await list(request(undefined, reader))).json();
    expect(inventory.sources).toMatchObject([{ id, capabilities: { media: ["quark"] } }]);
    const connectors = await readConnectorBindings(repo, owner);
    expect(connectors[0]!.item.manifest.capabilities.media).toEqual(["quark", "115"]);
    expect(sourceSetupForDrive("pan115", connectors.map(c => c.item), false)).toBe("configure");
    expect(sourceSetupForDrive("pan115", connectors.map(c => c.item), true)).toBe("ready");
    expect(mediaProvider({ connectors }, ["115", "magnet"])).toBeUndefined();
    const count = requests.length;
    const skipped = await (await query(request({ operation: "search", keyword: test.keyword, channels: ["115"] }, reader))).json();
    expect(skipped).toMatchObject({ status: "skipped", reason: "channel_mismatch" });
    expect(requests).toHaveLength(count);
    const scoped = await (await query(request({ operation: "search", keyword: test.keyword }, reader))).json();
    expect(scoped).toMatchObject({ status: "found", total: 1, searches: [{ channels: ["quark"] }] });
  };
  await inspect();
  if (kind === "connector") expect((await reprobeConnector(repo, owner, id)).ok).toBe(true);
  const recheck = await POST(request({ operation: "recheck", id, rev: 1, test }));
  expect(await recheck.json()).toMatchObject({ ok: true, source: { capabilities: { media: ["quark"] } } });
  const saved = await POST(request(save({ ...body, replace: { id, rev: 1 } })));
  expect(await saved.json()).toMatchObject({ ok: true, source: { revision: 2, capabilities: { media: ["quark"] } } });
  await inspect();
  await fc.assert(fc.asyncProperty(fc.constantFrom("115", "magnet", "uc", "123", "guangya", "tianyi"), async other => {
    resetConnectorProbeRateLimitForTests();
    const response = await POST(request(save({ ...body, test: { ...test, channels: [other] }, replace: { id, rev: 2 } })));
    expect(response.ok).toBe(false);
    expect((await listConnectorsForUi(repo, owner))[0]?.rev).toBe(2);
  }), { numRuns: 8 });
});

it.each(["connector", "http-json"])("keeps the previous %s when a requested drive was not actually tested", async kind => {
  const definition = { protocol: "mediary-source", schemaVersion: 1, id: "fixture", version: "1.0.0", name: "示例",
    channels: ["quark"], auth: "bearer", request: { method: "GET", path: "/list", fields: { keyword: "q" } },
    response: { results: "rows", success: { path: "ok", equals: true }, fields: { title: "title", url: "url" } } };
  const body = kind === "connector" ? { kind } : { kind, definition };
  const { source } = await (await POST(request(save(body)))).json();
  expect(source.revision).toBe(1);
  const before = await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY);
  for (const channels of [["quark", "115"], undefined]) {
    const next = save({ ...body, replace: { id: source.id, rev: 1 }, test: { ...test, channels } });
    const resp = await POST(request(next));
    expect(resp.ok, JSON.stringify(channels)).toBe(false);
    expect(await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY)).toEqual(before);
  }
});


it.each(["search", "recheck"])("blocks a revoked %s before processing a delayed body or publishing a result", async operation => {
  const url = "http://127.0.0.1:4317";
  const proof = "ms_setup_" + "K".repeat(43);
  const call = (isBrowser: boolean, value: object, cookie = "") => new NextRequest(url + "/api/" + (isBrowser ? "settings" : "agent") + "/source-setup", {
    method: "POST", headers: { host: "127.0.0.1:4317", "content-type": "application/json",
      ...(isBrowser ? { origin: url, cookie } : { authorization: "Bearer " + proof }) }, body: JSON.stringify(value),
  });
  expect((await POST(request(save()))).status).toBe(200);
  const [installed] = await listConnectorsForUi(repo, owner);
  const before = await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY);
  for (const delayed of [true, false]) {
    const start = await invite(call(true, { operation: "begin" }));
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const { ticket } = await start.json();
    const { code } = await (await claim(call(false, { operation: "claim", ticket }))).json();
    expect((await invite(call(true, { operation: "approve", ticket, code }, cookie))).ok).toBe(true);
    const cancel = async () => { expect((await invite(call(true, { operation: "cancel", ticket }, cookie))).ok).toBe(true); };
    requests.length = 0;
    const record = operation === "recheck";
    const search = new NextRequest(url + "/api/agent/" + (record ? "sources" : "discovery"), {
      method: "POST", headers: { host: "127.0.0.1:4317", authorization: "Bearer " + proof, "content-type": "application/json" },
      body: JSON.stringify(record ? { operation, id: installed!.id, rev: installed!.rev, test } : { ...test, operation }),
    });
    if (delayed) {
      const reader = search.body!.getReader();
      const read = reader.read.bind(reader);
      vi.spyOn(reader, "read").mockImplementationOnce(async () => { await cancel(); return read(); });
      vi.spyOn(search.body!, "getReader").mockReturnValue(reader);
    } else onSearch = cancel;
    const result = await (record ? POST(search) : query(search));
    expect(result.status).toBe(403);
    expect(requests).toEqual(delayed ? [] : record ? ["/v1/manifest.json", "/v1/search"] : ["/v1/search"]);
    expect(JSON.stringify(await result.json())).not.toContain("片目");
    expect(await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY)).toEqual(before);
  }
});

it("uses the neutral install command and keeps a legacy binding usable through discovery, recheck, rotation and removal", async () => {
  const endpoint = new URL("/compat", baseUrl).href;
  const account = { username: "fixture-user", password: "fixture-password" };
  const submit = (extra: object) => POST(request(save({ baseUrl: endpoint, ...extra })));
  expect((await submit({ account })).status).toBe(400);
  expect((await submit({ account: { ...account, password: admin }, accessKey: undefined })).status).toBe(400);
  expect(requests).toEqual([]);
  const installed = await submit({ account, accessKey: undefined });
  expect(installed.status).toBe(200);
  const result = await installed.json();
  expect(result).toMatchObject({ source: { kind: "connector", revision: 1 }, check: { media: { status: "found", count: 1 } } });
  expect(JSON.stringify(result)).not.toMatch(/pansou|haisou|fixture-|127\.0/i);
  expect(requests.slice(0, 3)).toEqual(["/compat/api/health", "/compat/api/auth/login", "/compat/api/auth/verify"]);
  expect(requests.some(path => path.endsWith(".json"))).toBe(false);
  const { id } = result.source;
  const persisted = JSON.parse((await repo.getAccountSetting(owner, CONNECTOR_REGISTRY_KEY))!);
  expect(persisted.items[0].driver).toBe("pansou");
  Object.assign(persisted.items[0].manifest, { id: "pansou", name: "PanSou" });
  await repo.setAccountSetting(owner, CONNECTOR_REGISTRY_KEY, JSON.stringify(persisted));
  const inventory = await (await list(request(undefined, reader))).json();
  const search = await (await query(request({ operation: "search", sourceIds: [id], ...test }, reader))).json();
  const checked = await (await POST(request({ operation: "recheck", id, rev: 1, test }))).json();
  expect(inventory.sources).toMatchObject([{ id, kind: "connector", name: "自定义搜索服务" }]);
  expect(search).toMatchObject({ status: "found", total: 1 });
  expect(checked).toMatchObject({ source: { id, kind: "connector" }, check: { media: { status: "found" } } });
  expect(JSON.stringify([inventory, search, checked])).not.toMatch(/pansou|haisou|fixture-|127\.0/i);
  const rotated = await submit({ replace: { id, rev: 1 } });
  expect(await rotated.json()).toMatchObject({ source: { kind: "connector", id, revision: 2 } });
  expect(await readConnectorBindings(repo, owner)).toMatchObject([{ bearerToken: accessKey }]);
  expect(await removeConnector(repo, owner, id)).toEqual({ ok: true });
  expect(await repo.getAccountSetting(owner, "discovery:v1:secret:" + id)).toBe("");
  expect(await readConnectorBindings(repo, owner)).toEqual([]);
}, 40_000);
