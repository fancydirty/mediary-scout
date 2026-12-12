import { describe, expect, it, vi } from "vitest";
import {
  InMemoryWorkflowRepository,
  type ConnectedStorage,
  type EpisodeState,
  type MediaTitle,
  type NotificationEvent,
  type NotificationReport,
  type PersistWorkflowRunSnapshotInput,
  type TrackedSeason,
  type WorkflowKind,
  type WorkflowRepository,
  type WorkflowStatus,
} from "@media-track/workflow";
import { getActivityView } from "./activity-view";

function title(tmdbId: number, name: string): MediaTitle {
  return { id: `t${tmdbId}`, tmdbId, type: "tv", title: name, originalTitle: name, year: 2026, aliases: [], posterPath: `/p${tmdbId}.jpg` };
}
function season(titleId: string, seasonNumber: number): TrackedSeason {
  return {
    id: `${titleId}_s${seasonNumber}`,
    mediaTitleId: titleId,
    seasonNumber,
    status: "active",
    qualityPreference: "4K",
    storageDirectoryId: "d",
    totalEpisodes: 12,
    latestAiredEpisode: 6,
    latestAiredSource: "metadata",
  };
}
function episode(seasonNumber: number, episodeNumber: number, trackedSeasonId = "s"): EpisodeState {
  return {
    trackedSeasonId,
    episodeCode: `S${String(seasonNumber).padStart(2, "0")}E${String(episodeNumber).padStart(2, "0")}`,
    airDate: null,
    title: `Episode ${episodeNumber}`,
    airStatus: "aired",
    obtained: false,
    metadataStatus: "confirmed",
    verifiedFileIds: [],
  };
}
function run(input: {
  id: string;
  tmdbId: number;
  name: string;
  status: WorkflowStatus;
  startedAt: string;
  finishedAt?: string;
  episodes?: EpisodeState[];
  kind?: WorkflowKind;
}): PersistWorkflowRunSnapshotInput {
  const t = title(input.tmdbId, input.name);
  const s = season(t.id, 1);
  return {
    title: t,
    season: s,
    workflowRun: {
      id: input.id,
      kind: input.kind ?? "type2_init",
      status: input.status,
      trackedSeasonId: s.id,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt ?? null,
      auditEvents: [],
    },
    episodes: input.episodes ?? [],
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications:
      input.finishedAt !== undefined
        ? [
            {
              id: `n_${input.id}`,
              workflowRunId: input.id,
              kind: "tracking_initialized",
              title: input.name,
              body: "done",
              createdAt: input.finishedAt,
              report: {
                titleName: input.name,
                seasonLabel: "第 1 季",
                status: "complete",
                lines: [],
                newlyObtained: [],
                realMissing: [],
                posterPath: `/p${input.tmdbId}.jpg`,
                fileCount: 12,
                totalBytes: 12 * 410 * 1024 * 1024,
              },
            },
          ]
        : [],
  };
}

function finishedNotice(report: Partial<NotificationReport>, connectedStorageId = "cs_115"): NotificationEvent {
  return {
    id: "notice",
    workflowRunId: "patrol",
    kind: report.status === "no_coverage" ? "no_coverage" : "episodes_restored",
    title: "追更剧",
    body: "",
    createdAt: "2026-12-08T08:00:00Z",
    connectedStorageId,
    report: { titleName: "追更剧", seasonLabel: "第 1 季", status: "airing", lines: [], newlyObtained: [], realMissing: [], ...report },
  };
}

const viewFor = (notification: NotificationEvent, storages?: Pick<ConnectedStorage, "id" | "provider" | "label">[]) => {
  class Repository extends InMemoryWorkflowRepository {
    override async listNotifications(input?: Parameters<WorkflowRepository["listNotifications"]>[0]) {
      const other = await super.listNotifications(input);
      if (input?.connectedStorageId && input.connectedStorageId !== notification.connectedStorageId) return other;
      return [notification, ...other];
    }
  }
  const repository = new Repository();
  return {
    repository,
    async completed(scope?: { accountId: string; connectedStorageId: string }) {
      for (const storage of storages ?? []) {
        await repository.upsertConnectedStorage({
          ...storage, accountId: "acct_default", providerUid: storage.id, payload: {},
          createdAt: "2026-12-01T00:00:00Z",
        });
      }
      const [item] = (await getActivityView({ repository, ...scope })).recentCompleted;
      return item;
    },
  };
};

describe("getActivityView", () => {
  it("active run over multiple seasons exposes the distinct sorted seasonNumbers", async () => {
    const repo = new InMemoryWorkflowRepository();
    const snap = run({
      id: "r_multi",
      tmdbId: 9,
      name: "Ozark",
      status: "running",
      startedAt: "2026-06-17T00:00:00Z",
      episodes: [episode(1, 1, "t9_s1"), episode(2, 1, "t9_s1"), episode(3, 1, "t9_s1"), episode(4, 1, "t9_s1")],
    });
    await repo.saveWorkflowRunSnapshot(snap);

    const view = await getActivityView({ repository: repo });
    const r = view.active.find((x) => x.runId === "r_multi")!;
    expect(r.seasonNumbers).toEqual([1, 2, 3, 4]);
  });

  it("returns active queued+running runs with queue positions; running carries progress", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.saveWorkflowRunSnapshot(run({ id: "r_run", tmdbId: 1, name: "Running", status: "running", startedAt: "2026-06-17T00:00:00Z" }));
    await repo.saveWorkflowRunSnapshot(run({ id: "r_q1", tmdbId: 2, name: "Queue1", status: "queued", startedAt: "2026-06-17T00:00:01Z" }));
    await repo.saveWorkflowRunSnapshot(run({ id: "r_q2", tmdbId: 3, name: "Queue2", status: "queued", startedAt: "2026-06-17T00:00:02Z" }));
    await repo.updateWorkflowRunProgress("r_run", { activity: "正在转存到网盘…", phase: "transfer", percent: 40, updatedAt: "t" });

    const view = await getActivityView({ repository: repo });

    const running = view.active.find((r) => r.runId === "r_run")!;
    expect(running.status).toBe("running");
    expect(running.progress?.activity).toBe("正在转存到网盘…");
    expect(running.queuePosition).toBeNull();
    const q1 = view.active.find((r) => r.runId === "r_q1")!;
    const q2 = view.active.find((r) => r.runId === "r_q2")!;
    expect(q1.queuePosition).toBe(1);
    expect(q2.queuePosition).toBe(2);
  });

  it("each active run carries its kind: cancelling a replace run is not cancelling an acquisition", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.saveWorkflowRunSnapshot(run({ id: "r_acq", tmdbId: 1, name: "New", status: "queued", startedAt: "2026-06-17T00:00:00Z" }));
    await repo.saveWorkflowRunSnapshot(
      run({ id: "r_swap", tmdbId: 2, name: "Owned", status: "queued", startedAt: "2026-06-17T00:00:01Z", kind: "replace_request" }),
    );

    const view = await getActivityView({ repository: repo });

    expect(view.active.map((r) => [r.runId, r.kind])).toEqual(
      expect.arrayContaining([
        ["r_acq", "type2_init"],
        ["r_swap", "replace_request"],
      ]),
    );
  });

  it("a staging_recovery run is absent from the activity the user sees", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.saveWorkflowRunSnapshot(
      run({ id: "r_hidden", tmdbId: 9, name: "Hidden", status: "running", startedAt: "2026-06-17T00:00:00Z", kind: "staging_recovery" }),
    );
    await repo.saveWorkflowRunSnapshot(
      run({ id: "r_seen", tmdbId: 8, name: "Seen", status: "queued", startedAt: "2026-06-17T00:00:01Z" }),
    );
    const view = await getActivityView({ repository: repo });
    expect(view.active.map((item) => item.runId)).toEqual(["r_seen"]);
    expect(view.recentCompleted.map((item) => item.workflowRunId)).not.toContain("r_hidden");
  });

  it("a replace run reads at the title level: its lock season's episodes say nothing about what it covers", async () => {
    // A request for S02E01 locks the title on its first tracked season; the snapshot
    // holds S01's episodes (two of them missing) — neither the season nor the count is
    // what the run is about.
    const repo = new InMemoryWorkflowRepository();
    await repo.saveWorkflowRunSnapshot(
      run({
        id: "r_swap",
        tmdbId: 2,
        name: "Owned",
        status: "queued",
        startedAt: "2026-06-17T00:00:01Z",
        kind: "replace_request",
        episodes: [episode(1, 1, "t2_s1"), episode(1, 2, "t2_s1")],
      }),
    );

    const [swap] = (await getActivityView({ repository: repo })).active;

    expect(swap).toMatchObject({ kind: "replace_request", seasonNumber: null, seasonNumbers: [], missingCount: 0 });
    const now = "2026-06-17T00:00:01Z";
    const work = { accountId: "acct_default", drive: "", titleKey: "t2" };
    await repo.createUserMessage({ ...work, id: "msg_cue_replace_one", episodeTags: ["S02E01"], body: "private note", now });
    const [target] = (await getActivityView({ repository: repo })).active;
    expect(target).toMatchObject({ requestLabel: "第 2 季第 1 集 · 换源", requestSeason: 2, seasonNumber: null, missingCount: 0 });
    expect(JSON.stringify(target)).not.toContain("private note");
    await repo.createUserMessage({ ...work, id: "msg_cue_replace_more", episodeTags: ["S02E02"], body: "private note", now });
    expect((await getActivityView({ repository: repo })).active[0]?.requestLabel).toBeUndefined();
  });

  it("recentCompleted carries finished runs with runId + size, excluding no-op patrol checks (client scopes by observed runs)", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.saveWorkflowRunSnapshot(run({ id: "r_done", tmdbId: 2, name: "Done", status: "succeeded", startedAt: "2026-06-17T00:01:00Z", finishedAt: "2026-06-17T00:01:30Z" }));

    const view = await getActivityView({ repository: repo });

    const done = view.recentCompleted.find((c) => c.title === "Done")!;
    expect(done.workflowRunId).toBe("r_done");
    expect(done.sizeText).toBe("每集 约 410 MB");
  });

  it("prefers the reported landing drive over the 115 run scope", async () => {
    const { completed } = viewFor(finishedNotice({
      newlyObtained: ["S01E13"], driveLabels: ["夸克网盘", "夸克", "未知标签"],
    }), [{ id: "cs_115", provider: "pan115", label: "夸克" }]);
    expect(await completed()).toMatchObject({ addedRanges: ["E13"], missingRanges: [], driveLabels: ["夸克"] });
  });

  it("recognizes a cross-drive destination written in the runner's full brand-and-nickname format", async () => {
    const { completed } = viewFor(finishedNotice({ newlyObtained: ["S01E13"], driveLabels: ["夸克网盘（客厅）"] }), [
      { id: "cs_115", provider: "pan115", label: "客厅" },
      { id: "cs_quark", provider: "quark", label: "客厅" },
    ]);
    expect(await completed()).toMatchObject({ addedRanges: ["E13"], driveLabels: ["夸克"] });
  });

  it("distinguishes a legacy nickname from the runner's full brand prefix", async () => {
    const storages = [{ id: "cs_quark", provider: "quark", label: "UC（备用）" }];
    for (const [label, brand] of [["UC（备用）", "夸克"], ["UC网盘（备用）", "UC"]] as const) {
      const { completed } = viewFor(finishedNotice({ newlyObtained: ["E13"], driveLabels: [label] }), storages);
      expect(await completed()).toMatchObject({ driveLabels: [brand] });
    }
  });

  it("collapses consecutive episodes and recognizes the destination's nickname across drives", async () => {
    const { completed } = viewFor(finishedNotice({
      newlyObtained: ["S01E29", "S01E28", "E28"], driveLabels: ["客厅收藏云盘"],
    }), [{ id: "cs_115", provider: "pan115", label: null }, { id: "cs_gy", provider: "guangya", label: "客厅收藏云盘" }]);
    expect(await completed()).toMatchObject({ addedRanges: ["E28–E29"], driveLabels: ["光鸭"] });
  });

  it("matches a re-cased legacy nickname only when it resolves to one brand", async () => {
    const notice = finishedNotice({ newlyObtained: ["E10"], driveLabels: ["HOME CLOUD"] });
    const pan115 = { id: "cs_115", provider: "pan115", label: "home cloud 网盘" };
    const guangya = { id: "cs_gy", provider: "guangya", label: "Home Cloud" };
    expect(await viewFor(notice, [guangya, { ...pan115, label: null }]).completed()).toMatchObject({ driveLabels: ["光鸭"] });
    const ambiguous = viewFor({ ...notice, connectedStorageId: "cs_ty" }, [
      guangya, pan115, { id: "cs_ty", provider: "tianyi", label: null },
    ]);
    expect(await ambiguous.completed()).toMatchObject({ driveLabels: ["天翼"] });
  });

  it("resolves exact legacy nicknames before suffix normalization can introduce collisions", async () => {
    const storages = [
      { id: "cs_115", provider: "pan115", label: "Archive网盘" },
      { id: "cs_gy", provider: "guangya", label: "Archive云盘" },
      { id: "cs_quark", provider: "quark", label: "UC云盘" },
    ];
    const { completed } = viewFor(finishedNotice({ newlyObtained: ["E13"], driveLabels: ["Archive云盘", "UC云盘"] }), storages);
    expect(await completed()).toMatchObject({ driveLabels: ["光鸭", "夸克"] });
  });

  it("keeps evidence of a landing even if the run later failed", async () => {
    const { completed } = viewFor(finishedNotice({ status: "failed", newlyObtained: ["E12"], driveLabels: ["123"] }));
    expect(await completed()).toMatchObject({ status: "failed", addedRanges: ["E12"], driveLabels: ["123"] });
  });

  it("falls back to the run drive for landed content with no recognized destination labels", async () => {
    const { completed } = viewFor(finishedNotice({
      newlyObtained: ["S01E10"], driveLabels: ["过时的昵称", "UC云盘"],
    }), [{ id: "cs_115", provider: "pan115", label: null }]);
    expect(await completed()).toMatchObject({ addedRanges: ["E10"], driveLabels: ["115"] });
  });

  it("does not infer a landing from an airing status and run scope alone", async () => {
    const { completed } = viewFor(finishedNotice({ status: "airing" }), [{ id: "cs_115", provider: "pan115", label: null }]);
    expect(await completed()).toMatchObject({ addedRanges: [], missingRanges: [], driveLabels: [] });
  });

  it("shows the missing episode but no drive for a no-coverage run", async () => {
    const { completed } = viewFor(finishedNotice({
      status: "no_coverage", realMissing: ["S01E05"], driveLabels: ["夸克"],
    }), [{ id: "cs_115", provider: "pan115", label: null }]);
    expect(await completed()).toMatchObject({ addedRanges: [], missingRanges: ["E05"], driveLabels: [] });
  });

  it("reconciles legacy stillMissing against new episodes and tracked copies on another drive", async () => {
    const notice = finishedNotice({
      tmdbId: 42, status: "partial", newlyObtained: ["E03"], driveLabels: ["夸克"],
    });
    const { realMissing: _, ...report } = notice.report!;
    const legacyReport = { ...report, stillMissing: ["s1e003", "E04", "S01E05", "S01E06"] };
    const { repository, completed } = viewFor({ ...notice, report: legacyReport as unknown as NotificationReport });
    const done = run({ id: "other_drive", tmdbId: 42, name: "追更别名", status: "succeeded", startedAt: "2026-12-07T00:00:00Z", episodes: [{ ...episode(1, 4, "t42_s1"), obtained: true }] });
    await repository.saveWorkflowRunSnapshot({ ...done, connectedStorageId: "cs_quark" });
    const expected = { addedRanges: ["E03"], missingRanges: ["E05–E06"], driveLabels: ["夸克"] };
    expect(await completed()).toMatchObject(expected);
    expect(await completed({ accountId: "acct_default", connectedStorageId: "cs_115" })).toMatchObject(expected);
  });

  it("does not let another report's additions contaminate the shared set of tracked obtained episodes", async () => {
    const repository = new InMemoryWorkflowRepository();
    await repository.saveWorkflowRunSnapshot(run({
      id: "tracked", tmdbId: 42, name: "追更剧", status: "succeeded", startedAt: "2026-12-07T00:00:00Z",
      episodes: [{ ...episode(1, 4, "t42_s1"), obtained: true }],
    }));
    const { recentCompleted } = await getActivityView({ repository: {
      listTrackedSeasonStates: repository.listTrackedSeasonStates.bind(repository),
      listActiveWorkflowRuns: async () => [],
      listNotifications: async () => [
        finishedNotice({ tmdbId: 42, status: "partial", newlyObtained: ["E05"], realMissing: ["E04", "E05"] }),
        finishedNotice({ tmdbId: 42, status: "no_coverage", realMissing: ["E04", "E05"] }),
      ],
    } });
    expect(recentCompleted.map(({ missingRanges }) => missingRanges)).toEqual([[], ["E05"]]);
  });

  it("uses the episode number for a seasonless legacy gap without suppressing gaps in another explicit season", async () => {
    const { completed } = viewFor(finishedNotice({
      seasonLabel: null, newlyObtained: ["S01E05"], status: "partial", realMissing: ["E05", "S02E05"],
    }));
    expect(await completed()).toMatchObject({ addedRanges: ["S01E05"], missingRanges: ["S02E05"] });
  });

  it("does not treat an arbitrary tracked season as proof that a seasonless legacy gap is resolved", async () => {
    const { repository, completed } = viewFor(finishedNotice({
      tmdbId: 42, seasonLabel: null, status: "partial", realMissing: ["E05"],
    }));
    const snapshot = run({ id: "s2", tmdbId: 42, name: "追更剧", status: "succeeded", startedAt: "2026-12-07T00:00:00Z" });
    await repository.saveWorkflowRunSnapshot({
      ...snapshot, season: season("t42", 2), workflowRun: { ...snapshot.workflowRun, trackedSeasonId: "t42_s2" },
      episodes: [{ ...episode(2, 5, "t42_s2"), obtained: true }],
    });
    expect(await completed()).toMatchObject({ missingRanges: ["E05"] });
  });

  it("does not query every tracked episode when all recent reports already have posters and no gaps", async () => {
    const listTrackedSeasonStates = vi.fn(async () => []);
    const repository = {
      listTrackedSeasonStates,
      listActiveWorkflowRuns: async () => [],
      listNotifications: async () => [finishedNotice({ posterPath: "/poster.jpg", newlyObtained: ["E13"], driveLabels: ["夸克"] })],
    };
    const view = await getActivityView({ repository });
    expect(view.recentCompleted).toMatchObject([{ addedRanges: ["E13"], driveLabels: ["夸克"] }]);
    expect(listTrackedSeasonStates).not.toHaveBeenCalled();
  });

  it("does not hide a legacy report's gap when two distinct titles share its name", async () => {
    const { repository, completed } = viewFor(finishedNotice({ status: "partial", realMissing: ["E05"] }));
    for (const tmdbId of [42, 43]) {
      await repository.saveWorkflowRunSnapshot(run({
        id: `older_${tmdbId}`, tmdbId, name: "追更剧", status: "succeeded", startedAt: "2026-12-07T00:00:00Z",
        episodes: [{ ...episode(1, 5, `t${tmdbId}_s1`), obtained: tmdbId === 42 }],
      }));
    }
    expect(await completed()).toMatchObject({ missingRanges: ["E05"] });
  });

  it("does not invent missing ranges for a complete run or combine different seasons into one range", async () => {
    const { completed } = viewFor(finishedNotice({
      status: "complete", seasonLabel: null, newlyObtained: ["S02E05", "S01E04"], realMissing: ["S01E06"],
    }));
    expect(await completed()).toMatchObject({ addedRanges: ["S01E04", "S02E05"], missingRanges: [] });
  });

  it("limits a scoped activity's poster-only lookup to the originating drive", async () => {
    const { repository, completed } = viewFor(finishedNotice({ posterPath: null }));
    const read = vi.spyOn(repository, "listTrackedSeasonStates");
    const scope = { accountId: "acct_default", connectedStorageId: "cs_115" };
    await completed(scope);
    expect(read).toHaveBeenCalledExactlyOnceWith(scope);
  });

  it("backfills a missing recentCompleted poster from the tracked title (old notifications lack posterPath)", async () => {
    const repo = new InMemoryWorkflowRepository();
    const snap = run({ id: "r_old", tmdbId: 7, name: "OldNoPoster", status: "succeeded", startedAt: "2026-06-17T00:02:00Z", finishedAt: "2026-06-17T00:02:30Z" });
    // Simulate an OLD notification written before reports carried posterPath.
    snap.notifications[0]!.report!.posterPath = null;
    await repo.saveWorkflowRunSnapshot(snap);

    const view = await getActivityView({ repository: repo });

    const done = view.recentCompleted.find((c) => c.title === "OldNoPoster")!;
    expect(done.posterPath).toBe("/p7.jpg"); // backfilled from the still-tracked title
  });

  it("scopes active runs and completed notifications to the requested drive (connectedStorageId)", async () => {
    const repo = new InMemoryWorkflowRepository();
    const onA = run({ id: "r_a", tmdbId: 1, name: "Alpha", status: "running", startedAt: "2026-06-19T00:00:00Z" });
    onA.accountId = "acct_default";
    onA.connectedStorageId = "cs_a";
    const onB = run({ id: "r_b", tmdbId: 2, name: "Beta", status: "running", startedAt: "2026-06-19T00:00:00Z" });
    onB.accountId = "acct_default";
    onB.connectedStorageId = "cs_b";
    await repo.saveWorkflowRunSnapshot(onA);
    await repo.saveWorkflowRunSnapshot(onB);
    for (const [index, id] of ["cs_a", "cs_b"].entries()) {
      await repo.saveWorkflowRunSnapshot({ ...run({
        id: `done_${id}`, tmdbId: index + 3, name: `Done ${id}`, status: "succeeded",
        startedAt: "2026-06-19T00:00:00Z", finishedAt: "2026-06-19T00:00:15Z",
      }), accountId: "acct_default", connectedStorageId: id });
    }

    const viewA = await getActivityView({ repository: repo, accountId: "acct_default", connectedStorageId: "cs_a" });
    expect(viewA.active.map((r) => r.title)).toEqual(["Alpha"]);
    expect(viewA.recentCompleted.map((r) => r.title)).toEqual(["Done cs_a"]);

    const viewB = await getActivityView({ repository: repo, accountId: "acct_default", connectedStorageId: "cs_b" });
    expect(viewB.active.map((r) => r.title)).toEqual(["Beta"]);
    expect(viewB.recentCompleted.map((r) => r.title)).toEqual(["Done cs_b"]);
  });
});
