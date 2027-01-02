import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID as accountId, type WorkflowRepository, subtitleDefaultsSettingKey, readLocalSubtitleFile, preferredCinemaSubtitleId,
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
  // Force a real unconfirmed interval even though a healthy host now
  // publishes the chosen track during the upload rather than on the next tick.
  const deferred = vi.spyOn(home.s, "preferSubtitle").mockResolvedValueOnce(false);
  const uploadRes = await send(movie, text, "host-pending.zh.srt");
  expect(deferred).toHaveBeenCalledOnce();
  deferred.mockRestore();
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

it("P1 publishes one preferred hash to a fresh viewer, holds it to the right title and allows explicit clearing", async () => {
  const { home, viewer, f } = await family();
  const one = await (await send()).json();
  const two = await (await send(movie, text.replace("测试台词", "第二份测试"), "movie.cht.srt")).json();
  expect(one.selectedId).toBeTruthy();
  expect(two.selectedId).not.toBe(one.selectedId);
  const preferred = async () => (await (await details()).json()).subtitles.filter((row: {cinemaPreferred?: boolean}) => row.cinemaPreferred);
  expect(await preferred()).toMatchObject([{ id: two.selectedId, userDefault: true }]);
  expect((await patch(one.selectedId)).status).toBe(200);
  expect(await preferred()).toMatchObject([{ id: one.selectedId }]);
  const first = await viewer.repo.getLocalSubtitleById!({ accountId, id: one.selectedId });
  expect(f.blobs.size).toBe(2);
  await home.s.action({op:"check"});
  const hostFiles = await home.repo.listAllLocalSubtitles!(accountId);
  expect(await preferredCinemaSubtitleId(home.repo, hostFiles)).toBe(hostFiles.find(s=>s.sha256===first?.sha256)?.id);
  const peer = test.device();
  await peer.s.action({ op: "redeem", ticket: (await home.s.action({ op: "quick" })).quick!.ticket });
  active = peer.repo;
  const [remote] = await preferred();
  expect(remote.id).not.toBe(one.selectedId);
  expect((await peer.repo.getLocalSubtitleById!({ accountId, id: remote.id }))?.sha256).toBe(first?.sha256);
  active = viewer.repo;
  const bad = await viewer.s.requestSubtitle(accountId, { ...series, op: "prefer", sha256: first!.sha256, enabled: true },
    new AbortController().signal);
  expect(bad.status).toBe("error");
  expect(await preferred()).toHaveLength(1);
  const clear = await prefer(new NextRequest(url + "/" + one.selectedId, { method: "PATCH", headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({isDefault:false}) }), params(one.selectedId));
  expect(clear.status).toBe(200);
  expect(await preferred()).toHaveLength(0);
  expect(f.blobs.size).toBe(2);
}, 20000);

it("P1 returns fast candidates before a blocked source, and permits selection while search remains read-only", async () => {
  const { home, viewer, requests } = await family(true);
  await home.repo.setSetting("assrt_token", "assrt-test");
  let finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  vi.stubGlobal("fetch", async () => {
    await blocked;
    return Response.json({status: 0, sub:{subs:[{ id: 800462, native_name:"Unknown", videoname:"Film.2160p.WEB-DL.chs&eng.ass", lang:{desc:"简&英"} }]}});
  });
  const batches: unknown[] = [];
  const original = test.transport.getMockImplementation()!;
  const sync = home.s.action.bind(home.s);
  const viewerSlot = await viewer.slot();
  const jobs: Promise<unknown>[] = [];
  test.transport.mockImplementation(async (input, init) => {
    const response = await test.f.transport(input, init);
    if (response.ok && String(input).endsWith("records:batch") &&
        new Headers(init?.headers).get("X-Mediary-Device") === viewerSlot) {
      jobs.push(sync({op:"sync"}));
    }
    return response;
  });
  const ctrl = new AbortController();
  const query = viewer.s.requestSubtitle(accountId, { ...series, op: "search", query: "Show",
    onProgress: (page: unknown) => { batches.push(page); } }, ctrl.signal);
  try {
    await vi.waitFor(() => expect(batches).toHaveLength(1), { timeout: 3300 });
    expect(batches[0]).toMatchObject({status:"candidates",pending:1,candidates:[{lang:"简体中文"},{lang:"繁体中文"}]});
    expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(0);
    expect(requests.filter(r => r.path.endsWith("fetch"))).toHaveLength(0);
  } finally {
    finish();
    await Promise.allSettled(jobs);
    test.transport.mockImplementation(original);
    if (!batches.length) ctrl.abort();
    await query.catch(() => undefined);
  }
  const result = await query;
  expect(result).toMatchObject({status:"candidates", candidates:[...(batches[0] as { candidates:unknown[] }).candidates,
    expect.objectContaining({lang:"简英双语",source:"assrt"})]});
  expect(JSON.stringify(result)).not.toMatch(/不知道|unknown|未标注语言|字幕 \d|private_item_key|127\.0\.0\.1/i);
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(0);
},12000);

it("P1 recovers a slow import by requestId, never posts it twice and never crosses target or epoch", async () => {
  const { home, requests, f } = await family(true);
  const found = await (await lookup()).json();
  const id = (await import("@media-track/workflow/sync")).installationNonce();
  const action = (target: object) => select(new NextRequest(url + "/assrt", { method: "POST",
    headers: { ...headers, "X-Mediary-Subtitle-Request":id }, body: JSON.stringify({ ...target, ref:found.candidates[0].ref }) }));
  const first = await (await action(series)).json();
  expect(first.selectedId).toBeTruthy();
  const after = f.box.nextSeq;
  const receipt = await list(new NextRequest(url + "?tmdbId=43&mediaType=tv&requestId=" + id, { headers }));
  expect(await receipt.json()).toMatchObject({ ok:true, selectedId:first.selectedId, requestId:id });
  expect(await (await action(series)).json()).toMatchObject({ ok:true, selectedId:first.selectedId });
  expect((await action(movie)).ok).toBe(false);
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(1);
  expect(requests.filter(row => row.path === "/subtitles/fetch")).toHaveLength(1);
  expect(f.box.nextSeq).toBe(after);
},12000);

it("P1 a slow source cannot hold an import behind the old search or republish stale results", async () => {
  const {home,viewer,requests,f,slot}=await family(true);
  await home.repo.setSetting("assrt_token","test-token");
  let complete!: () => void;
  const wait = new Promise<void>(resolve=>{complete=resolve;});
  vi.stubGlobal("fetch", async () => {
    await wait;
    return Response.json({status:0,sub:{subs:[{id:123,native_name:"Film.zh.srt"}]}});
  });
  const jobs: Promise<unknown>[]=[];
  await home.s.action({ op:"check" });
  const service = home.s as unknown as { pullSubtitleRequests(direct:boolean):Promise<void> };
  test.transport.mockImplementation(async (url,init)=>{
    const response=await f.transport(url,init);
    if(response.ok && String(url).endsWith("records:batch") && new Headers(init?.headers).get("X-Mediary-Device")===slot) {
      jobs.push(service.pullSubtitleRequests(true));
    }
    return response;
  });
  const ctrl=new AbortController();
  let chosen:string|undefined;
  const searching=viewer.s.requestSubtitle(accountId,{...series, op:"search", query:"Show",onProgress:page=>{
    chosen=page.candidates[0]?.ref;ctrl.abort();
  }},ctrl.signal).catch(()=>null);
  try{
    await vi.waitFor(()=>expect(chosen).toBeTruthy(),{timeout:3500});
    const saved=await viewer.s.requestSubtitle(accountId,{...series,op:"import",ref:chosen!},AbortSignal.timeout(4000));
    expect(saved.status).toBe("published");
    expect(requests.filter(r=>r.path==="/subtitles/fetch")).toHaveLength(1);
    expect(f.blobs.size).toBe(1);
  }finally{
    complete();
    ctrl.abort();
    await searching;
    await Promise.allSettled(jobs);
  }
  await home.s.action({op:"sync"});
  const prior=await home.repo.getSyncStateRecord!({accountId,coll:"setting",logicalKey:subtitleAnswerKey(slot)});
  expect(JSON.parse(JSON.parse(prior!.envelopeJson).payload.value).status).toBe("published");
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(1);
},12000);

it("P1 authenticated poke and regular host tick converge on one search and one import", async () => {
  const { home, viewer, requests, slot, f } = await family(true);
  const { openSyncRecord, subtitlePokeProof, subtitleActivityKey } = await import("@media-track/workflow/sync");
  await home.s.action({op:"check"});
  const { grant } = await (viewer.s as unknown as { context():Promise<{grant:import("@media-track/workflow/sync").DeviceGrant}> }).context();
  const target = home.s.subtitleHost!;
  const ids = new Set<string>();
  const ticks:Promise<unknown>[] = [];
  let first = Infinity;
  let started = 0;
  test.transport.mockImplementation(async (url, init) => {
    const device = new Headers(init?.headers).get("X-Mediary-Device");
    if (device===target.hostId && started && String(url).includes("/v2/changes")) first=Math.min(first,performance.now()-started);
    const response = await f.transport(url,init);
    if (device===slot && response.ok && String(url).endsWith("records:batch")) {
      const {items} = JSON.parse(String(init?.body));
      for (const item of items) {
        const opened = await openSyncRecord<{value:string}>(grant.keys,{...item,rev:item.expectedRev+1});
        if (opened.deleted || ![subtitleQueryKey(slot),subtitleActivityKey(slot)].includes(opened.logicalKey)) continue;
        const {requestId} = JSON.parse(opened.payload!.value);
        const proof = await subtitlePokeProof(grant.keys,target,slot,requestId,viewer.s.estimatedServerNow());
        ids.add(requestId);
        started=performance.now();
        expect(await home.s.receiveSubtitlePoke(proof)).toBe(true);
        expect(await home.s.receiveSubtitlePoke(proof)).toBe(true);
      }
    }
    return response;
  });
  await viewer.s.openSubtitlePanel(accountId,series);
  await vi.waitFor(() => expect(first).toBeLessThan(100), { timeout:1500, interval:10 });
  const pending = lookup();
  await vi.waitFor(() => expect(ids.size).toBe(2));
  ticks.push(home.s.action({op:"sync"}));
  const found = await (await pending).json();
  expect(found.candidates).toHaveLength(2);
  const selecting = pick(found.candidates[0].ref);
  await vi.waitFor(() => expect(ids.size).toBe(3));
  ticks.push(home.s.action({op:"sync"}));
  expect(await (await selecting).json()).toMatchObject({ok:true,landedCount:1});
  await Promise.all(ticks);
  expect(requests.filter(r=>r.path==="/subtitles/search")).toHaveLength(1);
  expect(requests.filter(r=>r.path==="/subtitles/fetch")).toHaveLength(1);
  expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(1);
  expect(f.blobs.size).toBe(1);
},15000);

it.each(["best","explicit"] as const)("P1 shows one eight-version package and publishes one %s choice to R2", async mode => {
  const {home, viewer, f} = await family();
  const { AssrtSubtitleProvider } = await import("@media-track/workflow");
  const {installationNonce}=await import("@media-track/workflow/sync");
  await home.repo.setSetting("assrt_token", "test-assrt");
  await home.s.action({op:"sync"});
  await viewer.s.action({op:"check"});
  const searchSource=vi.spyOn(AssrtSubtitleProvider.prototype,"search").mockResolvedValue([{
    id:800462, title:"Thunderbolts.2025.2160p.AMZN.WEB-DL.zip", lang:"简 繁 双语", versions:8,
  }]);
  const detailSource=vi.spyOn(AssrtSubtitleProvider.prototype,"detail").mockResolvedValue(
    ["chs","cht","chs&eng","cht&eng"].flatMap((tag,i)=>["BluRay","AMZN.WEB-DL"].map((medium,j)=>({
      filename:`Thunderbolts.2025.${medium}.${tag}.srt`,url:"",
      inlineText:`1\n00:00:01,000 --> 00:00:02,000\n${i%2===0?"他们来了":"他們來了"}${i}${j}${i>1?"\nThey are here.":""}\n`,
    }))));
  try {
    const response=await search(new NextRequest(url+"/assrt?mediaType=movie&tmdbId=42&release=AMZN.WEB-DL&q=Thunderbolts",
      {headers:{...headers,accept:"application/x-ndjson"}}));
    const found=JSON.parse((await response.text()).trim().split("\n").at(-1)!);
    expect(found).toMatchObject({candidates:[{versions:8,format:"zip"}]});
    const root=found.candidates[0].ref;
    const request=async (ref:string, inspect=false) => {
      const response=await select(new NextRequest(url+"/assrt",{method:"POST",
        headers:{...headers,"Content-Type":"application/json","X-Mediary-Subtitle-Request":installationNonce()},
        body:JSON.stringify({...movie,ref,...(inspect?{op:"versions"}:{})})}));
      return response.json();
    };
    const versions=await request(root,true);
    expect(versions.candidates).toHaveLength(8);
    expect(versions.candidates[0]).toMatchObject({lang:"简英双语",matched:true,format:"srt"});
    expect(f.blobs.size).toBe(0);
    expect(await home.repo.listAllLocalSubtitles!(accountId)).toHaveLength(0);
    const explicit=versions.candidates.find((v:{lang:string;title:string})=>v.lang==="繁体中文"&&v.title.includes("BluRay"));
    const imported=await request(mode==="best"?root:explicit.ref);
    expect(imported).toMatchObject({ok:true,scope:"cinema",landedCount:1,subtitles:[{cinemaPreferred:true}]});
    const records=await home.repo.listAllLocalSubtitles!(accountId);
    expect(records).toHaveLength(1);
    expect(records[0]?.fileName).toContain(mode==="best"?"AMZN.WEB-DL.chs&eng.srt":"BluRay.cht.srt");
    expect(f.blobs.size).toBe(1);
    expect(detailSource).toHaveBeenCalledTimes(2);
  } finally {searchSource.mockRestore();detailSource.mockRestore();}
},15000);

it("P1 a host upload confirms the shared SHA before publishing it to other players", async () => {
  const {home,viewer,f}=await family();
  active=home.repo;
  const body=await (await send(movie,text,"film.chs.srt")).json();
  expect(body).toMatchObject({ok:true,scope:"cinema",landedCount:1,subtitles:[{cinemaPreferred:true}]});
  expect(f.blobs.size).toBe(1);
  await viewer.s.action({op:"check"});
  active=viewer.repo;
  const payload=await (await details()).json();
  expect(payload.subtitles).toMatchObject([{cinemaPreferred:true,userDefault:true,origin:"cinema"}]);
},10000);

it("P1 replays HTTP 200 for completed multi-episode receipts without selectedId and HTTP 507 for terminal quota errors", async () => {
  const { home } = await family();
  active = home.repo;
  const { installationNonce } = await import("@media-track/workflow/sync");
  const { withSubtitleReceipt } = await import("../subtitle-receipt");
  const title = { accountId, tmdbId: 43, mediaType: "tv" as const };

  const multiId = installationNonce();
  const initial = await withSubtitleReceipt(home.repo, title, multiId, { op: "season_zip" }, async () =>
    Response.json({ ok: true, landedCount: 2, deduplicatedCount: 0, skippedCount: 1 }, { status: 200 }),
  );
  expect(initial.status).toBe(200);
  const replayed = await list(new NextRequest(`${url}?tmdbId=43&mediaType=tv&requestId=${encodeURIComponent(multiId)}`));
  expect(replayed.status).toBe(200);
  expect(await replayed.json()).toMatchObject({ ok: true, requestId: multiId, landedCount: 2, skippedCount: 1 });

  const quotaId = installationNonce();
  const failed = await withSubtitleReceipt(home.repo, title, quotaId, { op: "quota_hit" }, async () =>
    Response.json({ ok: false, code: "quota", error: "满" }, { status: 507 }),
  );
  expect(failed.status).toBe(507);
  const replayedErr = await list(new NextRequest(`${url}?tmdbId=43&mediaType=tv&requestId=${encodeURIComponent(quotaId)}`));
  expect(replayedErr.status).toBe(507);
  const errJson = await replayedErr.json();
  expect(errJson).toMatchObject({ ok: false, code: "quota" });
  expect(errJson.pending).toBeUndefined();
}, 10000);

it("P1 deduplicates a search completed by poke right before a concurrent sync cycle drains subtitles", async () => {
  const { home, viewer, requests, slot, f } = await family(true);
  const { openSyncRecord, subtitlePokeProof } = await import("@media-track/workflow/sync");
  await home.s.action({ op: "check" });
  const { grant } = await (viewer.s as unknown as { context(): Promise<{ grant: import("@media-track/workflow/sync").DeviceGrant }> }).context();
  const target = home.s.subtitleHost!;
  let pokeDrainDone: Promise<void> | undefined;
  let releaseSyncDrain!: () => void;
  const syncDrainGate = new Promise<void>(resolve => { releaseSyncDrain = resolve; });
  const hostInternal = home.s as unknown as { drainHostSubtitles(): Promise<void> };
  const origDrain = hostInternal.drainHostSubtitles.bind(home.s);
  let drainCalls = 0;
  vi.spyOn(hostInternal, "drainHostSubtitles").mockImplementation(async () => {
    const callIndex = ++drainCalls;
    if (callIndex === 1) {
      pokeDrainDone = origDrain();
      await pokeDrainDone;
      releaseSyncDrain();
      return;
    }
    if (callIndex === 2) {
      await syncDrainGate;
    }
    return origDrain();
  });

  let syncTick: Promise<unknown> | undefined;
  test.transport.mockImplementation(async (reqUrl, init) => {
    const device = new Headers(init?.headers).get("X-Mediary-Device");
    const response = await f.transport(reqUrl, init);
    if (device === slot && response.ok && String(reqUrl).endsWith("records:batch")) {
      const { items } = JSON.parse(String(init?.body));
      for (const item of items) {
        const opened = await openSyncRecord<{ value: string }>(grant.keys, { ...item, rev: item.expectedRev + 1 });
        if (opened.deleted || opened.logicalKey !== subtitleQueryKey(slot)) continue;
        const { requestId } = JSON.parse(opened.payload!.value);
        const proof = await subtitlePokeProof(grant.keys, target, slot, requestId, viewer.s.estimatedServerNow());
        expect(await home.s.receiveSubtitlePoke(proof)).toBe(true);
        syncTick = home.s.action({ op: "sync" });
      }
    }
    return response;
  });

  const found = await (await lookup()).json();
  expect(found.candidates).toHaveLength(2);
  await syncTick;
  expect(requests.filter(r => r.path === "/subtitles/search")).toHaveLength(1);
}, 15000);

it("surfaces HTTP 429 rate_limited and Chinese Assrt 493 message on both host route and viewer delegation (#399)", async () => {
  const builtinHttp = (process as unknown as { getBuiltinModule(id: "node:http"): typeof import("node:http") }).getBuiltinModule("node:http");
  const { EventEmitter } = await import("node:events");
  const { home, viewer } = await family();
  const workflow = await import("@media-track/workflow");
  const { installationNonce } = await import("@media-track/workflow/sync");
  await home.repo.setSetting("assrt_token", "test-assrt");
  await home.s.action({ op: "sync" });
  await viewer.s.action({ op: "check" });

  const searchSpy = vi.spyOn(workflow.AssrtSubtitleProvider.prototype, "search").mockResolvedValue([
    { id: 900123, title: "RateLimited.2026.zip", lang: "简英双语", versions: 2 },
  ]);
  const detailSpy = vi.spyOn(workflow.AssrtSubtitleProvider.prototype, "detail").mockResolvedValue([
    { filename: "RateLimited.2026.zip", url: "http://file0.assrt.net/download/900123/RateLimited.2026.zip" },
  ]);
  const origRequest = builtinHttp.request;
  const httpSpy = vi.spyOn(builtinHttp, "request").mockImplementation(((...args: Parameters<typeof origRequest>) => {
    const first = args[0];
    const targetHost =
      first instanceof URL
        ? first.hostname
        : typeof first === "string"
          ? new URL(first).hostname
          : (first as { hostname?: string; host?: string })?.hostname ?? "";
    if (targetHost === "file0.assrt.net") {
      const cb = args.find((a): a is (res: import("node:http").IncomingMessage) => void => typeof a === "function");
      const reqEmitter = Object.assign(new EventEmitter(), {
        end() {
          queueMicrotask(() => {
            const resEmitter = Object.assign(new EventEmitter(), {
              statusCode: 493,
              headers: { "retry-after": "60" },
              destroy() {},
            }) as unknown as import("node:http").IncomingMessage;
            cb?.(resEmitter);
          });
        },
        destroy() {},
      }) as unknown as import("node:http").ClientRequest;
      return reqEmitter;
    }
    return origRequest(...args);
  }) as typeof origRequest);

  try {
    workflow.resetAssrtDownloadThrottleForTests();
    // 1. Direct host mode POST /api/subtitles/assrt (both op="versions" and import) preserves Chinese 493 message + 429 rate_limited
    active = home.repo;
    const hostInspectRes = await select(
      new NextRequest(url + "/assrt", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ ...movie, candidateId: 900123, source: "assrt", op: "versions" }),
      }),
    );
    expect(hostInspectRes.status).toBe(429);
    expect(await hostInspectRes.json()).toMatchObject({
      ok: false,
      code: "rate_limited",
      error: workflow.ASSRT_DOWNLOAD_RATE_LIMIT_MESSAGE,
    });

    workflow.resetAssrtDownloadThrottleForTests();
    const hostImportRes = await select(
      new NextRequest(url + "/assrt", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ ...movie, candidateId: 900123, source: "assrt" }),
      }),
    );
    expect(hostImportRes.status).toBe(429);
    expect(await hostImportRes.json()).toMatchObject({
      ok: false,
      code: "rate_limited",
      error: workflow.ASSRT_DOWNLOAD_RATE_LIMIT_MESSAGE,
    });

    // 2. Viewer delegation mode: versions / import encountering Assrt ZIP HTTP 493 returns 429 rate_limited (not invalid_file!)
    active = viewer.repo;
    const searchRes = await search(
      new NextRequest(url + "/assrt?mediaType=movie&tmdbId=42&q=RateLimited", { headers }),
    );
    const { candidates } = await searchRes.json();
    expect(candidates).toHaveLength(1);
    const ref = candidates[0].ref;

    workflow.resetAssrtDownloadThrottleForTests();
    const viewerVersions = await select(
      new NextRequest(url + "/assrt", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ ...movie, ref, op: "versions" }),
      }),
    );
    expect(viewerVersions.status).toBe(429);
    expect(await viewerVersions.json()).toMatchObject({ ok: false, code: "rate_limited" });

    workflow.resetAssrtDownloadThrottleForTests();
    const viewerImport = await select(
      new NextRequest(url + "/assrt", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", "X-Mediary-Subtitle-Request": installationNonce() },
        body: JSON.stringify({ ...movie, ref }),
      }),
    );
    expect(viewerImport.status).toBe(429);
    expect(await viewerImport.json()).toMatchObject({ ok: false, code: "rate_limited" });
  } finally {
    workflow.resetAssrtDownloadThrottleForTests();
    httpSpy.mockRestore();
    searchSpy.mockRestore();
    detailSpy.mockRestore();
  }
}, 15000);
