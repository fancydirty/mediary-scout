import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  DriveDirectoryTreeCache,
  DriveFileNotFoundError,
  InMemoryWorkflowRepository,
  discoverCopyDirectoryMetadata,
  encodeEmbyMediaSourceId,
  ensureVirtualEmbyToken,
  handleVirtualEmbyRequest,
  parseSubtitleMetadata,
  setVirtualEmbyEnabled,
  type PackageTreeFile,
  type VirtualEmbyRequest,
} from "../src/index.js";

function makeReq(
  method: string,
  path: string,
  opts?: { token?: string; query?: Record<string, string> },
): VirtualEmbyRequest {
  const query = new URLSearchParams(opts?.query ?? {});
  const headers = new Headers();
  if (opts?.token) {
    headers.set("x-emby-token", opts.token);
  }
  return {
    method,
    pathSegments: path.split("/").filter(Boolean),
    query,
    headers,
    origin: "http://192.168.100.1:3300",
  };
}

describe("parseSubtitleMetadata", () => {
  it.each([
    ["it", "ita", "Italiano"],
    ["nl", "dut", "Nederlands"],
    ["pl", "pol", "Polski"],
    ["pt", "por", "Português"],
  ])("identifies the .%s sidecar in a multilingual movie pack", (suffix, language, title) => {
    expect(parseSubtitleMetadata(`Film.${suffix}.srt`)).toMatchObject({ language, title });
    expect(parseSubtitleMetadata(`Film.${language}.forced.srt`)).toMatchObject({ language, title, isForced: true });
  });

  it.each([
    ["Just.Go.With.It.nl.srt", "dut", "Nederlands", 18],
    ["Just.Go.With.It.pl.srt", "pol", "Polski", 19],
    ["Just.Go.With.It.pt.srt", "por", "Português", 20],
    ["It.2017.pt-BR.srt", "por", "Português", 20],
    ["Film.Fr.de.srt", "ger", "Deutsch", 14],
    ["Film.De.it.srt", "ita", "Italiano", 17],
    ["Film.En.fr.srt", "fre", "Français", 13],
  ])("prefers the explicit language suffix over title words in %s", (file, language, title, rank) => {
    expect(parseSubtitleMetadata(file)).toMatchObject({ language, title, rank });
  });

  it.each([
    ["Film.chs.eng.srt", "简英双语", 0],
    ["Film.en.chs.srt", "简英双语", 0],
    ["Film.sc.jp.srt", "简日双语", 1],
    ["Film.zh.en.srt", "中英双语", 2],
    ["Film.zh-Hant.en.srt", "繁英双语", 4],
    ["Film.cht.jpn.srt", "繁日双语", 5],
  ])("keeps both language tags for bilingual subtitles in %s", (file, title, rank) => {
    expect(parseSubtitleMetadata(file)).toMatchObject({ language: "chi", title, rank });
  });

  it("parses Chinese simplified, traditional, bilingual, and foreign tags without false-matching title words", () => {
    expect(parseSubtitleMetadata("[Nekomoe kissaten][Lycoris Recoil][01][1080p][CHS].zh-Hans.ass")).toMatchObject({
      language: "chi",
      title: "简体中文",
    });
    expect(parseSubtitleMetadata("Movie.2024.chs&eng.srt")).toMatchObject({
      language: "chi",
      title: "简英双语",
    });
    expect(parseSubtitleMetadata("[VCB-S][Show][01][JPSC].ass")).toMatchObject({
      language: "chi",
      title: "简日双语",
    });
    expect(parseSubtitleMetadata("Movie.2024.zh-Hant.ass")).toMatchObject({
      language: "chi",
      title: "繁体中文",
    });
    expect(parseSubtitleMetadata("Movie.2024.en.forced.srt")).toMatchObject({
      language: "eng",
      title: "English",
      isForced: true,
    });
    expect(parseSubtitleMetadata("EN.2024.1080p.srt")).toMatchObject({
      language: "und",
      title: "外挂字幕",
    });
    // Region-qualified BCP-47 tag `en-GB` must NOT trigger `gb` (Simplified Chinese)
    expect(parseSubtitleMetadata("Movie.en-GB.srt")).toMatchObject({
      language: "eng",
      title: "English",
    });
    // Explicit trailing tag `.fr` wins over English words in both space- and dot-separated titles
    expect(parseSubtitleMetadata("The English Patient.fr.srt")).toMatchObject({
      language: "fre",
      title: "Français",
    });
    expect(parseSubtitleMetadata("The.English.Patient.fr.srt")).toMatchObject({
      language: "fre",
      title: "Français",
    });
    // Standalone language-only filename and SDH accessibility tag
    expect(parseSubtitleMetadata("en.srt")).toMatchObject({
      language: "eng",
      title: "English",
    });
    expect(parseSubtitleMetadata("Movie.en.SDH.srt")).toMatchObject({
      language: "eng",
      title: "English",
      isHearingImpaired: true,
    });
  });
});

describe("discoverCopyDirectoryMetadata", () => {
  it("matches anime episode subtitles by episode code (including numbered titles) and infers real container", () => {
    const tree: PackageTreeFile[] = [
      { path: "Lycoris.Recoil.S01E01.1080p.mkv", providerFileId: "vid_1", sizeBytes: 800_000_000 },
      { path: "Lycoris.Recoil.S01E02.1080p.mkv", providerFileId: "vid_2", sizeBytes: 800_000_000 },
      {
        path: "[Nekomoe kissaten][Lycoris Recoil][01][1080p][CHS].zh-Hans.ass",
        providerFileId: "sub_1_chs",
        sizeBytes: 92_000,
      },
      {
        path: "[Nekomoe kissaten][Lycoris Recoil][01][1080p][CHT].zh-Hant.ass",
        providerFileId: "sub_1_cht",
        sizeBytes: 94_000,
      },
      {
        path: "[Nekomoe kissaten][Lycoris Recoil][02][1080p][CHS].zh-Hans.ass",
        providerFileId: "sub_2_chs",
        sizeBytes: 88_000,
      },
      {
        path: "Extras/NCOP01.ass",
        providerFileId: "sub_ncop",
        sizeBytes: 20_000,
      },
    ];

    const meta = discoverCopyDirectoryMetadata({
      tree,
      videoFileId: "vid_1",
      kind: "episode",
      seasonNumber: 1,
      episodeCode: "S01E01",
    });

    expect(meta.container).toBe("mkv");
    expect(meta.subtitles.map((s) => s.fileId)).toEqual(["sub_1_chs", "sub_1_cht"]);
    expect(meta.subtitles[0]).toMatchObject({
      index: 1,
      codec: "ass",
      ext: "ass",
      language: "chi",
      displayTitle: "简体中文 (ASS)",
      isDefault: true,
    });
    expect(meta.subtitles[1]).toMatchObject({
      index: 2,
      codec: "ass",
      ext: "ass",
      language: "chi",
      displayTitle: "繁体中文 (ASS)",
      isDefault: false,
    });

    // Numbered title fallback (e.g. "86 - Eighty Six")
    const numberedTree: PackageTreeFile[] = [
      { path: "86.S01E03.mkv", providerFileId: "v86_3", sizeBytes: 700_000_000 },
      { path: "[Nekomoe][86 - Eighty Six][03][1080p][CHS].ass", providerFileId: "s86_3", sizeBytes: 50_000 },
      { path: "[Nekomoe][86 - Eighty Six][04][1080p][CHS].ass", providerFileId: "s86_4", sizeBytes: 50_000 },
    ];
    const meta86 = discoverCopyDirectoryMetadata({
      tree: numberedTree,
      videoFileId: "v86_3",
      kind: "episode",
      seasonNumber: 1,
      episodeCode: "S01E03",
    });
    expect(meta86.subtitles.map((s) => s.fileId)).toEqual(["s86_3"]);
  });

  it("refuses to leak subtitles when videoFileId is not inside the listed directory tree", () => {
    const meta = discoverCopyDirectoryMetadata({
      tree: [
        { path: "OtherMovie.mkv", providerFileId: "other_vid", sizeBytes: 5_000_000_000 },
        { path: "OtherMovie.zh-Hans.srt", providerFileId: "other_sub", sizeBytes: 50_000 },
      ],
      videoFileId: "missing_vid",
      kind: "movie",
    });
    expect(meta).toEqual({ container: null, videoFileName: null, subtitles: [] });
  });

  it("matches movie subtitles prioritizing exact stem match and skipping trailers, unrelated subfolders, and oversized files", () => {
    const meta = discoverCopyDirectoryMetadata({
      tree: [
        { path: "Dune.2021.2160p.mp4", providerFileId: "vid_dune", sizeBytes: 25_000_000_000 },
        { path: "Dune.2021.2160p.zh-Hans.srt", providerFileId: "sub_stem", sizeBytes: 60_000 },
        { path: "Subs/Dune.eng.srt", providerFileId: "sub_eng", sizeBytes: 55_000 },
        { path: "OtherMovie/OtherMovie.zh-Hans.srt", providerFileId: "sub_other_dir", sizeBytes: 50_000 },
        { path: "Subs/Nested/Deep.zh-Hans.srt", providerFileId: "sub_deep", sizeBytes: 50_000 },
        { path: "Dune.Trailer.zh-Hans.srt", providerFileId: "sub_trailer", sizeBytes: 5_000 },
        { path: "huge.sup", providerFileId: "sub_huge", sizeBytes: 30 * 1024 * 1024 },
      ],
      videoFileId: "vid_dune",
      kind: "movie",
    });
    expect(meta.container).toBe("mp4");
    expect(meta.subtitles.map((s) => s.fileId)).toEqual(["sub_stem", "sub_eng"]);
    expect(meta.subtitles[0]?.codec).toBe("subrip");
    expect(meta.subtitles[0]?.isDefault).toBe(true);

    // Prototype property names (`constructor`), stem-prefixed trailers, and multi-movie folders
    const edgeMeta = discoverCopyDirectoryMetadata({
      tree: [
        { path: "The Special.mkv", providerFileId: "vid_sp", sizeBytes: 4_000_000_000 },
        { path: "The Special.zh-Hans.srt", providerFileId: "sub_sp_ok", sizeBytes: 40_000 },
        { path: "The Special.trailer.en.srt", providerFileId: "sub_sp_trailer", sizeBytes: 3_000 },
        { path: "The Special.constructor", providerFileId: "file_proto", sizeBytes: 100 },
        { path: "OtherMovie.mkv", providerFileId: "vid_other", sizeBytes: 5_000_000_000 },
        { path: "OtherMovie.zh-Hans.srt", providerFileId: "sub_other", sizeBytes: 40_000 },
        { path: "unrelated.srt", providerFileId: "sub_unrelated", sizeBytes: 40_000 },
      ],
      videoFileId: "vid_sp",
      kind: "movie",
    });
    expect(edgeMeta.container).toBe("mkv");
    expect(edgeMeta.subtitles.map((s) => s.fileId)).toEqual(["sub_sp_ok"]);

    // Competing prefix stems, extensionless `ass` files, `.mpg` siblings, and episode cut ownership
    const alienTree: PackageTreeFile[] = [
      { path: "Alien.mkv", providerFileId: "vid_alien", sizeBytes: 10_000_000_000 },
      { path: "Alien Covenant.mkv", providerFileId: "vid_covenant", sizeBytes: 12_000_000_000 },
      { path: "Other.mpg", providerFileId: "vid_mpg", sizeBytes: 5_000_000_000 },
      { path: "Alien.zh-Hans.srt", providerFileId: "sub_alien", sizeBytes: 40_000 },
      { path: "Alien Covenant.en.srt", providerFileId: "sub_covenant", sizeBytes: 42_000 },
      { path: "ass", providerFileId: "file_no_ext_ass", sizeBytes: 100 },
    ];
    expect(
      discoverCopyDirectoryMetadata({ tree: alienTree, videoFileId: "vid_alien", kind: "movie" })
        .subtitles.map((s) => s.fileId),
    ).toEqual(["sub_alien"]);
    expect(
      discoverCopyDirectoryMetadata({ tree: alienTree, videoFileId: "vid_covenant", kind: "movie" })
        .subtitles.map((s) => s.fileId),
    ).toEqual(["sub_covenant"]);

    // Same-episode alternate cut: `Show.S01E01.DirectorsCut.en.srt` must NOT fall back to `Show.S01E01.mkv`
    const cutTree: PackageTreeFile[] = [
      { path: "Show.S01E01.mkv", providerFileId: "vid_ep_std", sizeBytes: 1_000_000_000 },
      { path: "Show.S01E01.DirectorsCut.mkv", providerFileId: "vid_ep_dc", sizeBytes: 1_200_000_000 },
      { path: "Show.S01E01.DirectorsCut.en.srt", providerFileId: "sub_ep_dc", sizeBytes: 40_000 },
    ];
    expect(
      discoverCopyDirectoryMetadata({
        tree: cutTree,
        videoFileId: "vid_ep_std",
        kind: "episode",
        seasonNumber: 1,
        episodeCode: "S01E01",
      }).subtitles,
    ).toEqual([]);
    expect(
      discoverCopyDirectoryMetadata({
        tree: cutTree,
        videoFileId: "vid_ep_dc",
        kind: "episode",
        seasonNumber: 1,
        episodeCode: "S01E01",
      }).subtitles.map((s) => s.fileId),
    ).toEqual(["sub_ep_dc"]);
  });

  it("prioritizes boundSubtitleFileIds first, disables episode-code fallback for agent/directory_mapper bindings, and rejects loose Show.Part2.ass", () => {
    const tree: PackageTreeFile[] = [
      { path: "[DBD-Raws][机动战士高达00][01][1080P].mkv", providerFileId: "vid_g01", sizeBytes: 1_200_000_000 },
      { path: "Subs/custom_bound_track.ass", providerFileId: "sub_bound", sizeBytes: 80_000 },
      { path: "[DBD-Raws][机动战士高达00][01][1080P].sc.ass", providerFileId: "sub_stem", sizeBytes: 85_000 },
      { path: "[OtherGroup][Gundam 00][01][CHS].ass", providerFileId: "sub_ep_fallback", sizeBytes: 75_000 },
      { path: "Show.Part2.ass", providerFileId: "sub_part2", sizeBytes: 60_000 },
    ];

    // 1. Bound subtitle has matchRank -1 -> included and ranked BEFORE stem match, while
    //    bindingSource="agent" disables episode-code fallback (`sub_ep_fallback` excluded!).
    const agentMeta = discoverCopyDirectoryMetadata({
      tree,
      videoFileId: "vid_g01",
      kind: "episode",
      seasonNumber: 1,
      episodeCode: "S01E01",
      boundSubtitleFileIds: ["sub_bound"],
      bindingSource: "agent",
    });
    expect(agentMeta.subtitles.map((s) => s.fileId)).toEqual(["sub_bound", "sub_stem"]);

    // 2. bindingSource="directory_mapper" also disables episode-code fallback.
    const mapperMeta = discoverCopyDirectoryMetadata({
      tree,
      videoFileId: "vid_g01",
      kind: "episode",
      seasonNumber: 1,
      episodeCode: "S01E01",
      bindingSource: "directory_mapper",
    });
    expect(mapperMeta.subtitles.map((s) => s.fileId)).toEqual(["sub_stem"]);

    // 3. Legacy / null bindingSource keeps strong bracket pattern `[01]`, while `Show.Part2.ass` is NEVER inferred as S01E02!
    expect(
      discoverCopyDirectoryMetadata({
        tree: [
          { path: "Show.S01E02.mkv", providerFileId: "vid_e02", sizeBytes: 800_000_000 },
          { path: "Show.Part2.ass", providerFileId: "sub_part2", sizeBytes: 60_000 },
        ],
        videoFileId: "vid_e02",
        kind: "episode",
        seasonNumber: 1,
        episodeCode: "S01E02",
        bindingSource: "legacy",
      }).subtitles,
    ).toEqual([]);

    expect(
      discoverCopyDirectoryMetadata({
        tree: [
          { path: "86.S01E01.mkv", providerFileId: "vid_86_e01", sizeBytes: 800_000_000 },
          { path: "[Sub][86 - Eighty Six][01][1080p].ass", providerFileId: "sub_86_e01", sizeBytes: 70_000 },
        ],
        videoFileId: "vid_86_e01",
        kind: "episode",
        seasonNumber: 1,
        episodeCode: "S01E01",
        bindingSource: null,
      }).subtitles.map((s) => s.fileId),
    ).toEqual(["sub_86_e01"]);
  });
});

describe("DriveDirectoryTreeCache", () => {
  it("shares the same listing across callers with different wait budgets", async () => {
    vi.useFakeTimers();
    try {
      const cache = new DriveDirectoryTreeCache();
      const files = [{ path: "Film.mp4", providerFileId: "video", sizeBytes: 12 }];
      const load = vi.fn(() => new Promise<PackageTreeFile[]>(resolve => setTimeout(() => resolve(files), 4_500)));
      const playback = cache.getOrList("drive", "folder", load, undefined, 8_000);
      const ordinary = cache.getOrList("drive", "folder", load);
      await vi.advanceTimersByTimeAsync(4_001);
      expect(await ordinary).toBeNull();
      expect(cache.hasInFlight("drive", "folder")).toBe(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(await playback).toEqual(files);
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates concurrent calls, caches positive/negative results, and handles invalidation", async () => {
    let nowMs = 1_000;
    const cache = new DriveDirectoryTreeCache({
      positiveTtlMs: 60_000,
      negativeTtlMs: 10_000,
      timeoutMs: 1_000,
      now: () => nowMs,
    });

    let calls = 0;
    const loader = vi.fn(async () => {
      calls += 1;
      return [{ path: "ep01.mkv", providerFileId: "f1", sizeBytes: 100 }];
    });

    const [a, b] = await Promise.all([
      cache.getOrList("s1", "d1", loader),
      cache.getOrList("s1", "d1", loader),
    ]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);

    // Hit cache within TTL
    const c = await cache.getOrList("s1", "d1", loader);
    expect(calls).toBe(1);
    expect(c).toEqual(a);

    // Explicit invalidation forces reload
    cache.invalidateDirectory("s1", "d1");
    await cache.getOrList("s1", "d1", loader);
    expect(calls).toBe(2);

    // Errors return null (never throw) and negative-cache briefly
    let errCalls = 0;
    const failing = async () => {
      errCalls += 1;
      throw new Error("drive busy");
    };
    expect(await cache.getOrList("s1", "d_err", failing)).toBeNull();
    expect(await cache.getOrList("s1", "d_err", failing)).toBeNull();
    expect(errCalls).toBe(1);

    nowMs += 15_000;
    expect(await cache.getOrList("s1", "d_err", failing)).toBeNull();
    expect(errCalls).toBe(2);

    // Non-positive constructor bounds clamp safely to >= 1 instead of breaking eviction/TTLs
    const clamped = new DriveDirectoryTreeCache({
      positiveTtlMs: 0,
      negativeTtlMs: -5,
      timeoutMs: 0,
      maxEntries: 0,
      now: () => nowMs,
    });
    const clampedLoader = vi.fn(async () => [{ path: "a.mkv", providerFileId: "fa", sizeBytes: 1 }]);
    expect(await clamped.getOrList("s1", "d_clamp", clampedLoader)).toHaveLength(1);
    expect(await clamped.getOrList("s1", "d_clamp", clampedLoader)).toHaveLength(1);
    expect(clampedLoader).toHaveBeenCalledTimes(1);

    // Timeout deduplication: timed-out caller returns null while underlying loader stays deduplicated
    let releaseSlow!: (files: PackageTreeFile[]) => void;
    const slowLoader = vi.fn(
      () =>
        new Promise<PackageTreeFile[]>((resolve) => {
          releaseSlow = resolve;
        }),
    );
    const shortCache = new DriveDirectoryTreeCache({ timeoutMs: 15, positiveTtlMs: 60_000 });
    expect(await shortCache.getOrList("s1", "d_slow", slowLoader)).toBeNull();
    expect(await shortCache.getOrList("s1", "d_slow", slowLoader)).toBeNull();
    expect(slowLoader).toHaveBeenCalledTimes(1);
    releaseSlow([{ path: "late.mkv", providerFileId: "f_late", sizeBytes: 1 }]);
    await new Promise((r) => setTimeout(r, 10));
    expect(await shortCache.getOrList("s1", "d_slow", slowLoader)).toEqual([
      { path: "late.mkv", providerFileId: "f_late", sizeBytes: 1 },
    ]);
    expect(slowLoader).toHaveBeenCalledTimes(1);

    // Hard inFlight ceiling + abort propagation + maxInFlight cap
    const boundedCache = new DriveDirectoryTreeCache({
      timeoutMs: 10,
      inFlightTimeoutMs: 25,
      negativeTtlMs: 10,
      maxInFlight: 1,
    });
    const abortableHang = vi.fn(
      (sig: AbortSignal) =>
        new Promise<PackageTreeFile[]>((_resolve, reject) => {
          sig.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    const overflowLoader = vi.fn(async () => [{ path: "x.mkv", providerFileId: "fx", sizeBytes: 1 }]);
    const p1 = boundedCache.getOrList("s1", "d_stuck", abortableHang);
    // While d_stuck occupies the 1 in-flight slot, a distinct cold directory sheds load cleanly
    expect(await boundedCache.getOrList("s1", "d_overflow", overflowLoader)).toBeNull();
    expect(overflowLoader).toHaveBeenCalledTimes(0);
    expect(await p1).toBeNull();
    // After inFlightTimeoutMs fires, abortableHang is aborted & settled, reclaiming the slot
    await new Promise((r) => setTimeout(r, 35));
    expect(await boundedCache.getOrList("s1", "d_overflow", overflowLoader)).toHaveLength(1);
    expect(overflowLoader).toHaveBeenCalledTimes(1);

    // Non-abortable hung loader still counts against maxInFlight so hangs cannot pile up unboundedly
    const nonAbortableCache = new DriveDirectoryTreeCache({
      timeoutMs: 10,
      inFlightTimeoutMs: 20,
      negativeTtlMs: 10,
      maxInFlight: 1,
    });
    const trulyStuck = vi.fn(() => new Promise<PackageTreeFile[]>(() => undefined));
    const blockedLoader = vi.fn(async () => [{ path: "y.mkv", providerFileId: "fy", sizeBytes: 1 }]);
    expect(await nonAbortableCache.getOrList("s1", "d_hang", trulyStuck)).toBeNull();
    await new Promise((r) => setTimeout(r, 30));
    expect(await nonAbortableCache.getOrList("s1", "d_other", blockedLoader)).toBeNull();
    expect(blockedLoader).toHaveBeenCalledTimes(0);
  });
});

describe("Virtual Emby external subtitle endpoints", () => {
  async function seedAnimeWithSubtitles(provider: "pan115" | "pikpak" = "pan115") {
    const repo = new InMemoryWorkflowRepository();
    await repo.createAccount({
      id: DEFAULT_ACCOUNT_ID,
      username: "owner",
      passwordHash: "",
      groupId: null,
      isOwner: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await setVirtualEmbyEnabled(repo, true);
    const token = await ensureVirtualEmbyToken(repo, DEFAULT_ACCOUNT_ID);

    const drive115 = { id: "cs_115" };
    const driveQuark = { id: "cs_quark" };
    await repo.upsertConnectedStorage({
      id: drive115.id,
      accountId: DEFAULT_ACCOUNT_ID,
      provider,
      providerUid: "u115",
      label: "115网盘",
      payload: { cookie: "UID=1" },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await repo.upsertConnectedStorage({
      id: driveQuark.id,
      accountId: DEFAULT_ACCOUNT_ID,
      provider: "quark",
      providerUid: "uqk",
      label: "夸克网盘",
      payload: { cookie: "__pus=1" },
      createdAt: "2026-01-02T00:00:00.000Z",
    });

    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: drive115.id,
      title: {
        id: "tmdb_tv_154494",
        tmdbId: 154494,
        type: "anime",
        title: "莉可丽丝",
        originalTitle: "リコリス・リコイル",
        year: 2022,
        aliases: [],
        posterPath: "/lycoris.jpg",
        backdropPath: "/lycoris-bg.jpg",
      },
      season: {
        id: "tmdb_tv_154494_s1",
        mediaTitleId: "tmdb_tv_154494",
        seasonNumber: 1,
        status: "completed",
        storageDirectoryId: "dir_lycoris_115",
        qualityPreference: "1080p",
        totalEpisodes: 13,
        latestAiredEpisode: 13,
        latestAiredSource: "manual",
      },
      workflowRun: {
        id: "r1",
        kind: "type1_package_init",
        status: "succeeded",
        trackedSeasonId: "tmdb_tv_154494_s1",
        startedAt: "2026-11-29T00:00:00.000Z",
        finishedAt: "2026-11-29T00:01:00.000Z",
        auditEvents: [],
      },
      episodes: [
        {
          trackedSeasonId: "tmdb_tv_154494_s1",
          episodeCode: "S01E01",
          title: "Easy does it",
          airDate: "2022-07-02",
          airStatus: "aired",
          obtained: true,
          metadataStatus: "confirmed",
          verifiedFileIds: ["vid_ep1_115"],
        },
      ],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    await repo.upsertEpisodeCopies([
      {
        trackedSeasonId: "tmdb_tv_154494_s1",
        episodeCode: "S01E01",
        storageId: drive115.id,
        fileIds: ["vid_ep1_115"],
        sizeBytes: 900_000_000,
        quality: "1080p",
        runId: "r1",
        recordedAt: "2026-11-29T00:00:00.000Z",
        fileStatus: "present",
        verifiedAt: "2026-11-29T00:00:00.000Z",
      },
    ]);

    // Quark-only movie for remote 403 verification
    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: driveQuark.id,
      title: {
        id: "tmdb_movie_888",
        tmdbId: 888,
        type: "movie",
        title: "四渡",
        originalTitle: "四渡",
        year: 2026,
        aliases: [],
        posterPath: "/sidu.jpg",
      },
      season: {
        id: "tmdb_movie_888_movie",
        mediaTitleId: "tmdb_movie_888",
        seasonNumber: 1,
        status: "completed",
        storageDirectoryId: "dir_sidu_qk",
        qualityPreference: "4K",
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "manual",
      },
      workflowRun: {
        id: "r2",
        kind: "movie_init",
        status: "succeeded",
        trackedSeasonId: "tmdb_movie_888_movie",
        startedAt: "2026-11-29T00:00:00.000Z",
        finishedAt: "2026-11-29T00:01:00.000Z",
        auditEvents: [],
      },
      episodes: [
        {
          trackedSeasonId: "tmdb_movie_888_movie",
          episodeCode: "S01E01",
          title: "四渡",
          airDate: "2026-01-01",
          airStatus: "aired",
          obtained: true,
          metadataStatus: "confirmed",
          verifiedFileIds: ["vid_sidu_qk"],
        },
      ],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repo.upsertEpisodeCopies([
      {
        trackedSeasonId: "tmdb_movie_888_movie",
        episodeCode: "S01E01",
        storageId: driveQuark.id,
        fileIds: ["vid_sidu_qk"],
        sizeBytes: 20_000_000_000,
        quality: "4K",
        runId: "r2",
        recordedAt: "2026-11-29T00:00:00.000Z",
        fileStatus: "present",
        verifiedAt: "2026-11-29T00:00:00.000Z",
      },
    ]);

    const trees = new Map<string, PackageTreeFile[]>([
      [
        `${drive115.id}::dir_lycoris_115`,
        [
          { path: "[Nekomoe][Lycoris][01].mkv", providerFileId: "vid_ep1_115", sizeBytes: 900_000_000 },
          {
            path: "[Nekomoe][Lycoris][01][1080p][CHS].zh-Hans.ass",
            providerFileId: "sub_ep1_chs",
            sizeBytes: 92_000,
          },
        ],
      ],
      [
        `${driveQuark.id}::dir_sidu_qk`,
        [
          { path: "SiDu.4K.mkv", providerFileId: "vid_sidu_qk", sizeBytes: 20_000_000_000 },
          { path: "SiDu.4K.zh-Hans.srt", providerFileId: "sub_sidu_qk", sizeBytes: 50_000 },
        ],
      ],
    ]);

    return { repo, token, drive115, driveQuark, trees };
  }

  it.each([
    ["pikpak", 4_500, true],
    ["pikpak", 9_000, false],
    ["pan115", 4_500, false],
  ] as const)("bounds a cold %s PlaybackInfo directory read taking %i ms", async (provider, delay, complete) => {
    const { repo, token, trees } = await seedAnimeWithSubtitles(provider);
    const cache = new DriveDirectoryTreeCache();
    vi.useFakeTimers();
    try {
      const request = handleVirtualEmbyRequest(
        makeReq("POST", "/Items/ep_an_154494_1_1/PlaybackInfo", { token }),
        {
          repository: repo,
          resolveDownloadLink: vi.fn(),
          listDirectoryTree: ({ storage, directoryId, waitMs }) => cache.getOrList(
            storage.id, directoryId,
            () => new Promise(resolve => setTimeout(() => resolve(trees.get(`${storage.id}::${directoryId}`)!), delay)),
            undefined, waitMs,
          ),
        },
      );
      await vi.advanceTimersByTimeAsync(delay + 1);
      const result = await request;
      expect(result).toMatchObject({ kind: "json", status: 200 });
      if (result.kind !== "json") throw new Error("Missing PlaybackInfo");
      const source = (result.body as { MediaSources: Array<Record<string, unknown>> }).MediaSources[0]!;
      expect(source.Container).toBe(complete ? "mkv" : undefined);
      expect(source.MediaStreams).toHaveLength(complete ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("exposes external subtitles in PlaybackInfo & single-item DTO, delivers them with item-scoped playback tokens, and isolates errors", async () => {
    const { repo, token, drive115, driveQuark, trees } = await seedAnimeWithSubtitles();
    const resolveLink = vi.fn(async ({ fileId }: { fileId: string }) => ({
      url: `https://cdn.115.example/${fileId}`,
      headers: { "User-Agent": "115-desktop" },
      supportsRedirect: true,
    }));
    const listDirectoryTree = vi.fn(async ({ storage, directoryId }: { storage: { id: string }; directoryId: string }) => {
      return trees.get(`${storage.id}::${directoryId}`) ?? null;
    });

    const ctx = {
      repository: repo,
      resolveDownloadLink: resolveLink,
      listDirectoryTree,
    };

    // 1. PlaybackInfo returns real Container + External Subtitle stream with scoped playback token
    const pb = await handleVirtualEmbyRequest(
      makeReq("POST", "/Items/ep_an_154494_1_1/PlaybackInfo", { token }),
      ctx,
    );
    expect(pb.kind).toBe("json");
    expect(pb.kind === "json" && pb.status).toBe(200);
    const ms =
      pb.kind === "json"
        ? (pb.body as { MediaSources: Array<Record<string, unknown>> }).MediaSources[0]!
        : {};
    expect(ms["Container"]).toBe("mkv");
    expect(ms["DefaultSubtitleStreamIndex"]).toBe(1);
    const streams = ms["MediaStreams"] as Array<Record<string, unknown>>;
    expect(streams).toHaveLength(1);
    expect(streams[0]).toMatchObject({
      Type: "Subtitle",
      Index: 1,
      Codec: "ass",
      Language: "chi",
      DisplayTitle: "简体中文 (ASS)",
      IsExternal: true,
      IsTextSubtitleStream: true,
      DeliveryMethod: "External",
      IsDefault: true,
    });
    const deliveryUrl = String(streams[0]!["DeliveryUrl"]);
    expect(deliveryUrl).toMatch(/^\/Videos\/ep_an_154494_1_1\//);
    expect(deliveryUrl).not.toContain("/emby/");
    expect(deliveryUrl).toContain("/Subtitles/1/0/Stream.ass?api_key=pt_");

    // 2. Single-item GET also carries the external subtitle without breaking list endpoints
    const single = await handleVirtualEmbyRequest(
      makeReq("GET", "/Users/u1/Items/ep_an_154494_1_1", { token }),
      ctx,
    );
    expect(single.kind).toBe("json");
    if (single.kind === "json") {
      expect((single.body as Record<string, unknown>)["HasSubtitles"]).toBe(true);
      expect((single.body as Record<string, unknown>)["Container"]).toBe("mkv");
    }

    // 3. Fetching the returned DeliveryUrl with its item-scoped playback token resolves subtitle-proxy
    const parsed = new URL(`http://local${deliveryUrl}`);
    const subRes = await handleVirtualEmbyRequest(
      {
        method: "GET",
        pathSegments: parsed.pathname.split("/").filter(Boolean),
        query: parsed.searchParams,
        headers: new Headers(),
      },
      ctx,
    );
    expect(subRes.kind).toBe("subtitle-proxy");
    if (subRes.kind === "subtitle-proxy") {
      expect(subRes.fileId).toBe("sub_ep1_chs");
      expect(subRes.ext).toBe("ass");
      expect(subRes.contentType).toBe("text/x-ssa; charset=utf-8");
    }

    // Track-identity + index binding: if a higher-ranked bilingual subtitle is later added
    // (shifting sub_ep1_chs from Index 1 to Index 2), the stale DeliveryUrl (index 1 + sub_ep1_chs)
    // rejects cleanly with 404 instead of silently serving the wrong track or violating index binding.
    trees.set(`${drive115.id}::dir_lycoris_115`, [
      { path: "[Nekomoe][Lycoris][01].mkv", providerFileId: "vid_ep1_115", sizeBytes: 900_000_000 },
      {
        path: "[Nekomoe][Lycoris][01][1080p][JPSC].ass",
        providerFileId: "sub_ep1_bilingual_new",
        sizeBytes: 95_000,
      },
      {
        path: "[Nekomoe][Lycoris][01][1080p][CHS].zh-Hans.ass",
        providerFileId: "sub_ep1_chs",
        sizeBytes: 92_000,
      },
    ]);
    const shiftedRes = await handleVirtualEmbyRequest(
      {
        method: "GET",
        pathSegments: parsed.pathname.split("/").filter(Boolean),
        query: parsed.searchParams,
        headers: new Headers(),
      },
      ctx,
    );
    expect(shiftedRes.kind === "json" && shiftedRes.status).toBe(404);

    // Also works on the shorter /Subtitles/{index}/Stream.ass form (without /0/ or subFileId)
    const msId115 = encodeEmbyMediaSourceId(drive115.id, "vid_ep1_115");
    const shortSubRes = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/ep_an_154494_1_1/${msId115}/Subtitles/1/Stream.ass`, {
        query: { api_key: parsed.searchParams.get("api_key")! },
      }),
      ctx,
    );
    expect(shortSubRes.kind).toBe("subtitle-proxy");

    // 4. Scoped token minted for ep_an_154494_1_1 CANNOT access mov_888's subtitle or malformed non-numeric index
    const msIdQuark = encodeEmbyMediaSourceId(driveQuark.id, "vid_sidu_qk");
    const crossItem = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/mov_888/${msIdQuark}/Subtitles/1/0/Stream.srt`, {
        query: { api_key: parsed.searchParams.get("api_key")! },
      }),
      ctx,
    );
    expect(crossItem.kind === "json" && crossItem.status).toBe(401);

    const nonNumericIndex = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/ep_an_154494_1_1/${msId115}/Subtitles/abc/0/Stream.ass`, {
        query: { api_key: parsed.searchParams.get("api_key")! },
      }),
      ctx,
    );
    expect(nonNumericIndex.kind === "json" && nonNumericIndex.status).toBe(401);

    // 5. Remote mode (allowProxyStreams=false) refuses Quark subtitle requests with 403
    //    while still allowing 115 external subtitle delivery!
    const remoteQuarkSub = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/mov_888/${msIdQuark}/Subtitles/1/0/Stream.srt`, { token }),
      { ...ctx, allowProxyStreams: false },
    );
    expect(remoteQuarkSub.kind === "json" && remoteQuarkSub.status).toBe(403);

    const remote115Sub = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/ep_an_154494_1_1/${msId115}/Subtitles/1/0/Stream.ass`, { token }),
      { ...ctx, allowProxyStreams: false },
    );
    expect(remote115Sub.kind).toBe("subtitle-proxy");

    // 6. Missing subtitle on drive returns 404; tree timeout/null returns 503;
    //    unsupported format/offset returns 406/400; provider errors never leak internals;
    //    failing listDirectoryTree never breaks PlaybackInfo.
    const deletedSub = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/ep_an_154494_1_1/${msId115}/Subtitles/1/0/Stream.ass`, { token }),
      {
        ...ctx,
        resolveDownloadLink: async () => {
          throw new DriveFileNotFoundError("pan115", "sub_ep1_chs", "gone");
        },
      },
    );
    expect(deletedSub.kind === "json" && deletedSub.status).toBe(404);

    const nullTreeSub = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/ep_an_154494_1_1/${msId115}/Subtitles/1/0/Stream.ass`, { token }),
      { ...ctx, listDirectoryTree: async () => null },
    );
    expect(nullTreeSub.kind === "json" && nullTreeSub.status).toBe(503);

    const wrongFmtSub = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/ep_an_154494_1_1/${msId115}/Subtitles/1/0/Stream.vtt`, { token }),
      ctx,
    );
    expect(wrongFmtSub.kind === "json" && wrongFmtSub.status).toBe(406);

    const nonZeroOffsetSub = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/ep_an_154494_1_1/${msId115}/Subtitles/1/5000000/Stream.ass`, { token }),
      ctx,
    );
    expect(nonZeroOffsetSub.kind === "json" && nonZeroOffsetSub.status).toBe(400);

    const leakyErrSub = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/ep_an_154494_1_1/${msId115}/Subtitles/1/0/Stream.ass`, { token }),
      {
        ...ctx,
        resolveDownloadLink: async () => {
          throw new Error("https://secret-signed.cdn.example/token=xyz");
        },
      },
    );
    expect(leakyErrSub.kind === "json" && leakyErrSub.status).toBe(502);
    if (leakyErrSub.kind === "json") {
      expect(JSON.stringify(leakyErrSub.body)).not.toContain("secret-signed");
    }

    const brokenTreePb = await handleVirtualEmbyRequest(
      makeReq("POST", "/Items/ep_an_154494_1_1/PlaybackInfo", { token }),
      {
        ...ctx,
        listDirectoryTree: async () => {
          throw new Error("115 rate limited");
        },
      },
    );
    expect(brokenTreePb.kind === "json" && brokenTreePb.status).toBe(200);
    if (brokenTreePb.kind === "json") {
      const brokenMs = (brokenTreePb.body as { MediaSources: Array<Record<string, unknown>> }).MediaSources[0]!;
      expect(brokenMs["MediaStreams"]).toEqual([]);
    }
  });
});
