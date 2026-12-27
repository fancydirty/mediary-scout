import { describe, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID as accountId } from "./domain.js";
import { planLibraryCalibration } from "./library-calibration.js";
import { DriveFileNotFoundError } from "./ports.js";
import { InMemoryWorkflowRepository } from "./repository.js";
import { encodeEmbyMediaSourceId, ensureVirtualEmbyToken, handleVirtualEmbyRequest, setVirtualEmbyEnabled } from "./virtual-emby.js";

describe("R6.08 host-only missing-file convergence", () => {
  async function setupFixture() {
    const repository = new InMemoryWorkflowRepository();
    await repository.createAccount({
      id: accountId,
      username: "owner",
      passwordHash: "unused",
      groupId: null,
      isOwner: true,
      createdAt: "2026-12-26T00:00:00.000Z",
    });
    await setVirtualEmbyEnabled(repository, true);
    const token = await ensureVirtualEmbyToken(repository, accountId);
    await repository.upsertConnectedStorage({
      id: "cs_tianyi",
      accountId,
      provider: "tianyi",
      providerUid: "ty_u1",
      label: "天翼云盘",
      payload: { accessToken: "at", refreshToken: "rt", sessionKey: "sk" },
      rootCid: "-11",
      moviesCid: "m1",
      tvCid: "t1",
      animeCid: "a1",
      createdAt: "2026-12-26T00:00:00.000Z",
    });
    await repository.saveWorkflowRunSnapshot({
      accountId,
      connectedStorageId: "cs_tianyi",
      title: { id: "t_avengers", tmdbId: 299534, type: "movie", title: "测试片", originalTitle: "Test", aliases: [], year: 2019 },
      season: { id: "s_avengers", mediaTitleId: "t_avengers", seasonNumber: 1, qualityPreference: "high", status: "completed", latestAiredEpisode: 1, totalEpisodes: 1, latestAiredSource: "metadata", storageDirectoryId: "dir_1" },
      workflowRun: { id: "run_1", trackedSeasonId: "s_avengers", kind: "type2_init", status: "succeeded", startedAt: "2026-12-26T00:00:00.000Z", finishedAt: "2026-12-26T00:00:01.000Z", auditEvents: [] },
      episodes: [{ trackedSeasonId: "s_avengers", episodeCode: "MOVIE", title: "MOVIE", airDate: null, airStatus: "aired", metadataStatus: "confirmed", obtained: true, verifiedFileIds: ["524523266676301530"] }],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repository.upsertEpisodeCopies([{
      trackedSeasonId: "s_avengers",
      episodeCode: "MOVIE",
      storageId: "cs_tianyi",
      fileIds: ["524523266676301530"],
      sizeBytes: 1000,
      quality: "4K",
      runId: "run_1",
      recordedAt: "2026-12-26T00:00:01.000Z",
      fileStatus: "present",
    }]);
    return { repository, token };
  }

  it("viewer/standby never writes missing_on_drive when encountering DriveFileNotFoundError", async () => {
    const { repository, token } = await setupFixture();
    const markSpy = vi.spyOn(repository, "markEpisodeCopyFileMissing");
    const onInventoryChanged = vi.fn();

    const res = await handleVirtualEmbyRequest({
      method: "GET",
      headers: new Headers({ "X-Emby-Token": token }),
      pathSegments: ["Videos", "mov_299534", "stream"],
      query: new URLSearchParams(),
      body: null,
    }, {
      repository,
      canMutateInventory: false,
      onInventoryChanged,
      resolveDownloadLink: async () => {
        throw new DriveFileNotFoundError("tianyi", "524523266676301530", "inBlack=true");
      },
    });
    expect(res.kind === "json" && res.status).toBe(404);
    expect(markSpy).not.toHaveBeenCalled();
    expect(onInventoryChanged).not.toHaveBeenCalled();
    const copies = await repository.listEpisodeCopies("s_avengers");
    expect(copies[0]?.fileStatus).not.toBe("missing_on_drive");
  });

  it("host requires non-cached confirmation before marking copy missing and propagates invalidation", async () => {
    const { repository, token } = await setupFixture();
    const markSpy = vi.spyOn(repository, "markEpisodeCopyFileMissing");
    const onInventoryChanged = vi.fn();

    // Unconfirmed fresh probe (e.g. transient recovery) leaves copy present AND retries to return the recovered link.
    let resolveCalls = 0;
    const recoveredRes = await handleVirtualEmbyRequest({
      method: "GET",
      headers: new Headers({ "X-Emby-Token": token }),
      pathSegments: ["Videos", "mov_299534", "stream"],
      query: new URLSearchParams(),
      body: null,
    }, {
      repository,
      canMutateInventory: true,
      confirmFileMissing: async () => false,
      onInventoryChanged,
      resolveDownloadLink: async () => {
        resolveCalls += 1;
        if (resolveCalls === 1) {
          throw new DriveFileNotFoundError("tianyi", "524523266676301530", "inBlack=true");
        }
        return { url: "https://cdn.example.org/recovered.mkv", headers: {}, supportsRedirect: true };
      },
    });
    expect(recoveredRes).toMatchObject({ kind: "redirect", status: 302, location: "https://cdn.example.org/recovered.mkv" });
    expect(resolveCalls).toBe(2);
    expect(markSpy).not.toHaveBeenCalled();
    expect(onInventoryChanged).not.toHaveBeenCalled();

    // Upstream error during confirmation returns 502 and never marks missing.
    const uncertainRes = await handleVirtualEmbyRequest({
      method: "GET",
      headers: new Headers({ "X-Emby-Token": token }),
      pathSegments: ["Videos", "mov_299534", "stream"],
      query: new URLSearchParams(),
      body: null,
    }, {
      repository,
      canMutateInventory: true,
      confirmFileMissing: async () => { throw new Error("upstream 502"); },
      onInventoryChanged,
      resolveDownloadLink: async () => {
        throw new DriveFileNotFoundError("tianyi", "524523266676301530", "inBlack=true");
      },
    });
    expect(uncertainRes).toMatchObject({ kind: "json", status: 502 });
    expect(markSpy).not.toHaveBeenCalled();
    expect(onInventoryChanged).not.toHaveBeenCalled();

    // Confirmed fresh upstream blacklist error prunes ONLY the bad fileId and notifies sync.
    await handleVirtualEmbyRequest({
      method: "GET",
      headers: new Headers({ "X-Emby-Token": token }),
      pathSegments: ["Videos", "mov_299534", "stream"],
      query: new URLSearchParams(),
      body: null,
    }, {
      repository,
      canMutateInventory: true,
      confirmFileMissing: async () => true,
      onInventoryChanged,
      resolveDownloadLink: async () => {
        throw new DriveFileNotFoundError("tianyi", "524523266676301530", "inBlack=true");
      },
    });
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(onInventoryChanged).toHaveBeenCalledWith(accountId);
    const copies = await repository.listEpisodeCopies("s_avengers");
    expect(copies[0]?.fileStatus).toBe("missing_on_drive");
    expect(copies[0]?.fileIds).toEqual(["524523266676301530"]);

    // Repeating on an already-missing copy returns false from markEpisodeCopyFileMissing and skips onInventoryChanged.
    onInventoryChanged.mockClear();
    const changed = await repository.markEpisodeCopyFileMissing({
      trackedSeasonId: "s_avengers",
      episodeCode: "MOVIE",
      storageId: "cs_tianyi",
      fileId: "524523266676301530",
      verifiedAt: "2026-12-26T12:00:00.000Z",
    });
    expect(changed).toBe(false);
    expect(onInventoryChanged).not.toHaveBeenCalled();
  });

  it("B6: rotates download-eligibility probe for directory-visible Tianyi files and requires two authoritative missing verdicts", async () => {
    const { repository } = await setupFixture();
    const storages = await repository.listConnectedStorages(accountId);
    const states = await repository.listTrackedSeasonStates({ accountId, connectedStorageId: null });
    const copies = await repository.listEpisodeCopies("s_avengers");
    const makeReader = (probeResults: Array<"present" | "missing" | "unknown">) => {
      const calls: string[] = [];
      return {
        calls,
        reader: {
          listChildDirectories: async (parentId: string) =>
            parentId === "m1" ? [{ id: "dir_1", name: "测试片 (2019) {tmdb-299534}", parentId: "m1" }] : [],
          listTree: async () => [
            { path: "测试片.mkv", name: "测试片.mkv", sizeBytes: 1000, providerFileId: "524523266676301530" },
          ],
          probeInventoryFile: async ({ fileId }: { fileId: string }) => {
            calls.push(fileId);
            return probeResults.shift() ?? "unknown";
          },
        },
      };
    };

    // Single missing followed by unknown/present must NOT retire the visible Tianyi copy.
    const single = makeReader(["missing", "unknown"]);
    const res1 = await planLibraryCalibration({
      accountId, states, storages, copies,
      visibleProbeLimitPerDrive: 1,
      createReader: () => single.reader,
      now: "2026-12-26T12:00:00.000Z",
    });
    expect(single.calls).toEqual(["524523266676301530", "524523266676301530"]);
    expect(res1.updates.flatMap((u) => u.copies).some((c) => c.fileStatus === "missing_on_drive")).toBe(false);

    // Two authoritative missing verdicts converge the visible blacklisted Tianyi file to missing_on_drive.
    const twice = makeReader(["missing", "missing"]);
    const res2 = await planLibraryCalibration({
      accountId, states, storages, copies,
      visibleProbeLimitPerDrive: 1,
      createReader: () => twice.reader,
      now: "2026-12-26T12:05:00.000Z",
    });
    expect(twice.calls).toEqual(["524523266676301530", "524523266676301530"]);
    expect(res2.updates.flatMap((u) => u.copies)[0]).toMatchObject({
      storageId: "cs_tianyi",
      fileStatus: "missing_on_drive",
    });
  });

  it("B7: strictSource=1 locks playback to the requested edition and never silently falls back to another drive", async () => {
    const { repository, token } = await setupFixture();
    await repository.upsertConnectedStorage({
      id: "cs_115",
      accountId,
      provider: "pan115",
      providerUid: "115_u1",
      label: "115 网盘",
      payload: { cookie: "UID=1" },
      rootCid: "0",
      moviesCid: "m2",
      tvCid: "t2",
      animeCid: "a2",
      createdAt: "2026-12-26T00:00:00.000Z",
    });
    await repository.upsertEpisodeCopies([{
      trackedSeasonId: "s_avengers",
      episodeCode: "MOVIE",
      storageId: "cs_115",
      fileIds: ["115_healthy_fid"],
      sizeBytes: 2000,
      quality: "4K",
      runId: "run_115",
      recordedAt: "2026-12-26T00:00:02.000Z",
      fileStatus: "present",
    }]);
    const badTianyiMs = encodeEmbyMediaSourceId("cs_tianyi", "524523266676301530");
    const resolveDownloadLink = vi.fn(async ({ storage }: { storage: { id: string } }) => {
      if (storage.id === "cs_tianyi") {
        throw new DriveFileNotFoundError("tianyi", "524523266676301530", "inBlack=true");
      }
      return { url: "https://cdn.115cdn.net/healthy.mkv", headers: {}, supportsRedirect: true };
    });

    // Strict explicit edition MUST fail on bad Tianyi copy and never touch 115.
    const strictRes = await handleVirtualEmbyRequest({
      method: "GET",
      headers: new Headers({ "X-Emby-Token": token }),
      pathSegments: ["Videos", "mov_299534", "stream"],
      query: new URLSearchParams({ MediaSourceId: badTianyiMs, strictSource: "1" }),
      body: null,
    }, {
      repository,
      canMutateInventory: false,
      resolveDownloadLink,
    });
    expect(strictRes).toMatchObject({ kind: "json", status: 404 });
    expect(resolveDownloadLink).toHaveBeenCalledTimes(1);
    expect(resolveDownloadLink.mock.calls[0]?.[0].storage.id).toBe("cs_tianyi");

    // Default play (no strictSource=1) keeps automatic failover to healthy 115.
    resolveDownloadLink.mockClear();
    const defaultRes = await handleVirtualEmbyRequest({
      method: "GET",
      headers: new Headers({ "X-Emby-Token": token }),
      pathSegments: ["Videos", "mov_299534", "stream"],
      query: new URLSearchParams({ MediaSourceId: badTianyiMs }),
      body: null,
    }, {
      repository,
      canMutateInventory: false,
      resolveDownloadLink,
    });
    expect(defaultRes).toMatchObject({ kind: "redirect", status: 302, location: "https://cdn.115cdn.net/healthy.mkv" });
    expect(resolveDownloadLink).toHaveBeenCalledTimes(2);
  });
});
