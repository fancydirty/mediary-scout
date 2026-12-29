import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  buildDriveDownloadCacheKey, createVirtualEmbyPlaybackToken, DEFAULT_ACCOUNT_ID, DriveFileNotFoundError,
  encodeEmbyMediaSourceId, ensureVirtualEmbyToken, InMemoryWorkflowRepository, setVirtualEmbyEnabled,
} from "@media-track/workflow";
import { managedSession } from "../../../../../lib/sync/v2-access";
import * as proxy from "../../../../../lib/virtual-emby-proxy";
import { GET, HEAD } from "./route";
import { GET as serverGet } from "../../../../emby/[[...path]]/route";

let repo: InMemoryWorkflowRepository;
const getDownloadUrl = vi.fn(async () => ({ url: "https://example.org/fresh", headers: {}, supportsRedirect: true }));
vi.mock("next/server", async importActual => ({
  ...await importActual<typeof import("next/server")>(), connection: async () => undefined,
}));
vi.mock("../../../../../lib/workflow-runtime", () => ({
  getWorkflowRepository: () => repo,
  createPlaybackExecutorForStorage: () => ({ getDownloadUrl }),
  isRemoteRequest: (headers: Headers) => headers.has("cf-ray"),
  getVirtualEmbyTmdbImageBaseUrl: () => "https://example.org",
  ensureVirtualEmbyTmdbEnrichment: async () => {},
}));
vi.mock("../../../../../lib/demo-mode", () => ({ isDemoMode: () => false }));

const host = "127.0.0.1:35365";
const input = { params: Promise.resolve({ itemId: "mov_123" }) };
const request = (headers: Record<string, string> = { host }) => new NextRequest("http://" + host + "/api/playback/local/mov_123", { headers });
function handshake() {
  return serverGet(new NextRequest("http://" + host + "/emby/System/Info/Public", { headers: { host } }),
    { params: Promise.resolve({ path: ["System", "Info", "Public"] }) });
}

describe("desktop player and Docker media server are distinct surfaces", () => {
  beforeEach(() => { repo = new InMemoryWorkflowRepository(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([false, true])("keeps the container's existing Emby switch (%s)", async enabled => {
    vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
    await setVirtualEmbyEnabled(repo, enabled);
    expect((await handshake()).status).toBe(enabled ? 200 : 404);
    expect((await GET(request(), input)).status).toBe(404);
    expect((await HEAD(request(), input)).status).toBe(404);
  });

  it.each([false, true])("never publishes Emby on desktop, including an upgraded profile (%s)", async enabled => {
    vi.stubEnv("MEDIA_TRACK_DESKTOP", "1");
    await setVirtualEmbyEnabled(repo, enabled);
    expect((await handshake()).status).toBe(404);
    expect((await GET(request(), input)).status).toBe(401);
    expect((await HEAD(request(), input)).status).toBe(401);
    expect((await GET(request({ host: "cinema.example" }), input)).status).toBe(404);
    expect((await GET(request({ host, "cf-ray": "fixture" }), input)).status).toBe(404);
    expect(await repo.getSetting("virtual_emby_server_id")).toBeNull();
    expect(await repo.getSetting("virtual_emby_enabled")).toBe(enabled ? "1" : "0");
  });
});

describe("explicit desktop editions", () => {
  const accountId = DEFAULT_ACCOUNT_ID;
  const source = encodeEmbyMediaSourceId("second", "file2");
  let ticket: string;
  const open = (id = source, strict = true, token = ticket) => GET(new NextRequest(
    `http://${host}/api/playback/local/mov_123?ticket=${token}&MediaSourceId=${id}${strict ? "&strictSource=1" : ""}`,
    { headers: { host } },
  ), input);
  beforeEach(async () => {
    vi.stubEnv("MEDIA_TRACK_DESKTOP", "1");
    repo = new InMemoryWorkflowRepository();
    const createdAt = "2026-12-25T00:00:00Z";
    await repo.createAccount({ id: accountId, username: "owner", groupId: null, isOwner: true, passwordHash: "", createdAt });
    for (const id of ["first", "second"]) {
      await repo.upsertConnectedStorage({ id, providerUid: id, accountId, provider: "pan115", label: id, payload: {}, createdAt });
    }
    await repo.saveWorkflowRunSnapshot({
      accountId, connectedStorageId: "first",
      title: { id: "title", tmdbId: 123, type: "movie", title: "Test", originalTitle: "Test", year: 2026, aliases: [] },
      season: { id: "season", mediaTitleId: "title", seasonNumber: 1, status: "completed", qualityPreference: "4K",
        storageDirectoryId: "dir", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "manual" },
      workflowRun: { id: "run", kind: "movie_init", status: "succeeded", trackedSeasonId: "season",
        startedAt: createdAt, finishedAt: createdAt, auditEvents: [] },
      episodes: [], resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
    });
    await repo.upsertEpisodeCopies(["first", "second"].map((storageId, i) => ({
      trackedSeasonId: "season", episodeCode: "S01E01", storageId, fileIds: ["file" + (i + 1)],
      sizeBytes: 1000, quality: "4K", runId: "run", recordedAt: createdAt,
    })));
    ticket = createVirtualEmbyPlaybackToken({ accountId, itemId: "mov_123", masterToken: await ensureVirtualEmbyToken(repo, accountId) });
    vi.spyOn(proxy, "resolveCachedDriveDownloadLink").mockImplementation(async ({ fileId }) =>
      ({ url: "https://example.org/" + fileId, headers: {}, supportsRedirect: true }));
    vi.spyOn(repo, "markEpisodeCopyFileMissing");
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("rejects invalid IDs, stale tickets and copies outside this item before resolving any URL", async () => {
    for (const [id, status] of [["", 400], ["bad", 400], [source + "!", 400], [encodeEmbyMediaSourceId("second", "file1"), 404]] as const) {
      const res = await open(id);
      expect(res.status).toBe(status);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    expect((await open(source, true, "pt_invalid")).status).toBe(401);
    expect(proxy.resolveCachedDriveDownloadLink).not.toHaveBeenCalled();
    expect(repo.markEpisodeCopyFileMissing).not.toHaveBeenCalled();
  });

  it.each([true, false])("preserves the selected copy's error and never tombstones siblings (missing=%s)", async missing => {
    if (missing) {
      vi.mocked(proxy.resolveCachedDriveDownloadLink).mockRejectedValue(new DriveFileNotFoundError("pan115", "file2"));
    } else {
      vi.mocked(proxy.resolveCachedDriveDownloadLink).mockRejectedValueOnce(new Error("upstream"));
    }
    expect((await open()).status).toBe(missing ? 404 : 502);
    // R6.08: host confirms missing via a second fresh non-cached upstream resolution before tombstoning.
    expect(proxy.resolveCachedDriveDownloadLink).toHaveBeenCalledTimes(missing ? 2 : 1);
    expect(repo.markEpisodeCopyFileMissing).toHaveBeenCalledTimes(missing ? 1 : 0);
    if (missing) expect(repo.markEpisodeCopyFileMissing).toHaveBeenCalledWith(expect.objectContaining({ storageId: "second", fileId: "file2" }));
  });

  it("reserves the automatic fallback marker for the exact edition, never a stale or denied probe", async () => {
    const url = `http://${host}/api/playback/local/mov_123?ticket=${ticket}&MediaSourceId=${source}&strictSource=1`;
    const head = () => HEAD(new NextRequest(url, { method: "HEAD", headers: { host } }), input);
    vi.mocked(proxy.resolveCachedDriveDownloadLink).mockRejectedValue(new DriveFileNotFoundError("pan115", "unrelated"));
    expect((await head()).headers.has("X-Mediary-Copy")).toBe(false);
    expect(repo.markEpisodeCopyFileMissing).not.toHaveBeenCalled();
    vi.mocked(proxy.resolveCachedDriveDownloadLink).mockRejectedValue(new DriveFileNotFoundError("pan115", "file2", "blocked", false));
    expect((await head()).headers.has("X-Mediary-Copy")).toBe(false);
    vi.mocked(proxy.resolveCachedDriveDownloadLink).mockRejectedValue(new DriveFileNotFoundError("pan115", "file2"));
    expect((await head()).headers.get("X-Mediary-Copy")).toBe("missing");
  });

  it("confirms missing twice before tombstoning an explicitly chosen proxy stream", async () => {
    vi.mocked(proxy.resolveCachedDriveDownloadLink)
      .mockResolvedValueOnce({ url: "https://example.org/f", headers: {}, supportsRedirect: false })
      .mockRejectedValueOnce(new DriveFileNotFoundError("pan115", "file2"));
    vi.spyOn(proxy, "streamProxiedDownload").mockRejectedValueOnce(new DriveFileNotFoundError("pan115", "file2"));
    expect((await open()).status).toBe(404);
    expect(proxy.resolveCachedDriveDownloadLink).toHaveBeenCalledTimes(2);
    expect(repo.markEpisodeCopyFileMissing).toHaveBeenCalledTimes(1);
  });

  it("preserves copy and returns 502 on transient confirm error after proxy DriveFileNotFoundError", async () => {
    vi.mocked(proxy.resolveCachedDriveDownloadLink)
      .mockResolvedValueOnce({ url: "https://example.org/f", headers: {}, supportsRedirect: false })
      .mockRejectedValueOnce(new Error("transient upstream error"));
    vi.spyOn(proxy, "streamProxiedDownload").mockRejectedValueOnce(new DriveFileNotFoundError("pan115", "file2"));
    expect((await open()).status).toBe(502);
    expect(proxy.resolveCachedDriveDownloadLink).toHaveBeenCalledTimes(2);
    expect(repo.markEpisodeCopyFileMissing).not.toHaveBeenCalled();
  });

  it("allows the selected file and preserves ordinary playback failover", async () => {
    expect((await open()).headers.get("Location")).toBe("https://example.org/file2");
    expect(proxy.resolveCachedDriveDownloadLink).toHaveBeenCalledWith(expect.objectContaining({ permitScopeKey: ticket }));
    vi.mocked(proxy.resolveCachedDriveDownloadLink).mockRejectedValueOnce(new Error("upstream"));
    expect((await open(source, false)).headers.get("Location")).toBe("https://example.org/file1");
  });

  it("checks the viewer online once for ten sequential mpv ranges including a link refresh", async () => {
    vi.mocked(proxy.resolveCachedDriveDownloadLink).mockRestore();
    const permit = vi.fn(async () => {});
    const ac = new AbortController();
    Object.assign(repo, { [managedSession]: {
      attached: true, role: "viewer", playbackRevision: 1, signal: ac.signal, playbackPermit: permit,
      decision: async () => ({ access: { view: "cinema" } }),
    } });
    const cache = proxy.getDownloadLinkCache();
    const key = buildDriveDownloadCacheKey({ storageId: "second", fileId: "file2", provider: "pan115" });
    cache.set(key, { url: "https://example.org/f", headers: {}, supportsRedirect: true });
    const stream = vi.spyOn(proxy, "streamProxiedDownload").mockImplementation(async opts => {
      expect(opts.link.supportsRedirect).toBe(false);
      if (opts.rangeHeader === "bytes=4-4") {
        cache.invalidateFile("second", "file2");
        expect((await opts.resolveFreshLink(opts.signal!)).url).toBe("https://example.org/fresh");
      }
      return new Response("x", { status: 206 });
    });
    try {
      for (let i = 0; i < 10; i++) {
        const url = `http://${host}/api/playback/local/mov_123?ticket=${ticket}&MediaSourceId=${source}&strictSource=1`;
        const res = await GET(new NextRequest(url, { headers: { host, Range: `bytes=${i}-${i}` } }), input);
        expect(res.status).toBe(206);
        expect(await res.text()).toBe("x");
      }
      expect(stream).toHaveBeenCalledTimes(10);
      expect(getDownloadUrl).toHaveBeenCalledTimes(1);
      expect(permit.mock.calls).toEqual([[true]]);
      ac.abort();
      expect(stream.mock.calls.every(([opts]) => opts.signal?.aborted)).toBe(true);
    } finally {
      cache.invalidateFile("second", "file2");
    }
  });

  it("reports only the provider's measured file duration on a pinned HEAD", async () => {
    vi.mocked(proxy.resolveCachedDriveDownloadLink).mockResolvedValue({
      url: "https://example.org/file2", headers: {}, supportsRedirect: true, durationSeconds: 3123,
    });
    const url = `http://${host}/api/playback/local/mov_123?ticket=${ticket}&MediaSourceId=${source}`;
    const head = (suffix: string) => HEAD(new NextRequest(url + suffix, { method: "HEAD", headers: { host } }), input);
    expect((await head("&strictSource=1")).headers.get("content-duration")).toBe("3123");
    expect((await head("")).headers.has("content-duration")).toBe(false);
  });

  it("does not report a provider 403 as a revoked viewer permit", async () => {
    vi.mocked(proxy.resolveCachedDriveDownloadLink).mockResolvedValueOnce({ url: "https://example.org/f", headers: {}, supportsRedirect: false });
    vi.spyOn(proxy, "streamProxiedDownload").mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect((await open()).status).toBe(502);
    expect(repo.markEpisodeCopyFileMissing).not.toHaveBeenCalled();
  });
});
