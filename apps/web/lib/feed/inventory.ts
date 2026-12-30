import { isDirectRedirectProvider, type ConnectedStorage, type EpisodeCopy, type NotificationEvent,
  type TrackedSeasonState, type WorkflowRepository } from "@media-track/workflow";
import { demandMet, titleLogicalKey, toMediaNamespace, type AiredSeason, type AttentionDemand, type AttentionScope,
  type MobileFeedAttentionItem, type MobileFeedDigestPayload, type PlayableUnit } from "@media-track/workflow/sync";
import { isEpisodeAired, todayInShanghai } from "@media-track/workflow/episode-airing";
import { episodeInSeason } from "../episode-continuation";
import { parseDisplaySeasonNumber } from "../episode-ranges";
import { hasUsableCredential, portableDriveKey } from "../sync/drive-policy";

export const existingVersion = "获取未完成 · 已有其他可播版本";
export function noticeScope(n: NotificationEvent): AttentionScope {
  const report = n.report, replace = report?.replaceContext;
  const intent = replace || n.kind === "replace_request" ? "replace" : report?.intent;
  const requestedAt = replace?.requestedAt ?? report?.requestedAt;
  return { ...(intent && { intent }), ...(requestedAt && { requestedAt }),
    ...(replace?.episodeTags?.length && { episodeTags: replace.episodeTags }),
    ...(report?.targetSeasons?.length && { targetSeasons: report.targetSeasons }) };
}

/** Never use a routing carrier as proof of a user pin. Keep independent
 * requests separate when building a day, even for the exact same title. */
export function noticeIntent(n: NotificationEvent) {
  const scope = noticeScope(n);
  return scope.intent ? JSON.stringify([scope.intent, n.connectedStorageId, scope.targetSeasons, scope.episodeTags]) : "";
}

/** Withdrawal and a new request for the same target close the old task on
 * every device. A physical resolution must still be checked on each device. */
export async function closedNotices(
  repo: Partial<Pick<WorkflowRepository, "getUserMessage">>, accountId: string, rows: readonly NotificationEvent[],
) {
  const closed = new Map<string, string>();
  const newer = new Map<string, number>();
  const withdrawn = new Map<string, boolean>();
  for (const n of [...rows].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
    const r = n.report;
    if (!r?.mediaType || !r.tmdbId) continue;
    const scope = noticeScope(n);
    if (!scope.intent) continue;
    const key = JSON.stringify([toMediaNamespace(r.mediaType), r.tmdbId, r.seasonLabel, noticeIntent(n)]);
    const id = r.replaceContext?.messageId;
    if (id && !withdrawn.has(id)) withdrawn.set(id, (await repo.getUserMessage?.({ accountId, id }))?.status === "withdrawn");
    if (r.replaceContext?.withdrawn || (id && withdrawn.get(id))) closed.set(n.id, "换源请求已撤回");
    else if ((newer.get(key) ?? 0) > Date.parse(n.createdAt)) closed.set(n.id, "已由后续请求接手");
    if (n.connectedStorageId && n.trigger === "user" && scope.requestedAt)
      newer.set(key, Math.max(newer.get(key) ?? 0, scope.requestedAt));
  }
  return closed;
}

export type DeviceInventory = ReturnType<typeof deviceInventory>;

export function digestResolved(row: MobileFeedAttentionItem, digest: MobileFeedDigestPayload, inventory?: DeviceInventory) {
  if (inventory ? inventory.resolves(row) : row.resolved) return true;
  return completedInDigest(row, row.kind, digest, inventory);
}

export function completedInDigest(row: AttentionDemand, status: string, digest: MobileFeedDigestPayload | null, inventory?: DeviceInventory) {
  const season = row.seasonNumber;
  if (!digest || row.intent || !row.titleKey || season == null || (status !== "no_coverage" && status !== "partial") ||
      row.targetSeasons?.some(s => s !== season) || (inventory && !inventory.acceptsConfirmation(row.titleKey, season))) return false;
  return digest.landed.some(a => a.complete && a.titleKey === row.titleKey && a.seasonNumber === season &&
    Date.parse(a.createdAt) > Date.parse(row.createdAt));
}

/** A full season receipt can arrive before its episode projection. It does
 * not prove an explicit replacement, another season or local playability. */
export function laterSeasonCompletion(rows: readonly NotificationEvent[], inventory?: DeviceInventory) {
  const completed = new Map<string, number>();
  for (const n of rows) {
    const r = n.report;
    if (r?.status !== "complete" || !r.tmdbId || !r.mediaType || r.mediaType === "movie") continue;
    const season = parseDisplaySeasonNumber(r.seasonLabel);
    if (season === null) continue;
    const key = titleLogicalKey(toMediaNamespace(r.mediaType), r.tmdbId);
    if (inventory && !inventory.acceptsConfirmation(key, season)) continue;
    const target = key + ":" + season;
    completed.set(target, Math.max(completed.get(target) ?? 0, Date.parse(n.createdAt)));
  }
  return (n: NotificationEvent) => {
    const r = n.report;
    if (!r?.tmdbId || !r.mediaType || r.mediaType === "movie" || noticeScope(n).intent ||
        (r.status !== "no_coverage" && r.status !== "partial")) return false;
    const season = parseDisplaySeasonNumber(r.seasonLabel);
    return season !== null && (!r.targetSeasons?.length || r.targetSeasons.every(s => s === season)) &&
      (completed.get(titleLogicalKey(toMediaNamespace(r.mediaType), r.tmdbId) + ":" + season) ?? 0) > Date.parse(n.createdAt);
  };
}

/** Reduce the account's real episode_copies once, then resolve both old and
 * new receipts without mistaking an acquisition mark for a playable file. */
export function deviceInventory(states: readonly TrackedSeasonState[], drives: readonly ConnectedStorage[],
  copies: readonly EpisodeCopy[], allowProxyStreams = true, now = Date.now(), shared?: ReadonlyMap<string, boolean>) {
  const keys = new Map(drives.map(d => [d.id, portableDriveKey(d.provider, d.providerUid)]));
  const playable = new Set(drives.filter(d => d.status === "active" && (shared?.get(d.id) ?? hasUsableCredential(d.provider, d.payload)) &&
    (allowProxyStreams || isDirectRedirectProvider(d.provider))).map(d => d.id));
  const unavailable = new Set<string>();
  const inventory = new Map<string, PlayableUnit[]>();
  const schedules = new Map<string, Map<number, AiredSeason>>();
  const nowDay = todayInShanghai(new Date(now));
  const bySeason = new Map<string, EpisodeCopy[]>();
  for (const c of copies) {
    const entries = bySeason.get(c.trackedSeasonId) ?? [];
    entries.push(c);
    bySeason.set(c.trackedSeasonId, entries);
  }
  for (const state of states) {
    const { title, season } = state;
    if (!season || !title) continue;
    const key = titleLogicalKey(toMediaNamespace(title.type), title.tmdbId);
    const number = season.seasonNumber;
    if (title.type !== "movie") {
      const grouped = schedules.get(key) ?? new Map<number, AiredSeason>();
      const excluded = new Set<number>();
      let aired = Math.min(season.totalEpisodes, season.summaryAiredEpisode ?? season.latestAiredEpisode);
      for (const ep of state.episodes ?? []) {
        const n = episodeInSeason(ep.episodeCode, number);
        if (!n || n > season.totalEpisodes) continue;
        if (isEpisodeAired(ep.airDate, nowDay, n <= aired || ep.airStatus === "aired")) aired = Math.max(aired, n);
        else excluded.add(n);
      }
      if (!grouped.has(number) || grouped.get(number)!.aired < aired) grouped.set(number, { season: number, aired, excluded });
      schedules.set(key, grouped);
    }
    // A cross-drive episode_copies row can predate the secondary tracking
    // bucket. Follow playback's ownership rule and consume each season once.
    const rows = bySeason.get(season.id);
    if (!rows) continue;
    bySeason.delete(season.id);
    const units = inventory.get(key) ?? [];
    for (const c of rows) {
      const driveKey = keys.get(c.storageId);
      if (!driveKey || !playable.has(c.storageId) || c.fileStatus === "missing_on_drive" || !c.fileIds.some(Boolean)) {
        unavailable.add(key);
        unavailable.add(key + ":" + number);
        continue;
      }
      const movie = title.type === "movie";
      const episode = movie ? /^(?:MOVIE|S01E01|E01)$/i.test(c.episodeCode) ? 1 : null : episodeInSeason(c.episodeCode, number);
      if (episode) units.push({ season: movie ? 1 : number, episode, driveKey, recordedAt: Date.parse(c.recordedAt) });
    }
    inventory.set(key, units);
  }
  const satisfied = (demand: AttentionDemand) => !!demand.titleKey &&
    demandMet(demand, inventory.get(demand.titleKey) ?? [], [...(schedules.get(demand.titleKey)?.values() ?? [])]);
  const meets = (n: NotificationEvent) => {
    const r = n.report;
    if (r?.replaceContext?.withdrawn) return true;
    if (!r?.tmdbId || !r.mediaType || n.kind === "foreign_work_detected") return false;
    return satisfied({ ...noticeScope(n), titleKey: titleLogicalKey(toMediaNamespace(r.mediaType), r.tmdbId),
      driveKey: n.connectedStorageId ? keys.get(n.connectedStorageId) ?? null : null,
      seasonNumber: parseDisplaySeasonNumber(r.seasonLabel), createdAt: n.createdAt });
  };
  // The host can retire a notice while copies are still arriving. This
  // never authorizes playback. A known access restriction always wins.
  const acceptsConfirmation = (key: string, season: number | null) =>
    allowProxyStreams && !unavailable.has(season == null ? key : key + ":" + season);
  const resolves = (item: MobileFeedAttentionItem) => item.kind !== "drive_frozen" &&
    (satisfied(item) || item.resolved === true && (!item.resolvedByInventory ||
      !item.intent && !!item.titleKey && playable.size > 0 && acceptsConfirmation(item.titleKey, item.seasonNumber)));
  return { meets, satisfied, resolves, acceptsConfirmation, has(key: string, season?: number | null, episode?: number) {
    return inventory.get(key)?.some(c => key.startsWith("movie:") ||
      ((season == null || c.season === season) && (episode == null || c.episode === episode))) ?? false;
  } };
}
