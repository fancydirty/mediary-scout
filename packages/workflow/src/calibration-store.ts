import type { ConnectedStorage } from "./account-credentials.js";
import {
  isStagingJanitorId,
  type EpisodeCopy,
  type EpisodeState,
  type MediaTitle,
  type TrackedSeason,
} from "./domain.js";
import type { CalibrationUpdate } from "./library-calibration.js";
import {
  UNSCOPED_STORAGE,
  type SyncProjection,
  type SyncProjectionCommit,
  type SyncProjectionRow,
  type TrackedSeasonState,
  type WorkflowRepository,
} from "./repository.js";

const json = <T>(value: unknown): T => (typeof value === "string" ? JSON.parse(value) : (value as T));
const bucket = (season: unknown, drive: unknown) => JSON.stringify([season, drive]);
const optional = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);

/** Read one coherent projection. A scan can span minutes; no DB transaction
 * or lock is held while waiting for the drives. */
export function calibrationInventory(snapshot: SyncProjection, accountId: string) {
  const storages: ConnectedStorage[] = snapshot.connected_storages
    .filter((r) => r.account_id === accountId)
    .map((r) => ({
      id: String(r.id),
      accountId,
      provider: String(r.provider),
      providerUid: String(r.provider_uid),
      label: optional(r.label),
      payload: json(r.payload),
      rootCid: optional(r.root_cid),
      moviesCid: optional(r.movies_cid),
      tvCid: optional(r.tv_cid),
      animeCid: optional(r.anime_cid),
      status: r.status === "active" ? "active" : "frozen",
      frozenReason: optional(r.frozen_reason),
      frozenAt: optional(r.frozen_at),
      createdAt: String(r.created_at),
    }));
  const titles = new Map(snapshot.media_titles.map((r) => [r.id, json<MediaTitle>(r.payload)]));
  const states: TrackedSeasonState[] = [];
  const byDrive = new Map<string, TrackedSeasonState>();
  for (const r of snapshot.tracked_seasons) {
    const title = titles.get(r.media_title_id);
    if (!title || r.account_id !== accountId || isStagingJanitorId(String(r.id))) continue;
    const season = json<TrackedSeason>(r.payload);
    if (season.id !== r.id || title.id !== r.media_title_id) throw new Error("Invalid library identity");
    const state: TrackedSeasonState = {
      accountId,
      title,
      season,
      episodes: [],
      connectedStorageId: r.connected_storage_id === UNSCOPED_STORAGE ? null : String(r.connected_storage_id),
    };
    states.push(state);
    byDrive.set(bucket(r.id, r.connected_storage_id), state);
  }
  for (const r of snapshot.episode_states) {
    byDrive.get(bucket(r.tracked_season_id, r.connected_storage_id))?.episodes.push(json<EpisodeState>(r.payload));
  }
  const copies: EpisodeCopy[] = snapshot.episode_copies
    .filter((r) => byDrive.has(bucket(r.tracked_season_id, r.storage_id)))
    .map((r) => ({
      trackedSeasonId: String(r.tracked_season_id),
      storageId: String(r.storage_id),
      episodeCode: String(r.episode_code),
      fileIds: json<string[]>(r.file_ids),
      fileStatus: r.file_status === "missing_on_drive" ? "missing_on_drive" : "present",
      sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes),
      quality: optional(r.quality),
      recordedAt: String(r.recorded_at),
      verifiedAt: optional(r.verified_at),
      runId: String(r.run_id),
      subtitleFiles: json(r.subtitle_files ?? []),
      bindingSource: r.binding_source as NonNullable<EpisodeCopy["bindingSource"]> | null,
    }));
  return { states, storages, copies };
}

function changesFor(accountId: string, expected: SyncProjection, updates: CalibrationUpdate[]) {
  const changes: Array<SyncProjectionCommit["changes"][number]> = [];
  function put(
    table: "episode_copies" | "tracked_seasons" | "episode_states",
    before: SyncProjectionRow | undefined,
    after: SyncProjectionRow,
  ) {
    changes.push({ table, ...(before && { before }), after });
  }
  for (const { seasonId, storageId, copies, directoryId } of updates) {
    const drive = expected.connected_storages.find(
      (row) => row.id === storageId && row.account_id === accountId && row.status === "active",
    );
    const group = expected.tracked_seasons.filter((r) => r.id === seasonId && r.account_id === accountId);
    const prior = group.find((r) => r.connected_storage_id === storageId);
    const template =
      prior ??
      group.find((r) =>
        expected.connected_storages.some((d) => d.id === r.connected_storage_id && d.status === "active"),
      );
    if (!drive || !template || (!prior && (!directoryId || !copies.length)))
      throw new Error("Invalid calibration scope");
    const season = json<TrackedSeason>(template.payload);
    if (directoryId !== undefined && (!prior || season.storageDirectoryId !== directoryId)) {
      put("tracked_seasons", prior, {
        ...template,
        connected_storage_id: storageId,
        payload: JSON.stringify({
          ...season,
          storageDirectoryId: directoryId,
          directoryEpoch: new Date().toISOString(),
        }),
      });
    }
    // A secondary drive needs a local season bucket so the same physical
    // source is visible to Sync. Never copy another drive's file IDs into it.
    const episodes = expected.episode_states.filter((e) => e.tracked_season_id === seasonId);
    const existing = episodes.filter((e) => e.connected_storage_id === storageId);
    const byCode = new Map(copies.map((c) => [c.episodeCode, c]));
    const codes = new Set([
      ...byCode.keys(),
      ...(!prior
        ? episodes
            .filter((r) => r.connected_storage_id === template.connected_storage_id)
            .map((r) => String(r.episode_code))
        : []),
    ]);
    for (const code of codes) {
      const copy = byCode.get(code);
      const old = existing.find((e) => e.episode_code === code);
      const source = old ?? episodes.find((e) => e.episode_code === code);
      const ep = source ? json<EpisodeState>(source.payload) : null;
      const live = copy?.fileStatus === "present" && copy.fileIds.length > 0;
      if (copy) {
        if (copy.trackedSeasonId !== seasonId || copy.storageId !== storageId || !copy.verifiedAt)
          throw new Error("Invalid copy identity");
        const row = expected.episode_copies.find(
          (r) => r.tracked_season_id === seasonId && r.storage_id === storageId && r.episode_code === code,
        );
        if (
          !row &&
          !episodes.some((e) => e.episode_code === code && json<EpisodeState>(e.payload).obtained) &&
          !(
            code === "S01E01" &&
            season.status === "completed" &&
            expected.media_titles.some(
              (t) => t.id === template.media_title_id && json<MediaTitle>(t.payload).type === "movie",
            )
          )
        ) {
          throw new Error("Untracked episode");
        }
        put("episode_copies", row, {
          tracked_season_id: seasonId,
          episode_code: code,
          storage_id: storageId,
          file_ids: JSON.stringify(copy.fileIds),
          size_bytes: copy.sizeBytes === null ? null : String(copy.sizeBytes),
          quality: copy.quality,
          run_id: copy.runId,
          recorded_at: copy.recordedAt,
          file_status: copy.fileStatus,
          verified_at: copy.verifiedAt,
          subtitle_files: JSON.stringify(copy.subtitleFiles ?? []),
          binding_source: copy.bindingSource ?? null,
        });
      }
      if (!ep) continue;
      const updated = {
        ...ep,
        obtained: Boolean(live || (old && ep.obtained)),
        verifiedFileIds: live ? copy.fileIds : [],
      };
      if (!old || JSON.stringify(updated) !== JSON.stringify(ep)) {
        put("episode_states", old, {
          tracked_season_id: seasonId,
          connected_storage_id: storageId,
          episode_code: code,
          payload: JSON.stringify(updated),
        });
      }
    }
  }
  return changes;
}

// Rebase on unrelated activity (watch progress, a heartbeat or a token refresh).
// Untracking, an acquisition, a new drive owner, or a new file verdict wins over a stale scan.
function observedRows(snapshot: SyncProjection, selected: Set<string>) {
  const source = snapshot.tracked_seasons.filter((s) => selected.has(String(s.id)));
  const titles = new Set(source.map((s) => s.media_title_id));
  return JSON.stringify([
    source,
    snapshot.media_titles
      .filter((t) => titles.has(t.id))
      .map((t) => {
        const m = json<MediaTitle>(t.payload);
        return [t.id, m.tmdbId, m.type, m.title, m.year];
      }),
    snapshot.episode_states.filter((e) => selected.has(String(e.tracked_season_id))),
    snapshot.episode_copies.filter((c) => selected.has(String(c.tracked_season_id))),
    snapshot.connected_storages.map((s) => [
      s.id,
      s.provider,
      s.provider_uid,
      s.account_id,
      s.status,
      s.root_cid,
      s.movies_cid,
      s.tv_cid,
      s.anime_cid,
    ]),
  ]);
}

export async function commitCalibration(input: {
  repo: WorkflowRepository;
  accountId: string;
  observed: SyncProjection;
  updates: CalibrationUpdate[];
  guard: { key: string; value: string };
  canCommit?: (latest: SyncProjection) => Promise<boolean>;
}) {
  const { repo, accountId, updates, observed, guard } = input;
  if (!repo.readSyncProjection || !repo.commitSyncProjection) throw new Error("Library transactions unavailable");
  const selected = new Set(updates.map((x) => x.seasonId));
  const baseline = observedRows(observed, selected);
  for (let attempt = 0; attempt < 3; attempt++) {
    const expected = await repo.readSyncProjection(accountId);
    if (observedRows(expected, selected) !== baseline || (input.canCommit && !(await input.canCommit(expected))))
      return false;
    const changes = changesFor(accountId, expected, updates);
    if (await repo.commitSyncProjection({ accountId, expected, changes, states: [], guard })) return true;
    if ((await repo.getAccountSetting(accountId, guard.key)) !== guard.value) return false;
  }
  return false;
}
