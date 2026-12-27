import { airDateParts, todayInShanghai } from "./episode-airing.js";
import { normalizeScope, type WorkflowScope } from "./workflow-scope.js";
import {
  DEFAULT_ACCOUNT_ID,
  compareEpisodeCodes,
  episodePartsFromCode,
  ownershipFileIds,
  reconcileEpisodeAiring,
  type AirStatus,
  type CrossDriveEpisodeOwnership,
  type EpisodeState,
  type EpisodeCopy,
  type MetadataStatus,
} from "./domain.js";
import type { TrackedSeasonState, WorkflowRepository } from "./repository.js";

export async function loadEpisodeCopies(repository: WorkflowRepository, seasonIds: readonly string[]) {
  const ids = [...new Set(seasonIds)];
  if (ids.length === 0) return [];
  if (repository.listEpisodeCopiesForSeasons) return repository.listEpisodeCopiesForSeasons(ids);
  const list = repository.listEpisodeCopies?.bind(repository);
  return list ? (await Promise.all(ids.map(list))).flat() : [];
}

/** Inventory for one title within the supplied drive scope. Historical
 * acquisition still protects an unindexed episode from duplicate downloads,
 * but cannot override a confirmed loss of its last physical copy. */
export function currentEpisodeCodes(states: readonly TrackedSeasonState[], copies: readonly EpisodeCopy[]) {
  const buckets = new Set(states.map(s => JSON.stringify([s.season.id, s.connectedStorageId])));
  const unavailable = new Set<string>();
  const present = new Set<string>();
  const missing = new Set<string>();
  const key = (id: string | null, code: string) => JSON.stringify([id, code]);
  for (const copy of copies) {
    if (!buckets.has(JSON.stringify([copy.trackedSeasonId, copy.storageId]))) continue;
    if (copy.fileStatus === "missing_on_drive") {
      unavailable.add(key(copy.storageId, copy.episodeCode));
      missing.add(copy.episodeCode);
    } else if (copy.fileIds.some(Boolean)) {
      present.add(copy.episodeCode);
    }
  }
  for (const state of states) {
    for (const ep of state.episodes) {
      if (!ep.obtained || unavailable.has(key(state.connectedStorageId, ep.episodeCode))) continue;
      if (!missing.has(ep.episodeCode) || ep.verifiedFileIds.some(Boolean)) present.add(ep.episodeCode);
    }
  }
  return present;
}

export type EpisodeDisplayState = "obtained" | "provider_ahead" | "missing_aired" | "unaired" | "unknown";

export interface EpisodeStatusCell {
  episodeCode: string;
  title?: string;
  airDate?: string | null;
  airStatus: AirStatus;
  obtained: boolean;
  metadataStatus: MetadataStatus;
  verifiedFileCount: number;
  displayState: EpisodeDisplayState;
  /** Connected drives holding a copy of this episode (populated when reading cross-drive union). */
  drives?: CrossDriveEpisodeOwnership["drives"];
}

export interface TrackedSeasonStatusView {
  titleId: string;
  title: string;
  trackedSeasonId: string;
  seasonNumber: number;
  totalEpisodes: number;
  latestAiredEpisode: number;
  obtainedEpisodes: string[];
  missingAiredEpisodes: string[];
  providerAheadEpisodes: string[];
  obtainedCount: number;
  missingAiredCount: number;
  episodes: EpisodeStatusCell[];
}

export async function getTrackedSeasonStatusView(input: {
  repository: WorkflowRepository;
  trackedSeasonId: string;
  /** Legacy account-only scope (no drive filter). Prefer `scope`. */
  accountId?: string;
  /** Full (account, drive) scope — deliberately NOT `ScopeArg`, so a bare
   *  accountId string cannot be passed here and silently drop the drive filter.
   *  The same season can be tracked on several drives with different episode
   *  states. Unpinned reads use the highest latestAiredEpisode as the base
   *  and union ownership. Workspace reads must pass connectedStorageId. */
  scope?: WorkflowScope;
}): Promise<TrackedSeasonStatusView | null> {
  const state = await input.repository.getTrackedSeasonState(
    input.trackedSeasonId,
    input.scope ?? input.accountId,
  );
  if (!state) {
    return null;
  }

  const normalized = normalizeScope(input.scope ?? input.accountId);
  const season = state.maxTotalEpisodes ? { ...state.season, totalEpisodes: state.maxTotalEpisodes } : state.season;
  const movie = state.title.type === "movie";
  const inSeason = (code: string) => movie ? code === "MOVIE" || code === "S01E01"
    : Number(/^S(\d{2,})E\d{2,}$/.exec(code)?.[1]) === season.seasonNumber;
  let episodes = state.episodes.filter(ep => inSeason(ep.episodeCode));
  const driveMap = new Map<string, CrossDriveEpisodeOwnership["drives"]>();

  // When no specific drive is pinned (`connectedStorageId === null`), compute the
  // cross-drive union across all drives of the account so an episode obtained on
  // any connected drive counts as obtained and carries its drive ownership list.
  if (normalized.connectedStorageId === null && input.repository.obtainedEpisodesForSeason) {
    const union = await input.repository.obtainedEpisodesForSeason(
      input.trackedSeasonId,
      normalized.accountId ?? DEFAULT_ACCOUNT_ID,
    );
    const byCode = new Map(episodes.map(ep => [ep.episodeCode, { ...ep }]));
    for (const row of union) {
      const code = row.episodeCode;
      if (!inSeason(code)) continue;
      driveMap.set(code, row.drives);
      const existing = byCode.get(code);
      const schedule = row.schedule;
      if (existing) {
        if (!movie && schedule?.airDate && !airDateParts(existing.airDate)) {
          existing.airDate = schedule.airDate;
          const { episodeNumber } = episodePartsFromCode(code);
          if (schedule.title && (!existing.title?.trim() || existing.title === code || existing.title === `Episode ${episodeNumber}`)) {
            existing.title = schedule.title;
          }
        }
        if (row.obtained) existing.obtained = true;
      } else if (row.obtained || (schedule && !movie)) {
        byCode.set(code, {
          trackedSeasonId: input.trackedSeasonId,
          episodeCode: code,
          airDate: schedule?.airDate ?? null,
          title: schedule?.title || row.episodeCode,
          airStatus: "unknown",
          obtained: row.obtained,
          metadataStatus: row.metadataStatus,
          verifiedFileIds: row.drives.flatMap((d) => d.fileIds),
        });
      }
    }
    episodes = [...byCode.values()];
  } else if (normalized.connectedStorageId !== null) {
    const copies = input.repository.listEpisodeCopies
      ? await input.repository.listEpisodeCopies(input.trackedSeasonId)
      : [];
    const copyByCode = new Map(
      copies
        .filter((c) => c.storageId === normalized.connectedStorageId)
        .map((c) => [c.episodeCode, c]),
    );
    for (const ep of episodes) {
      if (ep.obtained) {
        const copy = copyByCode.get(ep.episodeCode);
        driveMap.set(ep.episodeCode, [
          {
            storageId: normalized.connectedStorageId,
            fileIds: ownershipFileIds(copy, ep),
            sizeBytes: copy?.sizeBytes ?? null,
            quality: copy?.quality ?? null,
            ...(copy?.fileStatus ? { fileStatus: copy.fileStatus } : {}),
            ...(copy?.verifiedAt ? { verifiedAt: copy.verifiedAt } : {}),
          },
        ]);
      }
    }
  }

  // Resolve physical copies by their original codes before folding the two
  // movie anchors. A file ID is unique only within a single drive.
  if (movie && episodes.length) {
    const anchor = episodes.find(ep => ep.obtained) ?? episodes[0]!;
    const byDrive = new Map<string, CrossDriveEpisodeOwnership["drives"][number]>();
    for (const drives of driveMap.values()) {
      for (const drive of drives) {
        const prior = byDrive.get(drive.storageId);
        if (prior && prior.fileStatus !== "missing_on_drive" && drive.fileStatus === "missing_on_drive") continue;
        const files = prior?.fileStatus === "missing_on_drive" && drive.fileStatus !== "missing_on_drive"
          ? drive.fileIds : [...(prior?.fileIds ?? []), ...drive.fileIds];
        byDrive.set(drive.storageId, { ...drive, fileIds: [...new Set(files)] });
      }
    }
    driveMap.set("MOVIE", [...byDrive.values()]);
    episodes = [{ ...anchor, episodeCode: "MOVIE",
      metadataStatus: anchor.metadataStatus === "provider_ahead" ? "confirmed" : anchor.metadataStatus,
      verifiedFileIds: [...new Set(episodes.flatMap(ep => ep.verifiedFileIds))] }];
  }

  episodes.sort((a, b) => compareEpisodeCodes(a.episodeCode, b.episodeCode));
  const today = todayInShanghai();
  const cells = episodes.map((ep) => {
    const cell = toEpisodeStatusCell(movie ? ep : reconcileEpisodeAiring(ep, season, today));
    const drives = driveMap.get(ep.episodeCode);
    if (!drives?.length) return cell;
    const verifiedFileCount = drives.reduce((sum, d) =>
      d.fileStatus === "missing_on_drive" ? sum : sum + new Set(d.fileIds.filter(Boolean)).size, 0);
    return { ...cell, drives, verifiedFileCount };
  });
  const obtainedEpisodes = cells
    .filter((episode) => episode.obtained)
    .map((episode) => episode.episodeCode);
  const missingAiredEpisodes = cells
    .filter((episode) => episode.displayState === "missing_aired")
    .map((episode) => episode.episodeCode);
  const providerAheadEpisodes = cells
    .filter((episode) => episode.displayState === "provider_ahead")
    .map((episode) => episode.episodeCode);

  return {
    titleId: state.title.id,
    title: state.title.title,
    trackedSeasonId: state.season.id,
    seasonNumber: state.season.seasonNumber,
    totalEpisodes: season.totalEpisodes,
    latestAiredEpisode: state.season.latestAiredEpisode,
    obtainedEpisodes,
    missingAiredEpisodes,
    providerAheadEpisodes,
    obtainedCount: obtainedEpisodes.length,
    missingAiredCount: missingAiredEpisodes.length,
    episodes: cells,
  };
}

function toEpisodeStatusCell(episode: EpisodeState): EpisodeStatusCell {
  return {
    episodeCode: episode.episodeCode,
    title: episode.title,
    airDate: episode.airDate,
    airStatus: episode.airStatus,
    obtained: episode.obtained,
    metadataStatus: episode.metadataStatus,
    verifiedFileCount: episode.verifiedFileIds.length,
    displayState: displayStateForEpisode(episode),
  };
}

function displayStateForEpisode(episode: EpisodeState): EpisodeDisplayState {
  if (episode.obtained && episode.metadataStatus === "provider_ahead") {
    return "provider_ahead";
  }
  if (episode.obtained) {
    return "obtained";
  }
  if (episode.airStatus === "aired") {
    return "missing_aired";
  }
  if (episode.airStatus === "unaired") {
    return "unaired";
  }
  return "unknown";
}
