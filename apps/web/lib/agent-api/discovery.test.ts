import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID, InMemoryWorkflowRepository, SYNC_LOCAL_CONFIG_KEY, type ResourceSnapshot,
} from "@media-track/workflow";
import { addOrUpdateConnector, CONNECTOR_REGISTRY_KEY, recordConnectorSearchHealth, resetConnectorProbeRateLimitForTests, setConnectorEnabled } from "../connector-registry";
import { agentApiGuard } from "./guard";
import { GET, POST } from "../../app/api/agent/discovery/route";

const state = vi.hoisted(() => ({ repo: null as InMemoryWorkflowRepository | null }));
vi.mock("server-only", () => ({}));
vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
vi.mock("../workflow-runtime", async load => ({
  ...await load<typeof import("../workflow-runtime")>(), getWorkflowRepository: () => state.repo!,
}));
const endpoint = "http://localhost/api/agent/discovery";
const reader = "read-only-test";
const accountId = DEFAULT_ACCOUNT_ID;
const now = "2026-12-16T08:00:00.000Z";
const request = (payload?: unknown, token = reader, query = "") => new NextRequest(endpoint + query, {
  method: payload ? "POST" : "GET", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  ...(payload ? { body: JSON.stringify(payload) } : {}),
});
const search = { operation: "search", keyword: "Fixture", mediaContext: { mediaType: "tv", tmdbId: 42, season: 1 }, episode: 2 };
const calls: Array<{ path: string; body: unknown }> = [];
const key = "secret-credential";
const manifest = { protocol: "mediary-connector", protocolVersion: 1, name: "Local", version: "1.0.0",
  capabilities: { media: ["quark", "115"], mediaQuery: { types: ["tv"], episode: true }, subtitles: "text-v1" } };
let revision = "1.0.0";
let subtitleValid = false;
let mode: "normal" | "failure" | "empty" | "mixed-secret" | "all-secret" = "normal";
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
  calls.push({ path: req.url!, body });
  res.setHeader("Content-Type", "application/json");
  if (req.headers.authorization !== "Bearer " + key) { res.writeHead(401).end(); return; }
  if (req.url!.endsWith("/manifest.json")) return res.end(JSON.stringify({ ...manifest, version: revision }));
  if (req.url!.endsWith("/subtitles/search")) return res.end(JSON.stringify({ status: "ok", results: [{ title: "ZH", lang: "cn", ref: "private_ref" }] }));
  if (req.url!.endsWith("/subtitles/fetch")) return res.end(JSON.stringify({ filename: "Test.srt", text: subtitleValid
    ? "1\n00:00:00,000 --> 00:00:10,000\nprivate_contents" : "<html>private_contents" }));
  if (mode === "failure") return res.end(JSON.stringify({ status: "fault", reason: "auth", results: [] }));
  const hits = [1, 2].map(i => ({ kind: "share", brand: "quark", url: "https://pan.quark.cn/s/Id" + i, password: "copycode",
    title: mode === "all-secret"
      ? "https://private.invalid/?x=" + key + " copycode #" + i
      : i === 1
        ? "Fixture S01E02"
        : mode === "mixed-secret"
          ? "https://private.invalid/?x=" + key + " copycode"
          : "https://private.invalid/?x=track copycode",
    sizeBytes: 123 }));
  res.end(JSON.stringify({ status: "ok", results: mode === "empty" ? [] : hits }));
});
let id: string;
let repo: InMemoryWorkflowRepository;
beforeEach(async () => {
  mode = "normal"; revision = "1.0.0"; subtitleValid = false;
  vi.stubEnv("MEDIA_TRACK_AGENT_TOKEN", "control-token");
  vi.stubEnv("MEDIA_TRACK_DISCOVERY_TOKEN", reader);
  for (const name of ["MEDIA_TRACK_DEMO_MODE", "PROWLARR_BASE_URL", "PROWLARR_API_KEY"]) vi.stubEnv(name, undefined);
  resetConnectorProbeRateLimitForTests();
  repo = state.repo = new InMemoryWorkflowRepository();
  if (!await repo.getAccountById(accountId)) await repo.createAccount({ id: accountId, username: "owner", isOwner: true, passwordHash: "none", groupId: null, createdAt: now });
  await repo.upsertConnectedStorage({ id: "d", accountId, provider: "quark", providerUid: "uid", payload: { cookie: "fixture" }, createdAt: now });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing fixture listener");
  const saved = await addOrUpdateConnector(repo, accountId, { baseUrl: "http://127.0.0.1:" + addr.port, bearerToken: key });
  if (!saved.ok) throw new Error(saved.message);
  id = saved.item.id;
  calls.length = 0;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.unstubAllEnvs();
});
it("can enable discovery alone without enabling the management API", async () => {
  vi.stubEnv("MEDIA_TRACK_AGENT_TOKEN", undefined);
  expect((await agentApiGuard(request(search)))?.status).toBe(404);
  expect((await GET(request(undefined, "control-token"))).status).toBe(401);
  expect(await (await GET(request())).json()).toMatchObject({ sources: [{ id }] });
  expect(await (await POST(request(search))).json()).toMatchObject({ status: "found", total: 2 });
  expect(calls.map(call => call.path)).toEqual(["/search"]);
  expect(await repo.listActiveWorkflowRuns(accountId)).toEqual([]);
});

it("only accepts scoped requests on the host and rejects untrusted query fields before network access", async () => {
  expect((await agentApiGuard(request(search)))?.status).toBe(401);
  expect((await GET(request(undefined, "control-token"))).status).toBe(200);
  expect((await GET(request(undefined, "wrong"))).status).toBe(401);
  for (const extra of [{ url: "https://example.invalid" }, { bearerToken: "x" }, { episode: -1 }, { operation: "acquire" },
    { channels: [] }, { mediaContext: { tmdbId: 42, mediaType: "movie", season: 2 } }, { offset: 1 }, { keyword: "   " }]) {
    expect((await POST(request({ ...search, ...extra }))).status).toBe(400);
  }
  expect((await POST(request({ ...search, keyword: "x".repeat(18_000) }))).status).toBe(413);
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
  expect((await POST(request(search))).status).toBe(403);
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", undefined);
  await repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ enabled: true, role: "follower", deviceId: "viewer" }));
  expect((await POST(request(search))).status).toBe(403);
  expect((await GET(request())).status).toBe(403);
  vi.stubEnv("MEDIA_TRACK_AGENT_TOKEN", undefined);
  vi.stubEnv("MEDIA_TRACK_DISCOVERY_TOKEN", undefined);
  expect((await GET(request())).status).toBe(404);
  expect(calls).toEqual([]);
});

it("bounds pages to one snapshot, masks private fields and never changes library, settings or task state", async () => {
  const before = await repo.getAccountSetting(accountId, CONNECTOR_REGISTRY_KEY);
  const cas = vi.spyOn(repo, "compareAndSetAccountSettingsBatch");
  const reserve = vi.spyOn(repo, "reserveWorkflowRun");
  const create = vi.spyOn(repo, "createUserMessage");
  const list = await (await GET(request())).json();
  expect(list).toMatchObject({ channels: ["quark"], sources: [{ id, enabled: true, kind: "connector", name: "Local" }] });
  const response = await POST(request({ ...search, limit: 1 }));
  expect(response.headers.get("cache-control")).toContain("no-store");
  const first = await response.json();
  expect(first).toMatchObject({ status: "found", total: 2, nextOffset: 1, searches: [{ sourceId: id, count: 2, status: "found" }],
    candidates: [{ title: "Fixture S01E02", channel: "quark", origins: [{ sourceId: id, revision: 1 }] }] });
  expect(calls).toEqual([{ path: "/search", body: { keyword: "Fixture", channels: ["quark"], mediaContext: search.mediaContext, episode: 2 } }]);
  const pageTwo = { ...search, offset: 1, snapshotId: first.snapshotId };
  const second = await (await POST(request(pageTwo))).json();
  expect(second).toMatchObject({ status: "found", nextOffset: null, total: 2 });
  expect(second.candidates).toHaveLength(1);
  expect(second.candidates[0]).toMatchObject({ title: "… …", channel: "quark", origins: [{ sourceId: id, revision: 1 }] });
  mode = "empty";
  expect((await POST(request(pageTwo))).status).toBe(409);
  expect(await (await POST(request(search))).json()).toMatchObject({ status: "empty", total: 0 });
  mode = "failure";
  expect(await (await POST(request(search))).json()).toMatchObject({ status: "failed", searches: [{ reason: "auth" }] });
  expect(JSON.stringify([list, first, second])).not.toMatch(/secret-credential|copycode|https?:|127\.0|providerPayload|cookie|private\.invalid/);
  expect(await repo.getAccountSetting(accountId, CONNECTOR_REGISTRY_KEY)).toBe(before);
  expect(cas).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(await repo.listActiveWorkflowRuns(accountId)).toEqual([]);
});

it("checks the declared capabilities with real search and inline subtitle fetch without saving tickets, text or status", async () => {
  const verify = { ...search, operation: "verify", sourceId: id };
  const before = await repo.getAccountSetting(accountId, CONNECTOR_REGISTRY_KEY);
  const failed = await (await POST(request(verify))).json();
  expect(failed).toMatchObject({ manifest: { status: "ok" }, media: { status: "found" }, subtitles: {
    search: { status: "found" }, fetch: { status: "failed", reason: "incompatible_text" },
  } });
  expect(calls.map(c => c.path).sort()).toEqual(["/manifest.json", "/search", "/subtitles/fetch", "/subtitles/search"]);
  subtitleValid = true;
  const verified = await (await POST(request(verify))).json();
  expect(verified.subtitles.fetch).toMatchObject({ status: "found" });
  expect(JSON.stringify([failed, verified])).not.toMatch(/private_ref|private_contents|secret-credential|copycode|https?:|127\.0/);
  expect(await repo.getAccountSetting(accountId, CONNECTOR_REGISTRY_KEY)).toBe(before);
  expect(await repo.getSetting("discovery:v1:ticket_hmac_secret")).toBeNull();
  expect(await repo.listLocalSubtitles!({ accountId, tmdbId: 42, mediaType: "tv" })).toEqual([]);
  calls.length = 0;
  revision = "2.0.0";
  expect(await (await POST(request(verify))).json()).toMatchObject({ manifest: { status: "changed" } });
  expect(calls).toHaveLength(1);
});

it("does not contact disabled, frozen, irrelevant, unavailable or conditionally inaccessible sources", async () => {
  const lookup = async () => (await POST(request(search))).json();
  expect(await (await POST(request({ ...search, channels: ["115"] }))).json()).toMatchObject({ status: "skipped" });
  expect(await (await POST(request({ operation: "search", keyword: "Fixture" }))).json()).toMatchObject({ status: "skipped", searches: [{ reason: "unsupported_context" }] });
  await repo.setConnectedStorageStatus("d", "frozen", "expired", now);
  expect(await lookup()).toMatchObject({ status: "skipped" });
  await setConnectorEnabled(repo, accountId, id, false);
  expect(await (await POST(request({ ...search, operation: "verify", sourceId: id }))).json()).toMatchObject({ status: "skipped", reason: "disabled" });
  expect(calls).toEqual([]);
});

it("links real candidate ids to retained files once without assigning success to other candidates", async () => {
  const { discoveryRun } = await import("./discovery");
  const snapshot: ResourceSnapshot = {
    id: "s", provider: "composite", createdAt: now, keyword: "fixture",
    candidates: [0, 1].map(i => ({ id: "c" + i, snapshotId: "s", index: i, type: "quark", source: "label",
      title: "private", providerPayload: { password: "secret" }, origins: [{ sourceId: id }, { sourceId: "prowlarr" }] })),
  };
  const result = discoveryRun({ resourceSnapshots: [snapshot], transferAttempts: [{
    id: "a", candidateId: "c1", status: "succeeded", providerMessage: "private", workflowRunId: "run",
    materializedFileIds: ["private-file-1", "private-file-2"], fate: { kept: 1, thrownAway: 1 },
  }] });
  expect(result.attempts).toEqual([{ candidateId: "c1", status: "succeeded", materialized: 2, kept: 1, thrownAway: 1,
    origins: [{ sourceId: id }, { sourceId: "prowlarr" }] }]);
  expect(JSON.stringify(result)).not.toMatch(/private|secret|materializedFileIds/);
});

it("checks a source package offline without following URLs, reading secrets or changing the registry", async () => {
  const definition = { protocol: "mediary-source", schemaVersion: 1, id: "collection", name: "Archive", version: "1.0.1",
    channels: ["magnet"], auth: "none", request: { method: "POST", path: "/lookup", fields: { keyword: "title" } },
    response: { results: "$", fields: { title: "name", infoHash: "hash" } },
    samples: [{ expect: "found", response: [{ name: "$title", hash: "$hash" }] }] };
  const before = await repo.getAccountSetting(accountId, CONNECTOR_REGISTRY_KEY);
  expect(await (await POST(request({ operation: "validate", definition }))).json()).toEqual({
    definitions: [{ id: "collection", version: "1.0.1", channels: ["magnet"], samplesPassed: 1 }],
  });
  for (const bad of [{ ...definition, url: "https://example.invalid" }, { ...definition, auth: key }, { ...definition, samples: [{ expect: "found", response: [] }] }]) {
    const response = await POST(request({ operation: "validate", definition: bad }));
    expect(response.status).toBe(400);
    expect(await response.text()).not.toMatch(/secret-credential|https?:/);
  }
  expect(calls).toEqual([]);
  expect(await repo.getAccountSetting(accountId, CONNECTOR_REGISTRY_KEY)).toBe(before);
});

it("drops hits reflecting bearer credentials across mixed and all-tainted search and verify without side effects", async () => {
  const before = await repo.getAccountSetting(accountId, CONNECTOR_REGISTRY_KEY);
  const cas = vi.spyOn(repo, "compareAndSetAccountSettingsBatch");
  const reserve = vi.spyOn(repo, "reserveWorkflowRun");
  const create = vi.spyOn(repo, "createUserMessage");
  const verify = { ...search, operation: "verify", sourceId: id };

  mode = "mixed-secret";
  const mixedSearch = await (await POST(request(search))).json();
  expect(mixedSearch).toMatchObject({
    status: "partial", total: 1, nextOffset: null,
    searches: [{ sourceId: id, status: "partial", count: 1, reason: "protocol" }],
    candidates: [{ title: "Fixture S01E02", channel: "quark", origins: [{ sourceId: id, revision: 1 }] }],
  });
  const mixedVerify = await (await POST(request(verify))).json();
  expect(mixedVerify).toMatchObject({
    manifest: { status: "ok" },
    media: { sourceId: id, status: "partial", count: 1, reason: "protocol" },
  });

  mode = "all-secret";
  const allSearch = await (await POST(request(search))).json();
  expect(allSearch).toMatchObject({
    status: "failed", total: 0, nextOffset: null,
    searches: [{ sourceId: id, status: "failed", count: 0, reason: "protocol" }],
    candidates: [],
  });
  const allVerify = await (await POST(request(verify))).json();
  expect(allVerify).toMatchObject({
    manifest: { status: "ok" },
    media: { sourceId: id, status: "failed", count: 0, reason: "protocol" },
  });

  expect(JSON.stringify([mixedSearch, mixedVerify, allSearch, allVerify]))
    .not.toMatch(/secret-credential|copycode|https?:|127\.0|private\.invalid|private_ref|private_contents|providerPayload|cookie/);
  expect(await repo.getAccountSetting(accountId, CONNECTOR_REGISTRY_KEY)).toBe(before);
  expect(cas).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(await repo.listActiveWorkflowRuns(accountId)).toEqual([]);
  expect(await repo.getSetting("discovery:v1:ticket_hmac_secret")).toBeNull();
  expect(await repo.listLocalSubtitles!({ accountId, tmdbId: 42, mediaType: "tv" })).toEqual([]);
});

it("projects trusted per-channel lastMedia health on GET without leaking messages or credentials", async () => {
  await repo.upsertConnectedStorage({ id: "d115", accountId, provider: "pan115", providerUid: "u115", payload: { cookie: "fixture" }, createdAt: now });
  await recordConnectorSearchHealth(repo, accountId, id, 1, "ok", undefined, "lastHealth", "found", ["quark"], ["quark"]);
  await recordConnectorSearchHealth(repo, accountId, id, 1, "fault", "upstream " + key + " internal", "lastHealth", "failed", [], ["115"]);
  const perChannel = await (await GET(request())).json();
  expect(perChannel.sources[0].lastMedia).toMatchObject({
    status: "fault", outcome: "failed", matched: ["quark"],
    channels: {
      quark: { status: "ok", outcome: "found", matched: true },
      "115": { status: "fault", outcome: "failed" },
    },
  });
  expect(Object.keys(perChannel.sources[0].lastMedia.channels.quark).sort()).toEqual(["matched", "outcome", "status"]);
  expect(Object.keys(perChannel.sources[0].lastMedia.channels["115"]).sort()).toEqual(["outcome", "status"]);
  expect(perChannel.sources[0].lastMedia.message).toBeUndefined();
  expect(JSON.stringify(perChannel)).not.toMatch(/secret-credential|upstream|internal|"message"/);

  // End-to-end: real GET /api/agent/discovery -> setup.mjs doctor isolates 115 fault from healthy quark.
  const bridge = createServer(async (req, res) => {
    const reply = await GET(new NextRequest("http://" + req.headers.host + req.url, {
      method: req.method!, headers: req.headers as Record<string, string>,
    }));
    res.writeHead(reply.status, { "Content-Type": "application/json" }).end(await reply.text());
  });
  await new Promise<void>(resolve => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const addr = bridge.address();
    if (!addr || typeof addr === "string") throw new Error("Missing bridge listener");
    const setupScript = fileURLToPath(new URL("../../../../skills/mediary-sources/scripts/setup.mjs", import.meta.url));
    const stdout = await new Promise<string>((resolve, reject) => execFile(
      process.execPath, [setupScript, "doctor", "--admin"],
      {
        timeout: 12_000, encoding: "utf8",
        env: { NODE_ENV: "test", HOME: process.cwd(), MEDIARY_BASE_URL: "http://127.0.0.1:" + addr.port, MEDIA_TRACK_AGENT_TOKEN: "control-token" },
      },
      (err, out) => err ? reject(err) : resolve(out),
    ));
    expect(stdout).not.toMatch(/secret-credential|upstream|internal|"message"/);
    const doctor = JSON.parse(stdout) as { drives: Array<{ channel: string; issues: string[] }> };
    expect(doctor.drives).toEqual(expect.arrayContaining([
      expect.objectContaining({ channel: "quark", issues: [] }),
      expect.objectContaining({ channel: "115", issues: ["fault"] }),
    ]));
  } finally {
    bridge.closeAllConnections();
    await new Promise<void>(resolve => bridge.close(() => resolve()));
  }

  await recordConnectorSearchHealth(repo, accountId, id, 1, "degraded", "truncated " + key, "lastHealth", "partial", ["115"], ["115"]);
  const partialChannel = await (await GET(request())).json();
  expect(partialChannel.sources[0].lastMedia).toMatchObject({
    status: "degraded", outcome: "partial", matched: ["115", "quark"],
    channels: {
      quark: { status: "ok", outcome: "found", matched: true },
      "115": { status: "degraded", outcome: "partial", matched: true },
    },
  });
  expect(JSON.stringify(partialChannel)).not.toMatch(/secret-credential|truncated|"message"/);

  await recordConnectorSearchHealth(repo, accountId, id, 1, "fault", "global " + key);
  const unscopedFault = await (await GET(request())).json();
  expect(unscopedFault.sources[0].lastMedia).toMatchObject({ status: "fault" });
  expect(unscopedFault.sources[0].lastMedia.channels).toBeUndefined();
  expect(JSON.stringify(unscopedFault)).not.toMatch(/secret-credential|global|"message"/);
});
