import { MockLanguageModelV3 } from "ai/test";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  DriveFileNotFoundError,
  FakeResourceProvider,
  FakeStorageExecutor,
  InMemoryWorkflowRepository,
  buildEmbyItemId,
  createEpisodeStates,
  encodeEmbyMediaSourceId,
  ensureVirtualEmbyToken,
  episodeCode,
  handleVirtualEmbyRequest,
  loadVirtualEmbyPlayableCounts,
  runScheduledType3Monitoring,
  setVirtualEmbyEnabled,
  type EpisodeCopy,
  type MediaTitle,
  type TrackedSeason,
  type VirtualEmbyContext,
  type VirtualEmbyRequest,
} from "../src/index.js";

const NOW = "2026-12-15T08:00:00.000Z";
const TITLE: MediaTitle = {
  id: "tmdb_tv_352",
  tmdbId: 352,
  type: "tv",
  title: "校准样本剧",
  originalTitle: "Calibration Show",
  year: 2026,
  aliases: [],
};
const tokenArb = fc.stringMatching(/^[a-z0-9]{4,8}$/);
const epArb = fc.integer({ min: 1, max: 6 });

const makeCopy = (
  seasonId: string,
  code: string,
  storageId: string,
  fileIds: string[],
  runId = "run_copy",
): EpisodeCopy => ({
  trackedSeasonId: seasonId,
  episodeCode: code,
  storageId,
  fileIds,
  sizeBytes: 2_000_000_000,
  quality: "4K",
  runId,
  recordedAt: NOW,
  verifiedAt: NOW,
});
const embyReq = (
  method: string,
  path: string,
  token: string,
  query?: Record<string, string>,
): VirtualEmbyRequest => ({
  method,
  pathSegments: path.replace(/^\/+/, "").split("/").filter(Boolean),
  query: new URLSearchParams(query ?? {}),
  headers: new Headers({ "X-Emby-Token": token }),
  origin: "http://localhost:3000",
});
const obtainedOn = async (repo: InMemoryWorkflowRepository, seasonId: string, storageId: string, code: string) =>
  (
    await repo.getTrackedSeasonState(seasonId, { accountId: DEFAULT_ACCOUNT_ID, connectedStorageId: storageId })
  )?.episodes.find((ep) => ep.episodeCode === code)?.obtained;

function playbackSourceIds(res: Awaited<ReturnType<typeof handleVirtualEmbyRequest>>): string[] {
  expect(res).toMatchObject({ kind: "json", status: 200 });
  return res.kind === "json"
    ? (res.body as { MediaSources: Array<{ Id: string }> }).MediaSources.map((s) => s.Id)
    : [];
}

async function seedDrives(
  epNum: number,
  drives: ReadonlyArray<{ id: string; provider: string; verified: string[]; copy?: string[] }>,
) {
  const repo = new InMemoryWorkflowRepository();
  await repo.createAccount({
    id: DEFAULT_ACCOUNT_ID,
    username: "owner",
    passwordHash: "",
    groupId: null,
    isOwner: true,
    createdAt: NOW,
  });
  const season: TrackedSeason = {
    id: `${TITLE.id}_s1`,
    mediaTitleId: TITLE.id,
    seasonNumber: 1,
    status: "active",
    qualityPreference: "4K",
    storageDirectoryId: "dir_0",
    totalEpisodes: epNum,
    latestAiredEpisode: epNum,
    latestAiredSource: "metadata",
  };
  const code = episodeCode(1, epNum);
  const copies: EpisodeCopy[] = [];
  for (const [idx, d] of drives.entries()) {
    await repo.upsertConnectedStorage({
      id: d.id,
      accountId: DEFAULT_ACCOUNT_ID,
      provider: d.provider,
      providerUid: `uid_${d.id}`,
      label: d.id,
      payload: { cookie: "k=v" },
      createdAt: `2026-01-0${idx + 1}T00:00:00.000Z`,
    });
    const episodes = createEpisodeStates({
      trackedSeasonId: season.id,
      seasonNumber: 1,
      totalEpisodes: epNum,
      latestAiredEpisode: epNum,
    }).map((ep) => ({ ...ep, obtained: true, verifiedFileIds: ep.episodeCode === code ? d.verified : [] }));
    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: d.id,
      title: TITLE,
      season: { ...season, storageDirectoryId: `dir_${d.id}` },
      episodes,
      workflowRun: {
        id: `run_${d.id}`,
        kind: "type2_init",
        status: "succeeded",
        trackedSeasonId: season.id,
        startedAt: NOW,
        finishedAt: NOW,
        auditEvents: [],
      },
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    if (d.copy) copies.push(makeCopy(season.id, code, d.id, d.copy, `run_${d.id}`));
  }
  if (copies.length > 0) await repo.upsertEpisodeCopies(copies);
  await setVirtualEmbyEnabled(repo, true);
  return {
    repo,
    token: await ensureVirtualEmbyToken(repo, DEFAULT_ACCOUNT_ID),
    season,
    code,
    itemId: buildEmbyItemId({
      kind: "episode",
      mediaType: "tv",
      tmdbId: TITLE.tmdbId,
      seasonNumber: 1,
      episodeNumber: epNum,
    }),
  };
}

const redirectCtx = (
  repo: InMemoryWorkflowRepository,
  resolved: string[],
  missing?: (storageId: string, fileId: string) => boolean,
): VirtualEmbyContext => ({
  repository: repo,
  now: () => NOW,
  resolveDownloadLink: async ({ storage, fileId }) => {
    resolved.push(`${storage.id}:${fileId}`);
    if (missing?.(storage.id, fileId)) throw new DriveFileNotFoundError(storage.provider, fileId, "deleted");
    return { url: `https://cdn.${storage.id}.example/${fileId}`, headers: {}, supportsRedirect: true };
  },
});

async function expectPatrolSkipsDownload(repo: InMemoryWorkflowRepository) {
  let modelCalled = false;
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      modelCalled = true;
      throw new Error("patrol must not re-download obtained episode");
    },
  });
  const outcomes = await runScheduledType3Monitoring({
    repository: repo,
    resourceProvider: new FakeResourceProvider({ keywordResults: {} }),
    storage: new FakeStorageExecutor(),
    model,
    storageParentDirectoryId: "root",
    now: () => NOW,
  });
  expect(outcomes).toHaveLength(1);
  expect(modelCalled).toBe(false);
}

describe("library availability calibration invariants (3.5.2)", () => {
  it("does not merge stale verifiedFileIds back as a second playback source when explicit inventory holds the right file", async () => {
    await fc.assert(
      fc.asyncProperty(
        epArb,
        tokenArb,
        tokenArb,
        fc.constantFrom("calibrated" as const, "pruned" as const),
        async (epNum, staleTok, liveTok, mode) => {
          const [staleId, liveId] = [`stale_${staleTok}`, `live_${liveTok}`];
          const { repo, token, season, code, itemId } = await seedDrives(epNum, [
            {
              id: "cs_115",
              provider: "pan115",
              verified: mode === "calibrated" ? [staleId] : [staleId, liveId],
              copy: mode === "calibrated" ? [liveId] : [staleId, liveId],
            },
          ]);
          if (mode === "pruned")
            await repo.markEpisodeCopyFileMissing({
              trackedSeasonId: season.id,
              episodeCode: code,
              storageId: "cs_115",
              fileId: staleId,
              verifiedAt: NOW,
            });

          const resolved: string[] = [];
          const ctx = redirectCtx(repo, resolved);
          expect(
            playbackSourceIds(
              await handleVirtualEmbyRequest(embyReq("POST", `/Items/${itemId}/PlaybackInfo`, token), ctx),
            ),
          ).toEqual([encodeEmbyMediaSourceId("cs_115", liveId)]);
          expect(
            await handleVirtualEmbyRequest(
              embyReq("GET", `/Videos/${itemId}/stream`, token, {
                MediaSourceId: encodeEmbyMediaSourceId("cs_115", staleId),
              }),
              ctx,
            ),
          ).toMatchObject({ kind: "redirect", location: `https://cdn.cs_115.example/${liveId}` });
          expect(resolved).toEqual([`cs_115:${liveId}`]);
        },
      ),
      { numRuns: 16 },
    );
  });

  it("a legacy drive with two old editions retains the surviving file on the next playback", async () => {
    await fc.assert(
      fc.asyncProperty(epArb, tokenArb, async (n, id) => {
        const { repo, token, itemId } = await seedDrives(n, [
          { id: "cs_115", provider: "pan115", verified: ["dead_" + id, "kept_" + id] },
        ]);
        const resolved: string[] = [];
        const context = redirectCtx(repo, resolved, (_, fileId) => fileId === "dead_" + id);
        const selected = encodeEmbyMediaSourceId("cs_115", "dead_" + id);
        const stream = () =>
          handleVirtualEmbyRequest(
            embyReq("GET", "/Videos/" + itemId + "/stream", token, { MediaSourceId: selected }),
            context,
          );
        expect((await stream()).kind).toBe("redirect");
        expect((await stream()).kind).toBe("redirect");
        expect(resolved).toEqual(["cs_115:dead_" + id, "cs_115:kept_" + id, "cs_115:kept_" + id]);
      }),
      { numRuns: 8 },
    );
  });

  it("single-drive missing_on_drive tombstone hides playback and keeps historical obtained intact for patrol", async () => {
    await fc.assert(
      fc.asyncProperty(
        epArb,
        tokenArb,
        fc.constantFrom("status" as const, "missing_file" as const),
        async (epNum, oldTok, via) => {
          const oldId = `old_${oldTok}`;
          const { repo, token, season, code, itemId } = await seedDrives(epNum, [
            { id: "cs_115", provider: "pan115", verified: [oldId] },
          ]);
          const siblings = Array.from({ length: epNum - 1 }, (_, i) =>
            makeCopy(season.id, episodeCode(1, i + 1), "cs_115", [`keep_${i + 1}`]),
          );
          if (siblings.length > 0) await repo.upsertEpisodeCopies(siblings);
          if (via === "status")
            await repo.setEpisodeCopyFileStatus({
              trackedSeasonId: season.id,
              episodeCode: code,
              storageId: "cs_115",
              fileStatus: "missing_on_drive",
              verifiedAt: NOW,
            });
          else
            await repo.markEpisodeCopyFileMissing({
              trackedSeasonId: season.id,
              episodeCode: code,
              storageId: "cs_115",
              fileId: oldId,
              verifiedAt: NOW,
            });

          const resolved: string[] = [];
          const ctx = redirectCtx(repo, resolved);
          expect((await loadVirtualEmbyPlayableCounts(repo, DEFAULT_ACCOUNT_ID)).episodes).toBe(epNum - 1);
          expect(
            await handleVirtualEmbyRequest(embyReq("POST", `/Items/${itemId}/PlaybackInfo`, token), ctx),
          ).toMatchObject({ kind: "json", status: 404 });
          expect(
            await handleVirtualEmbyRequest(embyReq("GET", `/Videos/${itemId}/stream`, token), ctx),
          ).toMatchObject({ kind: "json", status: 404 });
          expect(resolved).toEqual([]);
          expect(await obtainedOn(repo, season.id, "cs_115", code)).toBe(true);
          await expectPatrolSkipsDownload(repo);
        },
      ),
      { numRuns: 12 },
    );
  });

  it("single-drive missing_on_drive tombstone with empty copy fileIds does not leak stale verifiedFileIds in ownership", async () => {
    await fc.assert(
      fc.asyncProperty(epArb, tokenArb, async (epNum, oldTok) => {
        const { repo, season, code } = await seedDrives(epNum, [
          { id: "cs_115", provider: "pan115", verified: [`old_${oldTok}`] },
        ]);
        await repo.setEpisodeCopyFileStatus({
          trackedSeasonId: season.id,
          episodeCode: code,
          storageId: "cs_115",
          fileStatus: "missing_on_drive",
          verifiedAt: NOW,
        });

        const ep = (await repo.obtainedEpisodesForSeason(season.id, DEFAULT_ACCOUNT_ID)).find(
          (row) => row.episodeCode === code,
        );
        expect(ep?.obtained).toBe(true);
        expect(ep?.drives).toEqual([
          {
            storageId: "cs_115",
            fileIds: [],
            sizeBytes: null,
            quality: null,
            fileStatus: "missing_on_drive",
            verifiedAt: NOW,
          },
        ]);
      }),
      { numRuns: 12 },
    );
  });

  it("cross-drive failover switches to sibling drive on 404 while preserving historical obtained and patrol skip", async () => {
    await fc.assert(
      fc.asyncProperty(epArb, tokenArb, tokenArb, async (epNum, deadTok, sibTok) => {
        const [deadId, siblingId] = [`dead_${deadTok}`, `sib_${sibTok}`];
        const { repo, token, season, code, itemId } = await seedDrives(epNum, [
          { id: "cs_115", provider: "pan115", verified: [deadId], copy: [deadId] },
          { id: "cs_123", provider: "pan123", verified: [siblingId], copy: [siblingId] },
        ]);
        const ctx = redirectCtx(repo, [], (storageId) => storageId === "cs_115");
        expect(
          await handleVirtualEmbyRequest(embyReq("GET", `/Videos/${itemId}/stream`, token), ctx),
        ).toMatchObject({ kind: "redirect", location: `https://cdn.cs_123.example/${siblingId}` });
        expect(
          playbackSourceIds(
            await handleVirtualEmbyRequest(embyReq("POST", `/Items/${itemId}/PlaybackInfo`, token), ctx),
          ),
        ).toEqual([encodeEmbyMediaSourceId("cs_123", siblingId)]);
        expect(
          (await repo.listEpisodeCopies(season.id)).find((c) => c.episodeCode === code && c.storageId === "cs_115")
            ?.fileStatus,
        ).toBe("missing_on_drive");
        expect(await obtainedOn(repo, season.id, "cs_115", code)).toBe(true);
        await expectPatrolSkipsDownload(repo);
      }),
      { numRuns: 10 },
    );
  });

  it("cross-drive failover on a calibrated primary drive switches to sibling copy instead of stale verifiedFileIds", async () => {
    await fc.assert(
      fc.asyncProperty(epArb, tokenArb, tokenArb, tokenArb, async (epNum, staleTok, liveTok, sibTok) => {
        const [staleId, primaryId, siblingId] = [`stale_${staleTok}`, `live_${liveTok}`, `sib_${sibTok}`];
        const { repo, token, season, code, itemId } = await seedDrives(epNum, [
          { id: "cs_115", provider: "pan115", verified: [staleId], copy: [primaryId] },
          { id: "cs_123", provider: "pan123", verified: [siblingId], copy: [siblingId] },
        ]);
        const attempted: string[] = [];
        const ctx = redirectCtx(
          repo,
          attempted,
          (storageId, fileId) => storageId === "cs_115" && fileId === primaryId,
        );
        expect(
          await handleVirtualEmbyRequest(embyReq("GET", `/Videos/${itemId}/stream`, token), ctx),
        ).toMatchObject({ kind: "redirect", location: `https://cdn.cs_123.example/${siblingId}` });
        expect(attempted).toEqual([`cs_115:${primaryId}`, `cs_123:${siblingId}`]);
        expect(await obtainedOn(repo, season.id, "cs_115", code)).toBe(true);
      }),
      { numRuns: 10 },
    );
  });
});
