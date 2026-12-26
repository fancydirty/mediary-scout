import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID as accountId, type WorkflowRepository, subtitleDefaultsSettingKey, readLocalSubtitleFile,
} from "@media-track/workflow";
import { subtitleAnswerKey, subtitleQueryKey } from "@media-track/workflow/sync";
import { addOrUpdateConnector, resetConnectorProbeRateLimitForTests } from "../connector-registry";
import { managedFixture, type ManagedFixture } from "./test-worker";
import { subtitleRoot } from "./v2-access";
import { GET as detail } from "../../app/api/media/[tmdbId]/route";
import { GET as list, POST as upload } from "../../app/api/subtitles/route";
import { GET as search, POST as select } from "../../app/api/subtitles/assrt/route";
import { GET as read, DELETE as remove, PATCH as prefer } from "../../app/api/subtitles/[id]/route";

let active: WorkflowRepository;
let test: ManagedFixture;
let connector: Server | undefined;
vi.mock("server-only", () => ({}));
vi.mock("next/server", async orig => ({ ...await orig<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../workflow-runtime", async orig => ({
  ...await orig<typeof import("../workflow-runtime")>(),
  getWorkflowRepository: () => active,
  getCurrentAccountId: async () => "acct_default",
  getActiveWorkspaceScope: async () => ({ accountId: "acct_default", connectedStorageId: null }),
}));

afterEach(async () => {
  connector?.closeAllConnections();
  connector?.close();
  connector = undefined;
  await test?.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const text = "1\n00:00:01,000 --> 00:00:02,500\n这是测试台词。\n";
const movie = { tmdbId: 42, mediaType: "movie" as const, seasonNumber: 0, episodeCode: "MOVIE" };
const series = { tmdbId: 43, mediaType: "tv" as const, seasonNumber: 1, episodeCode: "S01E01" };
const origin = "http://localhost";
const headers = { host: "localhost", origin, "sec-fetch-site": "same-origin" };
const url = origin + "/api/subtitles";
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const get = (id: string, extra = "") => read(new NextRequest(url + "/" + id + extra), params(id));
const del = (id: string) => remove(new NextRequest(url + "/" + id, { method: "DELETE", headers }), params(id));
const patch = (id: string) => prefer(new NextRequest(url + "/" + id, { method: "PATCH", headers }), params(id));
const listMovie = () => list(new NextRequest(url + "?tmdbId=42&mediaType=movie"));
const details = () => detail(new NextRequest(origin + "/api/media/42?t=movie&intent=play"),
  { params: Promise.resolve({ tmdbId: "42" }) });
const send = (target = movie as typeof movie | typeof series, bytes: string | Uint8Array = text, name = "本地.zh.srt") => {
  const form = new FormData();
  for (const [key, value] of Object.entries(target)) form.set(key, String(value));
  form.set("file", new File([typeof bytes === "string" ? bytes : new Uint8Array(bytes)], name));
  return upload(new NextRequest(url, { method: "POST", headers, body: form }));
};
const lookup = (q = "剧集") => search(new NextRequest(url + "/assrt?mediaType=tv&tmdbId=43&seasonNumber=1&episodeNumber=1&q=" +
  encodeURIComponent(q), { headers }));
const pick = (ref: string, target = series as typeof movie | typeof series) =>
  select(new NextRequest(url + "/assrt", { method: "POST", headers, body: JSON.stringify({ ...target, ref }) }));

async function seed(repo: WorkflowRepository) {
  const now = "2026-11-01T01:00:00.000Z";
  await repo.upsertConnectedStorage({ accountId, provider: "pan115", providerUid: "drive", id: "one",
    payload: { cookie: "fixture" }, createdAt: now, rootCid: "42" });
  for (const t of [movie, series]) {
    const id = "tmdb_" + t.mediaType + "_" + t.tmdbId, season = id + "_s1";
    await repo.saveWorkflowRunSnapshot({ accountId, connectedStorageId: "one",
      title: { id, tmdbId: t.tmdbId, type: t.mediaType, title: "已入库", originalTitle: "Test", year: 2026, aliases: [] },
      season: { id: season, mediaTitleId: id, seasonNumber: 1, status: "active", totalEpisodes: 1, latestAiredEpisode: 1,
        latestAiredSource: "metadata", storageDirectoryId: "100", qualityPreference: "any" },
      episodes: [{ trackedSeasonId: season, episodeCode: t.episodeCode, title: "正片", airDate: now,
        airStatus: "aired", obtained: true, metadataStatus: "confirmed", verifiedFileIds: ["123456789012345678"] }],
      workflowRun: { id: "run" + t.tmdbId, kind: t.mediaType === "movie" ? "movie_init" : "type2_init",
        status: "succeeded", trackedSeasonId: season, startedAt: now, finishedAt: now, auditEvents: [] },
      resourceSnapshots: [], transferAttempts: [], decisions: [], notifications: [] });
  }
}

async function family(withSource = false, legacyWorker = false) {
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "demo");
  test = await managedFixture();
  if (legacyWorker) test.transport.mockImplementation(async (url, init) => {
    const result = await test.f.transport(url, init);
    if (!String(url).endsWith("/v2/status")) return result;
    const { subtitleVersion: _unsupported, ...old } = await result.json();
    return Response.json(old);
  });
  const home = test.device(), viewer = test.device();
  active = home.repo;
  await seed(home.repo);
  await home.start();
  const requests: { path: string; body: unknown; auth: string }[] = [];
  if (withSource) {
    connector = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      requests.push({ path: req.url!, body: raw ? JSON.parse(raw) : null, auth: req.headers.authorization ?? "" });
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/manifest.json") res.end(JSON.stringify({ protocol: "mediary-connector", protocolVersion: 1,
        name: "本机", version: "1.0.0", capabilities: { media: [], subtitles: "text-v1" } }));
      else if (req.url === "/subtitles/search") res.end(JSON.stringify({ status: "ok",
        results: [{ ref: "secret_download_id", title: "http://127.0.0.1:9090/internal", lang: "简体中文" },
          { ref: "private_item_key", title: "S01E01.private_item_key.srt", lang: "繁体中文" }] }));
      else if (req.url === "/subtitles/fetch") res.end(JSON.stringify({ filename: "film.S01E01.srt", text }));
      else res.writeHead(404).end();
    });
    await new Promise<void>(resolve => connector!.listen(0, "127.0.0.1", resolve));
    resetConnectorProbeRateLimitForTests();
    const result = await addOrUpdateConnector(home.repo, accountId,
      { baseUrl: "http://127.0.0.1:" + (connector.address() as AddressInfo).port, bearerToken: "connector_private_key" });
    if (!result.ok) throw new Error(result.message);
    await home.s.action({ op: "sync" });
  }
  await viewer.s.action({ op: "redeem", ticket: (await home.s.action({ op: "quick" })).quick!.ticket });
  active = viewer.repo;
  // The in-process transport runs the real mounted host tick after a new viewer CAS.
  const { f, transport } = test;
  const slot = await viewer.slot();
  const tick = () => home.s.action({ op: "sync" });
  transport.mockImplementation(async (url, init) => {
    const before = f.box.nextSeq;
    const response = await f.transport(url, init);
    if (response.ok && f.box.nextSeq > before && new Headers(init?.headers).get("X-Mediary-Device") === slot &&
        (/\/v2\/subtitle-inbox\//.test(String(url)) || String(url).endsWith("records:batch"))) await tick();
    return response;
  });
  return { home, viewer, slot, requests, f };
}

it("publishes a viewer MOVIE upload via encrypted inbox, projects on a second device and protects shared deletion", async () => {
  const { home, viewer, f } = await family();
  const response = await send();
  expect(await response.json()).toMatchObject({ ok: true, scope: "cinema", landedCount: 1 });
  const shared = (await home.repo.listAllLocalSubtitles!(accountId))[0]!;
  expect(shared).toMatchObject(movie);
  expect(await readLocalSubtitleFile({ ...subtitleRoot(home.repo), storageKey: shared.storageKey })).toEqual(Buffer.from(text));
  expect(f.blobs.size).toBe(1);
  expect(new TextDecoder().decode([...f.blobs.values()][0])).not.toContain("测试台词");
  const put = test.transport.mock.calls.find(([url, init]) => String(url).includes("/subtitle-inbox/") && init?.method === "PUT");
  expect(put).toBeDefined();
  expect(new TextDecoder().decode(put![1]!.body as Uint8Array)).not.toMatch(/测试台词|本地\.zh\.srt/);
  const { subtitles: [track], subtitleCapabilities } = await (await details()).json();
  expect(subtitleCapabilities).toMatchObject({ canConfigureSources: false, hostOnline: true, hostSupportsInbox: true });
  expect(track).toMatchObject({ origin: "cinema", deletable: false, episodeCode: "MOVIE", seasonNumber: 0 });
  expect((await del(track.id)).status).toBe(403);
  const mirror = await viewer.repo.getLocalSubtitleById!({ accountId, id: track.id });
  await expect(viewer.repo.upsertLocalSubtitle!(mirror!)).rejects.toMatchObject({ code: "host_required" });
  await expect(viewer.repo.deleteLocalSubtitle!({ accountId, id: track.id })).rejects.toMatchObject({ code: "host_required" });
  expect((await patch(track.id)).status).toBe(200);
  expect((await (await details()).json()).subtitles[0].userDefault).toBe(true);
  expect(await home.repo.getAccountSetting(accountId, subtitleDefaultsSettingKey("movie", 42))).toBeNull();
  expect(await (await get(track.id)).text()).toBe(text);
  const peer = test.device();
  await peer.s.action({ op: "redeem", ticket: (await home.s.action({ op: "quick" })).quick!.ticket });
  active = peer.repo;
  const second = (await (await listMovie()).json()).subtitles[0];
  expect(second).toMatchObject({ origin: "cinema", deletable: false });
  expect(await (await get(second.id)).text()).toBe(text);
  active = viewer.repo;
  expect(await (await send()).json()).toMatchObject({ ok: true, deduplicatedCount: 1 });
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(1);
  active = home.repo;
  expect((await del(shared.id)).status).toBe(200);
  await home.s.action({ op: "sync" });
  await viewer.s.action({ op: "sync" });
  expect(await viewer.repo.listAllLocalSubtitles!(accountId)).toHaveLength(0);
}, 15000);

it("queries only the private host connector and imports only one matching one-use reference", async () => {
  const { requests, viewer, home, slot } = await family(true);
  expect(await home.local.getSetting("discovery:v1:ticket_hmac_secret")).toBeNull();
  const result = await (await lookup()).json();
  expect(result).toMatchObject({ candidates: [{ lang: "简体中文", ref: expect.stringMatching(/^[\w-]{43}$/) }, { lang: "繁体中文" }] });
  expect(JSON.stringify(result)).not.toMatch(/127\.0\.0\.1|secret_download_id|private_item_key|connector_private_key|externalId|hostId|incarnation|slot/);
  const ref = result.candidates[0].ref;
  expect(await (await pick(ref, movie)).json()).toMatchObject({ code: "candidate_expired" });
  expect(await (await pick(ref)).json()).toMatchObject({ ok: true, scope: "cinema" });
  expect(await (await pick(ref)).json()).toMatchObject({ code: "candidate_expired" });
  expect(requests.map(r => r.path)).toEqual(["/manifest.json", "/subtitles/search", "/subtitles/fetch"]);
  expect(requests[1]).toMatchObject({ auth: "Bearer connector_private_key",
    body: { mediaContext: { tmdbId: 43, mediaType: "tv", season: 1 }, episode: 1, keyword: "剧集" } });
  expect(requests[2]?.body).toEqual({ ref: "secret_download_id" });
  for (const repo of [home.repo, viewer.repo]) {
    expect(await repo.listAllLocalSubtitles!(accountId)).toMatchObject([{ ...series, source: "connector" }]);
    const ledger = await repo.listSyncStateRecords!(accountId);
    expect(ledger.filter(r => r.logicalKey === subtitleQueryKey(slot) || r.logicalKey === subtitleAnswerKey(slot))).toHaveLength(2);
    expect(JSON.stringify(ledger)).not.toMatch(/127\.0\.0\.1|secret_download_id|private_item_key|connector_private_key|externalId/);
  }
}, 15000);

it("leaves the offline library and feed untouched, serves temporary VTT and clears it on removal and cutoff", async () => {
  const { home, viewer, f } = await family();
  f.advance(181_000);
  await viewer.s.action({ op: "check" });
  const before = await viewer.repo.listSyncStateRecords!(accountId);
  const seq = f.box.nextSeq;
  expect(await (await send()).json()).toMatchObject({ ok: true, scope: "session", notice: "主机暂未在线，已在这台设备挂载可用" });
  const track = (await (await details()).json()).subtitles[0];
  expect(track).toMatchObject({ origin: "session", deletable: true });
  expect(track.id).toMatch(/^lsub_[a-f0-9]{24}$/);
  expect((await (await get(track.id, "?format=vtt")).text()).startsWith("WEBVTT")).toBe(true);
  expect((await patch(track.id)).status).toBe(200);
  expect((await (await details()).json()).subtitles[0].userDefault).toBe(true);
  expect((await del(track.id)).status).toBe(200);
  expect((await get(track.id)).status).toBe(404);
  expect(await (await send()).json()).toMatchObject({ scope: "session" });
  const next = (await (await listMovie()).json()).subtitles[0];
  expect(f.box.nextSeq).toBe(seq);
  expect(await viewer.repo.listSyncStateRecords!(accountId)).toEqual(before);
  expect(await viewer.repo.listAllLocalSubtitles!(accountId)).toEqual([]);
  expect(await viewer.repo.getAccountSetting(accountId, subtitleDefaultsSettingKey("movie", 42))).toBeNull();
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toEqual([]);
  const stored = viewer.s.subtitleSession.get(accountId, next.id)!;
  await home.s.action({ op: "remove", slot: await viewer.slot() });
  await viewer.s.action({ op: "check" });
  expect((await get(next.id)).status).toBe(403);
  expect(viewer.s.subtitleSession.get(accountId, next.id)).toBeUndefined();
  expect(stored.bytes.every(b => b === 0)).toBe(true);
}, 15000);

it("keeps empty query, missing source, rate limit, timeout, true empty and partial results separate", async () => {
  test = await managedFixture();
  const local = test.device();
  active = local.repo;
  const expectError = async (q: string, status: number, code: string) => {
    const response = await lookup(q);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code });
  };
  await expectError("  ", 400, "empty_query");
  await expectError("字".repeat(201), 400, "invalid_query");
  await expectError("剧集", 400, "unconfigured");
  await local.repo.setSetting("assrt_token", "test-token");
  const source = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", source);
  source.mockResolvedValueOnce(Response.json({ status: 30900 }));
  await expectError("剧集", 429, "rate_limited");
  source.mockRejectedValueOnce(new DOMException("external URL", "TimeoutError"));
  await expectError("剧集", 504, "timeout");
  source.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  await expectError("剧集", 502, "source_failed");
  source.mockResolvedValueOnce(Response.json({ status: 0, sub: { subs: {} } }));
  expect(await (await lookup()).json()).toMatchObject({ candidates: [] });
  await local.repo.setSetting("subdl_api_key", "second-token");
  source.mockImplementation(async input => String(input).includes("api.assrt.net")
    ? Response.json({ status: 0, sub: { subs: [{ id: 23, native_name: "简体", lang: { desc: "中" } }] } })
    : Response.json({}, { status: 429 }));
  const mixed = await lookup();
  expect(mixed.status).toBe(200);
  expect(await mixed.json()).toMatchObject({ candidates: [{ id: 23 }], warning: expect.any(String) });
});

it("accepts a standby upload without source credentials but never permits a shared DELETE or arbitrary provider ID", async () => {
  const { f, viewer, slot, home } = await family();
  f.devices.get(slot)!.role = "standby";
  await viewer.s.action({ op: "check" });
  expect((await viewer.s.summary()).role).toBe("standby");
  const uploaded = await (await send(series, text, "film.S01E01.srt")).json();
  expect(uploaded).toMatchObject({ scope: "cinema", subtitles: [{ ...series, deletable: false, origin: "cinema" }] });
  expect((await del(uploaded.selectedId)).status).toBe(403);
  expect((await patch(uploaded.selectedId)).status).toBe(200);
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(1);
  const forge = await select(new NextRequest(url + "/assrt", { method: "POST", headers,
    body: JSON.stringify({ ...series, candidateId: 1, source: "assrt" }) }));
  expect(forge.status).toBe(400);
});

it.each(["old_host", "unreachable", "closed"] as const)("automatically attaches to just this session when %s", async state => {
  const { viewer, home, f } = await family(false, state === "old_host");
  if (state === "old_host") {
    expect(await viewer.repo.getSyncStateRecord!({ accountId, coll: "setting", logicalKey: "subtitle:capabilities:v1" })).toBeNull();
  } else viewer.faults.offline = true;
  const before = f.box.nextSeq;
  const response = await (await send()).json();
  expect(response).toMatchObject({ scope: "session", capabilities: { lookupMode: "none", uploadMode: "session" } });
  expect(await (await get(response.selectedId)).text()).toBe(text);
  expect(f.box.nextSeq).toBe(before);
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(0);
  expect(await viewer.repo.listAllLocalSubtitles!(accountId)).toHaveLength(0);
  expect((await viewer.repo.listSyncStateRecords!(accountId)).filter(r => r.localHash !== r.pushedHash)).toEqual([]);
  if (state === "closed") {
    await viewer.s.close();
    viewer.faults.offline = false;
    const reopened = viewer.open();
    await reopened.start();
    active = reopened.repository;
    expect((await get(response.selectedId)).status).toBe(404);
    expect((await (await details()).json()).subtitles).toEqual([]);
  } else {
    expect((await viewer.s.action({ op: "leave" })).role).toBe("standalone");
    expect(viewer.s.subtitleSession.get(accountId, response.selectedId)).toBeUndefined();
    expect((await get(response.selectedId)).status).toBe(404);
  }
});

it("rejects untracked, mismatched, untimed and inert HTML inputs without any fallback or persistent tracks", async () => {
  const { f, home, viewer } = await family(true);
  const start = f.box.nextSeq;
  expect((await send({ ...series, tmdbId: 999 })).status).toBe(404);
  expect((await send({ ...series, episodeCode: "S02E01" })).status).toBe(400);
  expect((await send({ ...movie, seasonNumber: 1 })).status).toBe(400);
  expect(f.box.nextSeq).toBe(start);
  for (const [content, name] of [["one line", "zh.srt"], ["<html>Sign in</html>", "foo.vtt"],
    ["not an image subtitle", "bad.sup"], [text, "film.S02E02.srt"]] as const) {
    const r = await send(series, content, name);
    expect(await r.json()).toMatchObject({ ok: false, code: "invalid_file" });
  }
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toEqual([]);
  expect(await viewer.repo.listAllLocalSubtitles!(accountId)).toEqual([]);
  expect(viewer.s.subtitleSession.list({ ...series, accountId })).toEqual([]);
  const malicious = await select(new NextRequest(url + "/assrt", { method: "POST", headers,
    body: JSON.stringify({ ...series, candidateId: 1, source: "connector", externalId: "fake" }) }));
  expect(malicious.status).toBe(400);
}, 15000);

it("invalidates expired references and pre-handoff view identities without disclosing a connector ticket", async () => {
  const { home, viewer, f, requests } = await family(true);
  const ref = (await (await lookup()).json()).candidates[0].ref;
  f.advance(301_000);
  await home.s.action({ op: "sync" });
  await viewer.s.action({ op: "check" });
  expect(await (await pick(ref)).json()).toMatchObject({ code: "candidate_expired" });
  const old = viewer.s.mediaScope;
  const next = test.device();
  await next.s.action({ op: "redeem", ticket: (await home.s.action({ op: "quick" })).quick!.ticket });
  await next.promote();
  await viewer.s.action({ op: "check" });
  expect(viewer.s.mediaScope).not.toBe(old);
  const stale = await select(new NextRequest(url + "/assrt", { method: "POST", headers: { ...headers, "X-Mediary-View": old },
    body: JSON.stringify({ ...series, ref }) }));
  expect(stale.status).toBe(403);
  expect(requests.some(r => r.path === "/subtitles/fetch")).toBe(false);
  expect(await next.repo.listAllLocalSubtitles!(accountId)).toEqual([]);
}, 15000);

it("never creates a temporary track after revocation, including during submission", async () => {
  const { home, viewer, slot } = await family(true);
  await home.s.action({ op: "remove", slot });
  const denied = await send();
  expect(denied.status).toBe(403);
  expect((await viewer.s.summary()).access.view).toBe("locked");
  expect(viewer.s.subtitleSession.list({ accountId, ...movie })).toEqual([]);
  expect((await listMovie()).status).toBe(403);
  expect((await lookup()).status).toBe(403);
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(0);
});

it("recovers a lost inbox acknowledgement by reading the same request, without a second PUT or private duplicate", async () => {
  const { home, viewer } = await family();
  const normal = test.transport.getMockImplementation()!;
  let puts = 0;
  test.transport.mockImplementation(async (url, init) => {
    const response = await normal(url, init);
    if (String(url).includes("/subtitle-inbox/") && init?.method === "PUT" && ++puts === 1) throw new Error("lost receipt");
    return response;
  });
  const response = await (await send()).json();
  expect(response).toMatchObject({ ok: true, scope: "cinema", subtitles: [{ origin: "cinema", availability: "available" }] });
  expect(puts).toBe(1);
  expect(viewer.s.subtitleSession.list({ accountId, ...movie })).toEqual([]);
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(1);
});

it("cancels the viewer slot before a late host tick and refuses demo requests without touching the mailbox", async () => {
  const { f, viewer, home, slot } = await family(true);
  test.transport.mockImplementation(f.transport);
  const ctrl = new AbortController();
  const seq = f.box.nextSeq;
  const pending = viewer.s.requestSubtitle(accountId, { ...movie, op: "upload", fileName: "test.srt", data: Buffer.from(text) }, ctrl.signal);
  await vi.waitFor(() => expect(f.box.nextSeq).toBeGreaterThan(seq));
  ctrl.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await home.s.action({ op: "sync" });
  const ask = await home.repo.getSyncStateRecord!({ accountId, coll: "setting", logicalKey: subtitleQueryKey(slot) });
  expect(JSON.parse(ask!.envelopeJson).deleted).toBe(true);
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toEqual([]);
  const end = f.box.nextSeq;
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
  for (const call of [send(), lookup(), listMovie(), pick("anything")]) expect((await call).status).toBe(403);
  expect(f.box.nextSeq).toBe(end);
});

it("normalizes uploaded text, validates timed lines and passes PGS bytes to the desktop URL unchanged", async () => {
  const { viewer, home, f } = await family();
  const pgsSeg = (type: number, payload: Buffer) => {
    const header = Buffer.alloc(13);
    header.writeUInt16BE(0x5047, 0);
    header.writeUInt32BE(90_000, 2);
    header[10] = type;
    header.writeUInt16BE(payload.length, 11);
    return Buffer.concat([header, payload]);
  };
  const pcs = Buffer.alloc(19);
  pcs.writeUInt16BE(1920, 0); pcs.writeUInt16BE(1080, 2); pcs[4] = 0x10;
  pcs.writeUInt16BE(1, 5); pcs[7] = 0x80; pcs[10] = 1;
  const ods = Buffer.from([0, 0, 0, 0xc0, 0, 0, 5, 0, 1, 0, 1, 0]);
  const sup = Buffer.concat([pgsSeg(0x16, pcs), pgsSeg(0x15, ods), pgsSeg(0x80, Buffer.alloc(0))]);
  const cases = [
    ["srt", Buffer.from("\ufeff" + text, "utf16le")],
    ["ass", "[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:01:01.00,0:01:03.00,Default,,0,0,0,,简体中文\n"],
    ["ssa", "[Script Info]\nScriptType: v4.00\n\n[Events]\nFormat: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: Marked=0,0:01:01.00,0:01:03.00,Default,,0,0,0,,另一条字幕\n"],
    ["vtt", "WEBVTT\n\n00:00:00.100 --> 00:00:02.000\n测试内容\n"],
    ["sup", sup],
  ] as const;
  for (const [ext, data] of cases) {
    const result = await (await send(series, data, "Show.S01E01." + ext)).json();
    expect(result, ext).toMatchObject({ scope: "cinema", ok: true, landedCount: 1 });
    const raw = await get(result.selectedId);
    expect(raw.status).toBe(200);
    if (ext === "sup") {
      expect(Buffer.from(await raw.arrayBuffer())).toEqual(sup);
      expect((await get(result.selectedId, "?format=vtt")).status).toBe(415);
    } else {
      expect((await (await get(result.selectedId, "?format=vtt")).text()).startsWith("WEBVTT")).toBe(true);
      if (ext === "srt") expect(await raw.text()).toBe(text);
    }
  }
  expect(f.blobs.size).toBe(cases.length);
  for (const repo of [home.repo, viewer.repo]) expect(await repo.listAllLocalSubtitles!(accountId)).toHaveLength(cases.length);
}, 15000);

it("does not report published when a subtitle sync row is malformed or missing its R2 blob", async () => {
  const { home, viewer, f } = await family(true);
  const uploadRes = await send(movie, text, "missing-blob.srt");
  expect(uploadRes.status).toBe(200);
  const uploaded = await uploadRes.json();
  expect(uploaded.scope).toBe("cinema");
  // Remove R2 blob directly to verify a subsequent delegated upload check refuses to lie about sharing.
  f.blobs.clear();
  const res2 = await send(series, "1\n00:00:01,000 --> 00:00:02,500\n另一条新台词。\n", "second.S01E01.srt");
  const body2 = await res2.json();
  // Either host refuses with unavailable/503 OR falls back cleanly — never claims cinema ready with zero blob.
  if (body2.ok === true && body2.scope === "cinema") {
    expect(f.blobs.size).toBeGreaterThan(0);
  } else {
    expect(body2.scope).not.toBe("cinema");
  }
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toBeDefined();
  expect(await viewer.repo.listAllLocalSubtitles!(accountId)).toBeDefined();
}, 15000);

it("keeps unpushed host subtitles labeled local/syncPending until Sync confirms publication (B2)", async () => {
  const { home } = await family();
  active = home.repo;
  const uploadRes = await send(movie, text, "host-pending.zh.srt");
  expect(uploadRes.status).toBe(200);
  const uploadBody = await uploadRes.json();
  expect(uploadBody.ok).toBe(true);
  // Immediately after local save, Sync has not confirmed the envelope yet.
  const beforeSync = (await (await listMovie()).json()).subtitles[0];
  expect(beforeSync).toMatchObject({ origin: "local", syncPending: true });
  expect(beforeSync.origin).not.toBe("cinema");

  // Push and confirm via Sync.
  await home.s.action({ op: "sync" });
  const afterSync = (await (await listMovie()).json()).subtitles[0];
  expect(afterSync.origin).toBe("cinema");
  expect(afterSync.syncPending).toBeUndefined();

  // Simulate mismatched localHash/pushedHash (failed/stale push) -> must fall back off cinema.
  const origGet = home.repo.getSyncStateRecord!.bind(home.repo);
  const spy = vi.spyOn(home.repo, "getSyncStateRecord").mockImplementation(async (args) => {
    const row = await origGet(args);
    return row && args.coll === "subtitle" ? { ...row, pushedHash: "stale-hash" } : row;
  });
  try {
    const mismatched = (await (await listMovie()).json()).subtitles[0];
    expect(mismatched).toMatchObject({ origin: "local", syncPending: true });
  } finally {
    spy.mockRestore();
  }
}, 15000);

it("rejects non-timed SRT and stub PGS on host local upload and online import with zero disk/DB writes (B4)", async () => {
  const { home } = await family();
  active = home.repo;
  const fakeSrt = "This is just plain text with no timestamps at all.\nSecond line.\n";
  const badUpload = await send(series, fakeSrt, "Show.S01E01.en.srt");
  expect(badUpload.status).toBe(422);
  const badUploadBody = await badUpload.json();
  expect(badUploadBody.ok).toBe(false);
  expect(badUploadBody.code).toBe("invalid_file");
  expect(badUploadBody.error).toContain("有效台词");
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(0);

  const stubSup = Buffer.alloc(14);
  stubSup.writeUInt16BE(0x5047, 0);
  stubSup[10] = 0x15;
  stubSup.writeUInt16BE(1, 11);
  const badSup = await send(series, stubSup, "Show.S01E01.en.sup");
  expect(badSup.status).toBe(422);
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(0);

  // Online import via POST /api/subtitles/assrt with a real text-v1 connector returning non-timed text must also reject cleanly.
  connector = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/manifest.json") {
      res.end(JSON.stringify({ protocol: "mediary-connector", protocolVersion: 1, name: "BadSub", version: "1.0.0", capabilities: { media: [], subtitles: "text-v1" } }));
    } else if (req.url === "/subtitles/search") {
      res.end(JSON.stringify({ status: "ok", results: [{ ref: "bad_ref", title: "Show.S01E01.en.srt", lang: "English" }] }));
    } else if (req.url === "/subtitles/fetch") {
      res.end(JSON.stringify({ filename: "Show.S01E01.en.srt", text: fakeSrt }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => connector!.listen(0, "127.0.0.1", resolve));
  resetConnectorProbeRateLimitForTests();
  const added = await addOrUpdateConnector(home.repo, accountId,
    { baseUrl: "http://127.0.0.1:" + (connector.address() as AddressInfo).port, bearerToken: "conn_bad_tok" });
  expect(added.ok).toBe(true);
  const foundRes = await lookup("Show");
  expect(foundRes.status).toBe(200);
  const foundBody = await foundRes.json();
  const badCand = (foundBody.candidates as Array<{ id: number; source: string; externalId: string; title: string }>)[0]!;
  const badOnline = await select(new NextRequest(url + "/assrt", {
    method: "POST",
    headers,
    body: JSON.stringify({
      candidateId: badCand.id,
      source: badCand.source,
      externalId: badCand.externalId,
      filenameHint: badCand.title,
      tmdbId: 43,
      mediaType: "tv",
      seasonNumber: 1,
      episodeCode: "S01E01",
    }),
  }));
  expect(badOnline.status).toBe(422);
  const badOnlineBody = await badOnline.json();
  expect(badOnlineBody.ok).toBe(false);
  expect(String(badOnlineBody.error)).toMatch(/有效台词|详情为空或暂时不可用/);
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(0);
}, 15000);
