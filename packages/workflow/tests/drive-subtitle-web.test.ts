import { describe, expect, it } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  DriveFileNotFoundError,
  InMemoryWorkflowRepository,
  decodeDriveSubtitleId,
  encodeDriveSubtitleId,
  resolveDriveSubtitleForWebPlayer,
  type VirtualEmbyContext,
} from "../src/index.js";

describe("drive-subtitle-web — dsub_ codec & resolveDriveSubtitleForWebPlayer ownership (§2.5.2, §2.9)", () => {
  it("encodes and decodes dsub_ IDs preserving 18-digit int64 string IDs and rejecting malformed tokens", () => {
    const raw = {
      v: 1 as const,
      i: "ep_an_14223_1_1",
      s: "cs_115_main",
      m: "184467440737095518",
      f: "184467440737095519",
    };
    const encoded = encodeDriveSubtitleId(raw);
    expect(encoded.startsWith("dsub_")).toBe(true);
    expect(decodeDriveSubtitleId(encoded)).toEqual(raw);

    expect(decodeDriveSubtitleId("dsub_short")).toBeNull();
    expect(decodeDriveSubtitleId("lsub_0123456789abcdef01234567")).toBeNull();
    expect(
      decodeDriveSubtitleId(
        `dsub_${Buffer.from(JSON.stringify({ v: 2, i: "mov_1", s: "cs", m: "1", f: "2" })).toString("base64url")}`,
      ),
    ).toBeNull();
    expect(
      decodeDriveSubtitleId(
        `dsub_${Buffer.from(JSON.stringify({ v: 1, i: "mov_1", s: "cs", m: 12345, f: "2" })).toString("base64url")}`,
      ),
    ).toBeNull();
  });

  it.each(["pan115", "pikpak"])("%s verifies item/account/copy ownership, live-tree fallback, missing-file 404, and remote proxy-only 403", async provider => {
    const storageId = "cs_" + provider;
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertConnectedStorage({
      id: storageId,
      accountId: DEFAULT_ACCOUNT_ID,
      provider,
      providerUid: "user",
      label: provider === "pikpak" ? "PikPak 网盘" : "115网盘",
      payload: provider === "pikpak" ? { accessToken: "test", refreshToken: "refresh" } : { cookie: "UID=1" },
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    await repo.upsertConnectedStorage({
      id: "cs_uc",
      accountId: DEFAULT_ACCOUNT_ID,
      provider: "uc",
      providerUid: "uuc",
      label: "UC网盘",
      payload: { cookie: "__pus=1" },
      createdAt: "2026-12-01T00:00:00.000Z",
    });

    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: storageId,
      title: {
        id: "tmdb_anime_14223",
        tmdbId: 14223,
        type: "anime",
        title: "机动战士高达00",
        originalTitle: "機動戦士ガンダム00",
        year: 2007,
        aliases: [],
      },
      season: {
        id: "tmdb_anime_14223_s1",
        mediaTitleId: "tmdb_anime_14223",
        seasonNumber: 1,
        status: "completed",
        qualityPreference: "1080p",
        storageDirectoryId: "dir_g00",
        totalEpisodes: 2,
        latestAiredEpisode: 2,
        latestAiredSource: "metadata",
      },
      workflowRun: {
        id: "r1",
        kind: "type1_package_init",
        status: "succeeded",
        trackedSeasonId: "tmdb_anime_14223_s1",
        startedAt: "2026-12-01T00:00:00.000Z",
        finishedAt: "2026-12-01T00:01:00.000Z",
        auditEvents: [],
      },
      episodes: [
        {
          trackedSeasonId: "tmdb_anime_14223_s1",
          episodeCode: "S01E01",
          title: "第1集",
          airDate: "2007-10-06",
          airStatus: "aired",
          obtained: true,
          metadataStatus: "confirmed",
          verifiedFileIds: ["180000000000000001"],
        },
        {
          trackedSeasonId: "tmdb_anime_14223_s1",
          episodeCode: "S01E02",
          title: "第2集",
          airDate: "2007-10-13",
          airStatus: "aired",
          obtained: true,
          metadataStatus: "confirmed",
          verifiedFileIds: ["180000000000000002"],
        },
      ],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    await repo.upsertEpisodeCopies([
      {
        trackedSeasonId: "tmdb_anime_14223_s1",
        episodeCode: "S01E01",
        storageId,
        fileIds: ["180000000000000001"],
        sizeBytes: 1_200_000_000,
        quality: "1080p",
        runId: "r1",
        recordedAt: "2026-12-01T00:00:00.000Z",
        bindingSource: "agent",
        subtitleFiles: [{ fileId: "180000000000000011", name: "g00_01.sc.ass", sizeBytes: 85_000 }],
      },
      // S01E02 is a legacy copy without bound `subtitleFiles` + a UC sibling copy
      {
        trackedSeasonId: "tmdb_anime_14223_s1",
        episodeCode: "S01E02",
        storageId,
        fileIds: ["180000000000000002"],
        sizeBytes: 1_200_000_000,
        quality: "1080p",
        runId: "r1",
        recordedAt: "2026-12-01T00:00:00.000Z",
        bindingSource: "legacy",
      },
      {
        trackedSeasonId: "tmdb_anime_14223_s1",
        episodeCode: "S01E02",
        storageId: "cs_uc",
        fileIds: ["uc_vid_02"],
        sizeBytes: 1_100_000_000,
        quality: "1080p",
        runId: "r1",
        recordedAt: "2026-12-01T00:00:00.000Z",
        bindingSource: "agent",
        subtitleFiles: [{ fileId: "uc_sub_02", name: "g00_02.chs.srt", sizeBytes: 50_000 }],
      },
    ]);

    let failNotFound = false;
    const ctx: VirtualEmbyContext = {
      repository: repo,
      resolveDownloadLink: async ({ storage, fileId }) => {
        if (failNotFound) throw new DriveFileNotFoundError(storage.provider, fileId, "gone");
        return {
          url: `https://cdn.example/${storage.id}/${fileId}`,
          headers: {},
          supportsRedirect: storage.provider === provider,
        };
      },
      listDirectoryTree: async () => [
        { path: "Gundam00.S01E02.mkv", providerFileId: "180000000000000002", sizeBytes: 1_200_000_000 },
        { path: "Gundam00.S01E02.chs.srt", providerFileId: "180000000000000022", sizeBytes: 60_000 },
      ],
    };

    // 1. Bound subtitle resolves without needing directory tree match
    const boundOk = await resolveDriveSubtitleForWebPlayer({
      accountId: DEFAULT_ACCOUNT_ID,
      itemId: "ep_an_14223_1_1",
      storageId,
      videoFileId: "180000000000000001",
      subFileId: "180000000000000011",
      ctx,
      allowProxyStreams: false,
    });
    expect(boundOk).toMatchObject({ ok: true, fileName: "g00_01.sc.ass", ext: "ass" });

    // 2. Legacy unbound copy resolves subtitle via live directory discovery
    const liveOk = await resolveDriveSubtitleForWebPlayer({
      accountId: DEFAULT_ACCOUNT_ID,
      itemId: "ep_an_14223_1_2",
      storageId,
      videoFileId: "180000000000000002",
      subFileId: "180000000000000022",
      ctx,
      allowProxyStreams: true,
    });
    expect(liveOk).toMatchObject({ ok: true, fileName: "Gundam00.S01E02.chs.srt", ext: "srt" });

    // 3. Ownership rejections -> 404 (other account, wrong copy, or unrelated fileId)
    expect(
      await resolveDriveSubtitleForWebPlayer({
        accountId: "acct_intruder",
        itemId: "ep_an_14223_1_1",
        storageId,
        videoFileId: "180000000000000001",
        subFileId: "180000000000000011",
        ctx,
        allowProxyStreams: true,
      }),
    ).toMatchObject({ ok: false, status: 404 });

    expect(
      await resolveDriveSubtitleForWebPlayer({
        accountId: DEFAULT_ACCOUNT_ID,
        itemId: "ep_an_14223_1_1",
        storageId,
        videoFileId: "180000000000000001",
        subFileId: "180000000000000022", // belongs to E02, NOT E01!
        ctx,
        allowProxyStreams: true,
      }),
    ).toMatchObject({ ok: false, status: 404 });

    // 4. Proxy-only UC drive: 403 remotely (`allowProxyStreams: false`), 200 on LAN (`allowProxyStreams: true`)
    expect(
      await resolveDriveSubtitleForWebPlayer({
        accountId: DEFAULT_ACCOUNT_ID,
        itemId: "ep_an_14223_1_2",
        storageId: "cs_uc",
        videoFileId: "uc_vid_02",
        subFileId: "uc_sub_02",
        ctx,
        allowProxyStreams: false,
      }),
    ).toMatchObject({ ok: false, status: 403 });

    expect(
      await resolveDriveSubtitleForWebPlayer({
        accountId: DEFAULT_ACCOUNT_ID,
        itemId: "ep_an_14223_1_2",
        storageId: "cs_uc",
        videoFileId: "uc_vid_02",
        subFileId: "uc_sub_02",
        ctx,
        allowProxyStreams: true,
      }),
    ).toMatchObject({ ok: true, fileName: "g00_02.chs.srt", ext: "srt" });

    // 5. Deleted file on drive -> 404
    failNotFound = true;
    expect(
      await resolveDriveSubtitleForWebPlayer({
        accountId: DEFAULT_ACCOUNT_ID,
        itemId: "ep_an_14223_1_1",
        storageId,
        videoFileId: "180000000000000001",
        subFileId: "180000000000000011",
        ctx,
        allowProxyStreams: true,
      }),
    ).toMatchObject({ ok: false, status: 404 });
  });
});
