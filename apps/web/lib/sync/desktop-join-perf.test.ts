import { unlink } from "node:fs/promises";
import { NextRequest } from "next/server";
import { readLocalSubtitleFile, resolveLocalSubtitleFilePath, setVirtualEmbyEnabled, ensureVirtualEmbyToken,
  encodeEmbyMediaSourceId, type WorkflowRepository } from "@media-track/workflow";
import { GET as subtitle } from "../../app/api/subtitles/[id]/route";
import { GET as emby } from "../../app/emby/[[...path]]/route";
import { GET as status } from "../../app/api/sync/status/route";
import { subtitleRoot } from "./v2-access";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { advanceHlcLocal, deriveBlobId, deriveEntityKey, sealSyncBlob, sealSyncRecord, sha256Hex, type SyncCollection } from "@media-track/workflow/sync";
import { RepositorySyncAdapter } from "./repository-adapter";
import { managedFixture, type ManagedFixture } from "./test-worker";
import { workspacePayload } from "./workspace";

vi.mock("server-only", () => ({}));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("../settings-attention-server", () => ({ resolveCurrentIsOwner: async () => true }));
vi.mock("../demo-mode", () => ({ isDemoMode: () => false }));
let repository: WorkflowRepository;
vi.mock("../workflow-runtime", async original => ({
  ...await original<typeof import("../workflow-runtime")>(),
  isRemoteRequest: () => false, getVirtualEmbyTmdbImageBaseUrl: () => "",
  ensureVirtualEmbyTmdbEnrichment: async () => {}, getWorkflowRepository: () => repository, getCurrentAccountId: async () => "acct_default" }));

async function seed(f: ManagedFixture["f"], count: number) {
  const { session: { keys, slot } } = await f.cinema();
  const now = new Date(f.clock.now).toISOString();
  const rows: { coll: SyncCollection; logicalKey: string; payload: unknown }[] = [];
  const add = (coll: SyncCollection, logicalKey: string, payload: unknown) => rows.push({ coll, logicalKey, payload });
  const providers = ["115", "quark", "uc", "guangya", "123", "tianyi"];
  for (const provider of providers) add("drive", provider + ":user", { provider, providerUid: "user", label: provider,
    rootCid: "0", tvCid: "1", moviesCid: "2", animeCid: "3", credentialEpoch: 0, createdAt: now });
  const seasons = Array.from({ length: 294 }, (_, i) => {
    const titleKey = "tv:" + (i % 188 + 1), seasonNumber = Math.floor(i / 188) + 1, driveKey = providers[i % 6] + ":user";
    const key = titleKey + ":s" + seasonNumber + ":" + driveKey;
    add("season", key, { titleKey, driveKey, seasonNumber, status: "active", storageDirectoryId: "season-folder", totalEpisodes: 60 });
    add("episode", key, { episodes: { S01E01: { status: "obtained", verifiedFileIds: ["123456789012345678"] } } });
    return key;
  });
  for (let i = 0; i < 3281 + count - 4600; i++) add("copy", seasons[i % seasons.length] + ":E" + Math.floor(i / seasons.length),
    { fileIds: ["123456789012345678"], sizeBytes: "9876543210", quality: "1080p", runId: "run", recordedAt: now,
      fileStatus: "present", verifiedAt: null, subtitleFiles: [], bindingSource: null });
  for (let i = 1; i <= 26; i++) {
    const bytes = new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\n字幕 " + i + "\n");
    const sha256 = await sha256Hex(bytes), id = await deriveBlobId(keys.kId, sha256);
    f.blobs.set(id, new Uint8Array(await sealSyncBlob(keys, id, bytes)).buffer);
    add("subtitle", "tv:" + i + ":s1:S01E01:" + sha256, { sha256, tmdb_id: i, media_type: "tv", season_number: 1,
      episode_code: "S01E01", file_name: "test.srt", ext: "srt", codec: "srt", language: "zh", title: "中文", is_forced: false,
      is_hearing_impaired: false, size_bytes: bytes.length, source: "upload", source_ref: null, created_at: now });
  }
  for (let i = 1; i <= 50; i++) add("progress", "tv:" + i + ":s1:e1", { tmdbId: i, mediaType: "tv", seasonNumber: 1,
    episodeNumber: 1, positionTicks: "100", durationTicks: "200", played: false, playCount: 0, lastPlayedAt: now, resetAt: null });
  for (let i = 0; i < 8; i++) add("setting", "snapshot-" + i, { value: "true" });
  for (const path of ["SOUL.md", "MEMORY.md"]) add("workspace", path, workspacePayload(path, "# Example"));
  // The QA origin breakdown covers 4,149 records. Synthetic tombstones fill the
  // remaining slots, keeping title seq 4410..4597 and three final records.
  const pad = () => add("copy", "removed:" + rows.length, null);
  while (rows.length < count - 191) pad();
  for (let i = 1; i <= 188; i++) add("title", "tv:" + i, { type: "tv", tmdbId: i, title: "Series " + i, genres: [18] });
  pad(); pad(); pad();
  for (let n = 0; n < rows.length; n += 128) {
    const writes = await Promise.all(rows.slice(n, n + 128).map(async ({ coll, logicalKey, payload }, i) => {
      const ek = await deriveEntityKey(keys.kId, coll, logicalKey);
      const hlc = advanceHlcLocal(null, f.clock.now + n + i, slot), deleted = payload === null;
      const ct = await sealSyncRecord(keys, { coll, ek, targetRev: 1, logicalKey, deviceId: slot, hlc, payload, deleted });
      return { coll, ek, ct, hlc, device: slot, deleted, expectedRev: 0 };
    }));
    for (const w of writes) if (!f.box.cas(w).ok) throw new Error("Duplicate fixture record");
  }
  expect(f.box.records.size).toBe(count);
}

it.each([4600, 15000, 50_000])("joins an encrypted SQLite cinema with parents last (%i)", async count => {
  const { f, device, transport, close } = await managedFixture();
  try {
    await seed(f, count);
    // Also measure an eager control under the same machine load. It uses
    // today's SQL and crypto paths, isolating the two serial RTTs per blob.
    const control = device();
    await control.login();
    let eagerDownloads = 0, networkMs = 0;
    transport.mockImplementation(async (url, init) => {
      if (String(url).includes("/v2/blobs/") && init?.method === "GET") {
        eagerDownloads++;
        const requestStart = performance.now();
        await delay(2 * 250);
        networkMs += performance.now() - requestStart;
      }
      return f.transport(url, init);
    });
    const eager = vi.spyOn(RepositorySyncAdapter.prototype, "deferBlob").mockResolvedValue(false);
    const controlStart = performance.now();
    try { expect((await control.s.action({ op: "join-viewer" })).phase).toBe("mounted"); }
    finally { eager.mockRestore(); }
    const eagerMs = performance.now() - controlStart;
    expect(eagerDownloads).toBe(26);
    expect(networkMs).toBeGreaterThanOrEqual(26 * 2 * 249);

    const viewer = device();
    const { scope } = await viewer.login();
    repository = viewer.repo;
    let downloads = 0, inflight = 0, peak = 0, joining = true;
    const samples = new Map<number, boolean>();
    let firstPageMs: number | undefined, lastPageMs: number | undefined;
    async function sample() {
      const response = await status(new NextRequest("http://localhost/api/sync/status", { headers: { "X-Mediary-Join-View": scope } }));
      expect(response.status).toBe(200);
      const { status: { syncProgress } } = await response.json();
      if (syncProgress) {
        samples.set(syncProgress.pulled, syncProgress.hasMore);
        firstPageMs ??= Math.round(performance.now() - start);
        if (!syncProgress.hasMore) lastPageMs ??= Math.round(performance.now() - start);
      }
    }
    const save = viewer.local.compareAndSetAccountSettingsBatch!.bind(viewer.local);
    vi.spyOn(viewer.local, "compareAndSetAccountSettingsBatch").mockImplementation(async (...args) => {
      if (joining) await sample();
      return save(...args);
    });
    transport.mockImplementation(async (url, init) => {
      if (joining && String(url).includes("/v2/changes?")) {
        await sample();
        if (samples.size === Math.ceil(count / 500) - 1) {
          await delay(375);
          expect((await viewer.s.summary()).enabled).toBe(false);
          expect(await viewer.s.joinStatus("previous-cinema")).toBeNull();
          await sample();
        }
      }
      if (String(url).includes("/v2/blobs/") && init?.method === "GET") {
        downloads++;
        peak = Math.max(peak, ++inflight);
        try {
          await delay(joining ? 2 * 250 : 10);
          return await f.transport(url, init);
        } finally { inflight--; }
      }
      return f.transport(url, init);
    });
    const start = performance.now();
    const result = await viewer.s.action({ op: "join-viewer" });
    const elapsed = performance.now() - start;
    joining = false;
    // Pre-change run at 67a39bf5, 250 ms per blob RTT, same encrypted data and on-disk SQLite.
    const beforeMs = count === 4600 ? 16164 : count === 15000 ? 24751 : null;
    console.info({ count, beforeMs, eagerMs: Math.round(eagerMs), firstPageMs, lastPageMs, elapsedMs: Math.round(elapsed),
      baselineSpeedup: beforeMs && beforeMs / elapsed, eagerSpeedup: eagerMs / elapsed, savedMs: Math.round(eagerMs - elapsed), downloads });
    // Compare actual wall time in this run. Cross-run ratios vary with CPU
    // load, so guard the exact number of eliminated network requests as well.
    expect(eagerMs / elapsed).toBeGreaterThan(1);
    expect([...samples]).toEqual(Array.from({ length: Math.ceil(count / 500) }, (_, i) =>
      [Math.min(count, (i + 1) * 500), (i + 1) * 500 < count]));
    expect((await viewer.s.summary()).syncProgress).toBeUndefined();
    expect(await viewer.s.joinStatus(scope)).toBeNull();
    expect(result.phase).toBe("mounted");
    const projection = await viewer.repo.readSyncProjection!(viewer.profile);
    expect(projection.connected_storages).toHaveLength(6);
    expect(projection.tracked_seasons).toHaveLength(294);
    expect(projection.episode_states).toHaveLength(294);
    expect(projection.playback_progress).toHaveLength(50);
    expect(projection.media_titles).toHaveLength(188);
    expect(projection.episode_copies).toHaveLength(3281 + count - 4600);
    expect(projection.local_subtitles).toHaveLength(26);
    expect(downloads).toBe(0);
    if (count !== 4600) return;
    const files = await viewer.repo.listAllLocalSubtitles!(viewer.profile);
    const first = files[0]!;
    const read = () => subtitle(new NextRequest("http://localhost/api/subtitles/" + first.id),
      { params: Promise.resolve({ id: first.id }) });
    expect(await readLocalSubtitleFile({ ...subtitleRoot(viewer.repo), storageKey: first.storageKey })).toBeNull();
    const [response, concurrent] = await Promise.all([read(), viewer.s.ensureLocalSubtitleFile(first)]);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("字幕 " + first.tmdbId);
    expect(await sha256Hex(concurrent!)).toBe(first.sha256);
    expect((await read()).status).toBe(200);
    expect(downloads).toBe(1);
    expect(await viewer.s.ensureLocalSubtitleFile({ ...first, sizeBytes: first.sizeBytes + 1 })).toBeNull();
    // Virtual Emby still requires a host. Test the server route with the
    // real local token and media-source checks after takeover.
    const storage = projection.connected_storages.find(d => d.provider === "pan115")!;
    const source = encodeEmbyMediaSourceId(String(storage.id), "123456789012345678");
    const track = files.find(file => file.tmdbId === 1)!;
    const path = ["Videos", "ep_tv_1_1_1", source, "Subtitles", "1", "0", "Stream.srt"];
    const stream = (token: string) => emby(new NextRequest("http://localhost/emby/" + path.join("/") + "?subFileId=local:" + track.id,
      { headers: { "X-Emby-Token": token } }), { params: Promise.resolve({ path }) });
    expect((await stream("not-authorized")).status).toBe(403);
    expect((await viewer.promote()).role).toBe("host");
    expect(peak).toBe(4);
    expect(downloads).toBe(26);
    for (const file of files) {
      const bytes = await readLocalSubtitleFile({ ...subtitleRoot(viewer.repo), storageKey: file.storageKey });
      expect(await sha256Hex(bytes!)).toBe(file.sha256);
    }
    await setVirtualEmbyEnabled(viewer.repo, true);
    const token = await ensureVirtualEmbyToken(viewer.repo, viewer.profile);
    await unlink(resolveLocalSubtitleFilePath(subtitleRoot(viewer.repo).rootDir!, track.storageKey));
    const restored = await stream(token);
    expect(restored.status).toBe(200);
    expect(await sha256Hex(new Uint8Array(await restored.arrayBuffer()))).toBe(track.sha256);
    expect(downloads).toBe(27);

    // OCR regressions: (1) transient upstream blob 503 returns 503 (never 404),
    // (2) true upstream 404 returns 404, (3) device_evicted on lazy blob fetch immediately unmounts & returns 403.
    const evictedViewer = device();
    await evictedViewer.login();
    expect((await evictedViewer.s.action({ op: "join-viewer" })).phase).toBe("mounted");
    repository = evictedViewer.repo;
    const evictedSub = (await evictedViewer.repo.listAllLocalSubtitles!(evictedViewer.profile))[0]!;
    const readEvictedSub = () => subtitle(new NextRequest("http://localhost/api/subtitles/" + evictedSub.id),
      { params: Promise.resolve({ id: evictedSub.id }) });

    transport.mockImplementationOnce(async (url, init) => f.transport(url, init))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ error: "unavailable" }),
        { status: 503, headers: { "Content-Type": "application/json" } }));
    expect((await readEvictedSub()).status).toBe(503);
    expect((await evictedViewer.s.summary()).phase).toBe("mounted");

    transport.mockImplementationOnce(async (url, init) => f.transport(url, init))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ error: "not_found" }),
        { status: 404, headers: { "Content-Type": "application/json" } }));
    expect((await readEvictedSub()).status).toBe(404);
    expect((await evictedViewer.s.summary()).phase).toBe("mounted");

    transport.mockImplementationOnce(async (url, init) => f.transport(url, init))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ error: "device_evicted" }),
        { status: 403, headers: { "Content-Type": "application/json" } }));
    expect((await readEvictedSub()).status).toBe(403);
    expect((await evictedViewer.s.summary()).phase).toBe("removed");
  } finally { await close(); }
}, 120000);
