import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID as accountId, movieAnchorSeason, createEpisodeStates } from "@media-track/workflow";
import { CopyCheckSender, copyLogicalKey, openSyncRecord } from "@media-track/workflow/sync";
import { managedFixture } from "./test-worker";

const { probe } = vi.hoisted(() => ({ probe: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../workflow-runtime", async load => ({
  ...await load<typeof import("../workflow-runtime")>(), createPlaybackExecutorForStorage: () => ({ probeInventoryFile: probe }),
}));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

it.each(["missing", "unknown", "present", "offline"])("only the current host can confirm a multipart loss (%s)", async verdict => {
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  const test = await managedFixture();
  try {
    const home = test.device("nas");
    const at = new Date(test.f.clock.now).toISOString();
    const title = { id: "tmdb_movie_299534", tmdbId: 299534, type: "movie" as const, title: "复联4",
      originalTitle: "Endgame", year: 2019, aliases: [] };
    const season = movieAnchorSeason({ titleId: title.id, qualityPreference: "4K", storageDirectoryId: "movie-dir" });
    const ids = ["part-1", "part-2"];
    const copy = { trackedSeasonId: season.id, storageId: "drive", episodeCode: "S01E01",
      fileIds: ids, bindingSource: "agent" as const, sizeBytes: 8000000000, quality: "4K", runId: "first", recordedAt: at };
    await home.local.upsertConnectedStorage({ id: "drive", provider: "pan115", providerUid: "one", accountId,
      createdAt: at, payload: { cookie: "UID=1" } });
    await home.local.saveWorkflowRunSnapshot({ accountId, connectedStorageId: "drive", title, season,
      workflowRun: { id: "first", kind: "movie_init", status: "succeeded", auditEvents: [], trackedSeasonId: season.id,
        startedAt: at, finishedAt: at },
      episodes: createEpisodeStates({ ...season, trackedSeasonId: season.id }).map(ep => ({ ...ep, obtained: true, verifiedFileIds: ids })),
      resourceSnapshots: [], transferAttempts: [], decisions: [], notifications: [] });
    await home.local.upsertEpisodeCopies!([copy]);
    await home.start({ drive: "synced" });
    const { client } = await test.f.app("mobile");
    const guest = await client.redeem((await home.s.action({ op: "quick" })).quick!.ticket);
    const sender = new CopyCheckSender();
    const target = { copyKey: copyLogicalKey("movie", title.tmdbId, 1, "115:one", "S01E01"), fileId: ids[1]! };
    probe.mockImplementation(async ({ fileId }: { fileId: string }) => {
      if (fileId === ids[0]) return "present";
      if (verdict === "offline") throw new Error("offline");
      return verdict;
    });
    expect(await sender.send(guest, client.data(guest), target, test.f.clock.now, () => {})).toBe(true);
    const [mounted] = await home.repo.listTrackedSeasonStates(accountId);
    expect(mounted?.title.tmdbId).toBe(title.tmdbId);
    const current = async () => (await home.repo.listEpisodeCopies!(mounted!.season.id))[0]!;
    expect((await current()).fileStatus).not.toBe("missing_on_drive");
    await home.s.action({ op: "sync" });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    if (verdict === "missing") await vi.waitFor(async () => expect((await current()).fileStatus).toBe("missing_on_drive"));
    else expect((await current()).fileStatus).not.toBe("missing_on_drive");
    expect((await current()).fileIds).toEqual(ids);
    await home.s.action({ op: "sync" });
    expect(probe).toHaveBeenCalledTimes(2);
    const page = await client.data(guest).changes();
    const remote = await openSyncRecord(guest.keys, page.changes.find(c => c.coll === "copy")!);
    expect(remote.payload).toMatchObject({ fileIds: ids, fileStatus: verdict === "missing" ? "missing_on_drive" : "present" });
  } finally { await test.close(); }
});
