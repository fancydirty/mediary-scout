import { canManageCinema } from "../../../../lib/sync/access";
import { managedFor, mediaDenial } from "../../../../lib/sync/v2-access";
import { allowsTailnetMedia } from "../../../../lib/tailnet-media";
import { subtitleVariant } from "../../../../lib/subtitle-selection";
import {
  subtitleCapabilities, subtitleTracks, type SubtitleAvailability, type SubtitleCapabilities, type SubtitleOrigin,
} from "../../../../lib/subtitle-service";
import { readViewerActivity } from "../../../../lib/sync/viewer-activity";
import { headers } from "next/headers";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  DRIVE_ORDER_SETTING_KEY,
  PLAYBACK_TICKS_PER_SECOND,
  createVirtualEmbyPlaybackToken,
  buildEmbyItemId,
  encodeDriveSubtitleId,
  ensureVirtualEmbyToken,
  hasPlaybackResume,
  isTmdbEnrichmentFresh,
  countUnindexedSeasonsFromLoadedData,
  parseSubtitleMetadata,
  normalizeSubtitleScopeKey,
  parseSubtitleDefaultsMap,
  subtitleDefaultsSettingKey,
  type LocalSubtitle,
  type SubtitleVariant,
  type MediaType,
  type TmdbEnrichmentRecord,
  type TmdbEnrichmentTarget,
  type TmdbEpisodeEnrichment,
  type TmdbEnrichedPerson,
} from "@media-track/workflow";
import { DESKTOP_AUTOPLAY_KEY, playbackMode } from "../../../../lib/playback-mode";
import { airDateParts, broadcastMetadataStatus, isEpisodeAired, todayInShanghai } from "@media-track/workflow/episode-airing";
import { episodeSheetState, seasonBroadcastCounts } from "../../../../lib/episode-airing";
import { aggregateAiring, aggregateStateFromSeasons, type AggregateSeasonInput } from "../../../../lib/title-aggregate";
import { episodeInSeason } from "../../../../lib/episode-continuation";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  createDetailSourceInventory,
  detailPlaybackAvailability,
  getDetailView,
  loadDetailEpisodeCopies,
  type DetailView,
  type TitleHubEpisode,
} from "../../../../lib/library-catalog";
import {
  ensureVirtualEmbyTmdbEnrichment,
  getCurrentAccountId,
  getWorkflowRepository,
  isRemoteRequest,
} from "../../../../lib/workflow-runtime";

const COLD_TITLE_ENRICHMENT_WAIT_MS = 150;

export interface EpisodePlaybackInfo {
  seasonNumber: number;
  episodeNumber: number;
  positionTicks: number;
  durationTicks: number;
  played: boolean;
  playCount?: number;
  progressPercent: number;
  remainingMinutes: number;
  lastPlayedAt?: string | null;
}

export interface MediaSheetSubtitle {
  id: string;
  displayTitle: string;
  language: string;
  ext: LocalSubtitle["ext"];
  seasonNumber: number;
  episodeCode: string;
  isDefault: boolean;
  /** Only an explicit preference may override an embedded track. */
  userDefault?: boolean;
  cinemaPreferred?: boolean;
  versionLabel?: string;
  variant?: SubtitleVariant;
  isForced?: boolean;
  isHearingImpaired?: boolean;
  mediaSourceId?: string;
  source: "local" | "drive";
  origin?: SubtitleOrigin;
  syncPending?: boolean;
  availability?: SubtitleAvailability;
  deletable: boolean;
}

export interface MediaSheetResponse {
  enrichmentPending?: boolean;
  view: DetailView;
  genres: string[];
  runtimeMinutes: number | null;
  playbackTokens: Record<string, string>;
  subtitleCount: number;
  subtitles: MediaSheetSubtitle[];
  progressByEpisode: Record<string, EpisodePlaybackInfo>;
  isDemo: boolean;
  canConfigureSources?: boolean;
  subtitleCapabilities?: SubtitleCapabilities;
  virtualEmbyEnabled: boolean;
  desktopPlayback?: boolean;
  autoplayNext?: boolean;
  credits?: TmdbEnrichedPerson[];
  voteAverage?: number | null;
  playbackIndex: { obtainedEpisodes: number; indexedEpisodes: number; unindexedEpisodes: number; repairable: boolean };
}

export function normalizeRealEpisodeTitle(
  rawTitle: string | null | undefined,
  episodeNumber: number,
  episodeCode: string,
): string | null {
  if (!rawTitle) return null;
  const trimmed = rawTitle.trim();
  if (!trimmed) return null;
  if (trimmed.toUpperCase() === episodeCode.trim().toUpperCase()) return null;
  if (/^S\d{1,3}E\d{1,4}$/i.test(trimmed)) return null;
  if (/^E\d{1,4}$/i.test(trimmed)) return null;
  if (/^(?:episode|ep\.?)\s*#?\s*0*\d+$/i.test(trimmed)) return null;
  if (/^第\s*(?:[0-9]+|[零〇一二三四五六七八九十百千两]+)\s*[集话話回幕期]$/u.test(trimmed)) return null;
  if (/^0*\d+$/.test(trimmed) && Number(trimmed) === episodeNumber) return null;
  return trimmed;
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ tmdbId: string }> },
) {
  await connection();
  const demo = isDemoMode();
  const accountId = await getCurrentAccountId();
  if (!demo && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }

  const repo = getWorkflowRepository();
  const denial = await mediaDenial(repo);
  if (denial) return denial;
  const managed = managedFor(repo);
  const signal = managed?.signal;
  const scope = managed?.mediaScope;
  const expectedScope = request.headers.get("X-Mediary-View");
  const changed = () => NextResponse.json({ error: "partition_changed" },
    { status: 403, headers: { "Cache-Control": "private, no-store" } });
  if (expectedScope && expectedScope !== scope) return changed();
  const { tmdbId: rawId } = await context.params;
  const tmdbId = Number(rawId);
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    return NextResponse.json({ error: "invalid tmdbId" }, { status: 400 });
  }

  const tRaw = request.nextUrl.searchParams.get("t");
  const typeHint: MediaType | undefined =
    tRaw === "movie" || tRaw === "tv" || tRaw === "anime" ? tRaw : undefined;

  const mediaHeaders = await headers();
  const allowProxyStreams = !isRemoteRequest(mediaHeaders) || allowsTailnetMedia(mediaHeaders);
  const playbackOnly = request.nextUrl.searchParams.get("intent") === "play";
  // Theater and Virtual Emby both resolve titles across the account, even for old ?w= links.
  let view = await getDetailView(tmdbId, undefined, typeHint, {
    allowProxyStreams,
    ...(playbackOnly ? { playbackOnly: true } : {}),
  });

  if (signal?.aborted) return changed();
  if (!view) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const viewRepo = getWorkflowRepository();
  if (!playbackOnly && !view.acquiring) {
    const remote = await readViewerActivity(viewRepo, accountId, undefined, true);
    const movie = view.kind === "movie";
    const match = remote?.active.find(run => run.tmdbId === tmdbId && (run.type === "movie") === movie);
    if (match) view = { ...view, acquiring: true, acquisitionStatus: match.status };
  }
  const playbackTokens: Record<string, string> = {};
  const hasAuthenticatedAccount = Boolean(accountId && accountId !== "acct_unauthenticated");
  const playback = !demo && hasAuthenticatedAccount ? await playbackMode(repo, allowProxyStreams) : "off";
  // A restricted Web seat cannot mint server tickets. Native desktop playback
  // uses item-scoped local tickets even when the device is a viewer.
  const mode = playback === "server" && !await canManageCinema(accountId, repo) ? "off" : playback;
  const canStream = mode !== "off";

  const mediaType: MediaType = view.kind === "movie" ? "movie" : (view.mediaType ?? "tv");
  const progressRows =
    accountId && accountId !== "acct_unauthenticated" && repo.listPlaybackProgress
      ? await repo.listPlaybackProgress(accountId, { tmdbId, mediaType })
      : [];

  const progressByEpisode: Record<string, EpisodePlaybackInfo> = {};
  for (const row of progressRows) {
    const hasResume = hasPlaybackResume(row);
    let percent = 0;
    if (row.played) {
      percent = 100;
    } else if (hasResume && row.durationTicks > 0) {
      percent = Math.min(99, Math.max(1, Math.round((row.positionTicks / row.durationTicks) * 100)));
    }
    const remainingMinutes =
      hasResume && row.durationTicks > row.positionTicks
        ? Math.max(1, Math.round((row.durationTicks - row.positionTicks) / (PLAYBACK_TICKS_PER_SECOND * 60)))
        : 0;
    progressByEpisode[`${row.seasonNumber}:${row.episodeNumber}`] = {
      seasonNumber: row.seasonNumber,
      episodeNumber: row.episodeNumber,
      positionTicks: row.positionTicks,
      durationTicks: row.durationTicks,
      played: row.played,
      playCount: row.playCount,
      progressPercent: percent,
      remainingMinutes,
      lastPlayedAt: row.lastPlayedAt ?? null,
    };
  }

  const capabilities = await subtitleCapabilities(repo, accountId, mediaType, demo || !hasAuthenticatedAccount);
  const subtitleTitle = { accountId, tmdbId, mediaType };
  const subtitles = hasAuthenticatedAccount && !demo ? await subtitleTracks(repo, subtitleTitle, capabilities) : [];

  const savedDefaults =
    accountId && accountId !== "acct_unauthenticated" && typeof repo.getAccountSetting === "function"
      ? parseSubtitleDefaultsMap(
          await repo.getAccountSetting(accountId, subtitleDefaultsSettingKey(mediaType, tmdbId)),
        )
      : {};

  let hasUnindexedSeason = false;
  let sourceInventory: ReturnType<typeof createDetailSourceInventory> | undefined;
  if (hasAuthenticatedAccount && accountId && (repo.listEpisodeCopiesForSeasons || repo.listEpisodeCopies)) {
    const [trackedStates, storages, driveOrderRaw] = await Promise.all([
      typeof repo.listTrackedSeasonStates === "function"
        ? repo.listTrackedSeasonStates({
            accountId,
            connectedStorageId: null,
          })
        : Promise.resolve([]),
      typeof repo.listConnectedStorages === "function"
        ? repo.listConnectedStorages(accountId)
        : Promise.resolve([]),
      typeof repo.getAccountSetting === "function"
        ? repo.getAccountSetting(accountId, DRIVE_ORDER_SETTING_KEY)
        : Promise.resolve(null),
    ]);

    const matchingStates = trackedStates.filter((st) => st.title.tmdbId === tmdbId && st.title.type === mediaType);
    if (matchingStates.length > 0) {
      const copies = await loadDetailEpisodeCopies(repo, matchingStates.map(st => st.season.id));
      hasUnindexedSeason = countUnindexedSeasonsFromLoadedData(matchingStates, storages, copies).unindexedSeasons > 0;
      sourceInventory = createDetailSourceInventory({
        copies,
        storages,
        driveOrderRaw,
        trackedStates: matchingStates,
        allowProxyStreams,
        isMovie: view.kind === "movie",
      });
      const inventory = sourceInventory;
      const withSources = <T extends { obtained: boolean; embyItemId?: string; allMissingOnDrive?: boolean }>(
        row: T, code: string, itemId: () => string | undefined,
      ) => {
        const driveBadges = inventory.badgesFor(code);
        const { obtained, hasPlayableFile, allMissingOnDrive } = detailPlaybackAvailability(row.obtained, driveBadges);
        const { embyItemId: _id, allMissingOnDrive: _missing, ...rest } = row;
        const id = hasPlayableFile ? itemId() : undefined;
        return { ...rest, driveBadges, obtained, ...(id ? { embyItemId: id } : {}),
          ...(allMissingOnDrive ? { allMissingOnDrive: true } : {}) };
      };
      if (view.kind === "movie") {
        const movie = withSources(view, "MOVIE", () => buildEmbyItemId({ kind: "movie", tmdbId }));
        view = movie.obtained && movie.state === "missing" ? { ...movie, state: "acquired" } : movie;
      } else {
        const seriesType = view.mediaType ?? "tv";
        view = { ...view, seasons: view.seasons.map((season) => ({
          ...season,
          episodes: season.episodes.map((ep) => withSources(ep, ep.episodeCode, () => {
            const episodeNumber = Number(/E(\d+)$/i.exec(ep.episodeCode)?.[1] ?? 0);
            return episodeNumber > 0 ? buildEmbyItemId({ kind: "episode", mediaType: seriesType, tmdbId,
              seasonNumber: season.seasonNumber, episodeNumber }) : undefined;
          })),
        })) };
      }
    }
  }

  if (canStream && accountId) {
    const masterToken = await ensureVirtualEmbyToken(repo, accountId);
    const mint = (itemId?: string) => {
      if (!itemId || playbackTokens[itemId]) return;
      playbackTokens[itemId] = createVirtualEmbyPlaybackToken({ masterToken, accountId, itemId });
    };
    if (view.kind === "movie") mint(view.embyItemId);
    else for (const season of view.seasons) for (const ep of season.episodes) mint(ep.embyItemId);
  }

  const driveSubtitles: Array<{
    id: string;
    mediaSourceId?: string;
    tmdbId: number;
    mediaType: MediaType;
    seasonNumber: number;
    episodeCode: string;
    fileName: string;
    ext: LocalSubtitle["ext"];
    language: string;
    title: string;
    isForced: boolean;
    isHearingImpaired: boolean;
  }> = [];
  const itemIdForCode = new Map<string, string>();
  if (view.kind === "movie") {
    itemIdForCode.set("MOVIE", view.embyItemId ?? buildEmbyItemId({ kind: "movie", tmdbId }));
  } else {
    for (const season of view.seasons) {
      for (const episode of season.episodes) {
        if (!episode.obtained) continue;
        const episodeNumber = Number(/E(\d+)$/.exec(episode.episodeCode)?.[1] ?? 0);
        if (episodeNumber <= 0) continue;
        itemIdForCode.set(
          episode.episodeCode,
          episode.embyItemId ??
            buildEmbyItemId({
              kind: "episode",
              mediaType: view.mediaType ?? "tv",
              tmdbId,
              seasonNumber: season.seasonNumber,
              episodeNumber,
            }),
        );
      }
    }
  }
  const seenDriveSubtitleIds = new Set<string>();
  for (const [code, itemId] of itemIdForCode) {
    const seasonNumber = view.kind === "movie" ? 0 : Number(/^S(\d+)E/.exec(code)?.[1] ?? 0);
    for (const { copy, badge } of sourceInventory?.sourcesByCode.get(code.toUpperCase()) ?? []) {
      if (!badge.playable || !badge.fileId) continue;
      const rankedCopySubs = (copy.subtitleFiles ?? [])
        .map((subtitle) => ({
          subtitle,
          meta: parseSubtitleMetadata(subtitle.name),
          ext: subtitle.name.split(".").pop()?.toLowerCase(),
        }))
        .filter(
          (entry): entry is typeof entry & { ext: LocalSubtitle["ext"] } =>
            entry.ext === "srt" || entry.ext === "ass" || entry.ext === "ssa" || entry.ext === "vtt" || entry.ext === "sup",
        )
        .sort((a, b) => a.meta.rank - b.meta.rank);

      for (const { subtitle, meta, ext } of rankedCopySubs) {
        const id = encodeDriveSubtitleId({
          v: 1,
          i: itemId,
          s: copy.storageId,
          m: badge.fileId,
          f: subtitle.fileId,
        });
        if (seenDriveSubtitleIds.has(id)) continue;
        seenDriveSubtitleIds.add(id);
        driveSubtitles.push({
          id,
          ...(badge.mediaSourceId ? { mediaSourceId: badge.mediaSourceId } : {}),
          tmdbId,
          mediaType,
          seasonNumber,
          episodeCode: view.kind === "movie" ? "MOVIE" : code,
          fileName: subtitle.name,
          ext,
          language: meta.language,
          title: meta.title,
          isForced: meta.isForced,
          isHearingImpaired: meta.isHearingImpaired,
        });
      }
    }
  }
  const formattedSubtitles = formatSheetSubtitles(
    [
      ...subtitles.map((subtitle) => ({ ...subtitle, source: "local" as const })),
      ...driveSubtitles.map((subtitle) => ({ ...subtitle, source: "drive" as const, origin: "drive" as const, availability: "needs_network" as const, deletable: false })),
    ],
    savedDefaults,
    managed?.subtitleSession?.preferences(subtitleTitle) ?? {},
  );
  const obtainedEpisodes =
    view.kind === "movie"
      ? Number(view.obtained && !view.allMissingOnDrive)
      : view.seasons.reduce((sum, season) => sum + season.episodes.filter((episode) => episode.obtained && !episode.allMissingOnDrive).length, 0);
  const indexedEpisodes =
    view.kind === "movie"
      ? view.embyItemId
        ? 1
        : 0
      : view.seasons.reduce(
          (sum, season) => sum + season.episodes.filter((episode) => episode.obtained && episode.embyItemId).length,
          0,
        );
  const unindexedEpisodes = Math.max(0, obtainedEpisodes - indexedEpisodes);
  const manager = capabilities.canConfigureSources;
  const repairable = canStream && hasUnindexedSeason && !view.acquiring && manager;

  const enrichmentTargets: TmdbEnrichmentTarget[] =
    view.kind === "movie"
      ? [{ tmdbKind: "movie", tmdbId, seasonNumber: 0 }]
      : [
          { tmdbKind: "tv", tmdbId, seasonNumber: 0 },
          ...view.seasons.filter(season => season.seasonNumber > 0).map((season) => ({
            tmdbKind: "tv" as const,
            tmdbId,
            seasonNumber: season.seasonNumber,
            seasonSettled: season.status === "completed",
          })),
        ];
  const enrichmentLookupKeys = enrichmentTargets.map((target) => ({
    tmdbKind: target.tmdbKind,
    tmdbId: target.tmdbId,
    seasonNumber: target.seasonNumber,
  }));
  let enrichmentRecords: TmdbEnrichmentRecord[] =
    typeof repo.listTmdbEnrichments === "function" && enrichmentLookupKeys.length > 0
      ? await repo.listTmdbEnrichments(enrichmentLookupKeys).catch(() => [])
      : [];
  const stale = () => {
    const cached = new Map(enrichmentRecords.map(record => [record.seasonNumber, record]));
    return enrichmentTargets.filter(target => {
      const record = cached.get(target.seasonNumber);
      return !record || !isTmdbEnrichmentFresh(record, Date.now(), target);
    });
  };
  const missingTargets = playbackOnly || demo ? [] : stale();
  let enrichmentPending = false;
  if (
    missingTargets.length > 0 &&
    !playbackOnly &&
    !demo &&
    process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb" &&
    typeof ensureVirtualEmbyTmdbEnrichment === "function" &&
    typeof repo.listTmdbEnrichments === "function"
  ) {
    if (signal?.aborted) return changed();
    let warmSettled = false;
    let warmHasActiveWork = false;
    const warm = Promise.resolve(ensureVirtualEmbyTmdbEnrichment(missingTargets))
      .then((active: unknown) => {
        warmSettled = true;
        warmHasActiveWork = active !== false;
      })
      .catch(() => {
        warmSettled = true;
        warmHasActiveWork = false;
      });
    // Give a cold title a brief head start (and let fast no-provider / cooldown skips
    // resolve immediately so the client never polls stale records with no active fetch).
    // Seasons publish independently: read whatever landed even when another season is still in flight.
    const isColdTitle = !enrichmentRecords.some(record => record.titleData);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        warm,
        new Promise<void>(resolve => { timer = setTimeout(resolve, COLD_TITLE_ENRICHMENT_WAIT_MS); }),
      ]);
    } finally { clearTimeout(timer); }
    if (signal?.aborted) return changed();
    if (isColdTitle || warmSettled) {
      enrichmentRecords = await repo.listTmdbEnrichments(enrichmentLookupKeys).catch(() => enrichmentRecords);
    }
    enrichmentPending = stale().length > 0 && (!warmSettled || warmHasActiveWork);
  }

  const titleEnrichment = enrichmentRecords.find((record) => record.seasonNumber === 0 && record.titleData)?.titleData;
  const enrichmentBySeason = new Map(enrichmentRecords.flatMap((record) =>
    record.seasonData ? [[record.seasonNumber, record.seasonData] as const] : [],
  ));
  const genres = titleEnrichment?.genres ?? [];
  const runtimeMinutes = titleEnrichment?.runtimeMinutes ?? null;
  const today = todayInShanghai();

  const backdropPath = view.backdropPath || titleEnrichment?.backdropPath || null;
  const coverage: AggregateSeasonInput[] = [];
  const enrichedView: DetailView =
    view.kind === "movie"
      ? {
          ...view,
          driveBadges: view.driveBadges ?? [],
          backdropPath,
          overview: view.overview || titleEnrichment?.overview || "",
          genres,
          runtimeMinutes,
        }
      : {
          ...view,
          backdropPath,
          overview: view.overview || titleEnrichment?.overview || "",
          genres,
          runtimeMinutes,
          seasons: view.seasons.map((season) => {
            const seasonData = enrichmentBySeason.get(season.seasonNumber);
            const tmdbEpByNum = new Map<number, TmdbEpisodeEnrichment>();
            for (const item of seasonData?.episodes ?? []) {
              tmdbEpByNum.set(item.episodeNumber, item);
            }

            // A sparse inventory can omit a scheduled episode entirely.
            // Schedule-only rows never grant file ownership or playback tokens.
            const rows = new Map<number, TitleHubEpisode>();
            let totalEpisodes = season.totalEpisodes;
            for (const ep of season.episodes) {
              const n = episodeInSeason(ep.episodeCode, season.seasonNumber);
              if (n === null) continue;
              rows.set(n, ep);
              if (airDateParts(ep.airDate)) totalEpisodes = Math.max(totalEpisodes, n);
            }
            for (const [n, item] of tmdbEpByNum) {
              if (!Number.isSafeInteger(n) || n < 1) continue;
              totalEpisodes = Math.max(totalEpisodes, n);
              if (rows.has(n)) continue;
              rows.set(n, {
                episodeCode: `S${String(season.seasonNumber).padStart(2, "0")}E${String(n).padStart(2, "0")}`,
                title: item.name, airStatus: "unknown", obtained: false, verifiedFileCount: 0,
                displayState: "unknown", metadataStatus: "confirmed",
              });
            }
            const episodes = [...rows].sort(([a], [b]) => a - b).map<TitleHubEpisode>(([epNum, ep]) => {
              const tmdbEp = tmdbEpByNum.get(epNum);
              const realTitle =
                normalizeRealEpisodeTitle(tmdbEp?.name, epNum, ep.episodeCode) ??
                normalizeRealEpisodeTitle(ep.title, epNum, ep.episodeCode);
              const airDate = tmdbEp && airDateParts(tmdbEp.airDate) ? tmdbEp.airDate : ep.airDate ?? null;
              const hasPlayToken = Boolean(ep.embyItemId && playbackTokens[ep.embyItemId]);
              const isAired = isEpisodeAired(airDate, today, epNum <= season.latestAiredEpisode);
              const sheetState = episodeSheetState(ep, isAired, hasPlayToken, repairable);
              let displayState: TitleHubEpisode["displayState"] = isAired ? "missing_aired" : "unaired";
              if (ep.obtained) displayState = isAired ? "obtained" : "provider_ahead";
              return {
                ...ep,
                airStatus: isAired ? "aired" : "unaired",
                metadataStatus: broadcastMetadataStatus(ep.metadataStatus, ep.obtained, isAired),
                displayState,
                realTitle,
                airDate,
                stillPath: tmdbEp?.stillPath ?? null,
                overview: tmdbEp?.overview?.trim() || null,
                runtimeMinutes: tmdbEp?.runtimeMinutes ?? null,
                sheetState,
              };
            });
            const counts = seasonBroadcastCounts({ ...season, totalEpisodes, episodes }, today);
            coverage.push(counts.coverage);
            return {
              ...season,
              totalEpisodes,
              episodes,
              status: counts.coverage.status,
              obtainedCount: counts.obtainedCount,
              missingAiredCount: season.tracked ? counts.missing : 0,
            };
          }),
        };

  if (enrichedView.kind === "tv") {
    enrichedView.aggregate = aggregateStateFromSeasons(coverage);
    enrichedView.airing = aggregateAiring(coverage);
  }

  const autoplayNext = mode === "desktop" ? await repo.getSetting(DESKTOP_AUTOPLAY_KEY) !== "0" : undefined;
  const lost = await mediaDenial(repo);
  if (lost || signal?.aborted || managed?.mediaScope !== scope) return lost ?? changed();
  return NextResponse.json<MediaSheetResponse>(
    {
      view: enrichedView,
      enrichmentPending,
      genres,
      runtimeMinutes,
      playbackTokens,
      subtitleCount: formattedSubtitles.length,
      subtitles: formattedSubtitles,
      progressByEpisode,
      isDemo: demo,
      canConfigureSources: manager,
      subtitleCapabilities: capabilities,
      virtualEmbyEnabled: mode === "server",
      desktopPlayback: mode === "desktop",
      ...(autoplayNext !== undefined ? { autoplayNext } : {}),
      voteAverage: titleEnrichment?.voteAverage ?? null,
      credits: titleEnrichment?.people?.slice(0, 12) ?? [],
      playbackIndex: {
        obtainedEpisodes,
        indexedEpisodes,
        unindexedEpisodes,
        repairable,
      },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

type SheetSubtitleInput = Pick<LocalSubtitle, "id" | "isForced" | "title" | "fileName" | "seasonNumber" | "episodeCode" | "language" | "isHearingImpaired"> & { ext: string; source: "local" | "drive"; origin: SubtitleOrigin; cinemaPreferred?: boolean; versionLabel?: string; syncPending?: boolean; availability: SubtitleAvailability; deletable: boolean; mediaSourceId?: string };

function formatSheetSubtitles(
  subtitles: readonly SheetSubtitleInput[],
  savedDefaults: Record<string, string> = {},
  sessionDefaults: Record<string, string> = {},
): MediaSheetSubtitle[] {
  // Compute deduplicated `#1/#2` labels and `isDefault` strictly PER EPISODE scope
  // (`seasonNumber:normalizedEpisodeCode`) so E01 / S01E01 share one scope and never drift!
  const totalsByScope = new Map<string, Map<string, number>>();
  const defaultIdByScope = new Map<string, string>();
  const idsByScope = new Map<string, Set<string>>();
  const textByScope = new Map<string, SheetSubtitleInput[]>();

  const baseLabels = subtitles.map((sub) => {
    const extUpper = sub.ext.toUpperCase();
    const forcedSuffix = sub.isForced ? " · 强制" : "";
    const driveSuffix = sub.source === "drive" ? " · 网盘" : "";
    const title = sub.title?.trim() || sub.fileName || "外挂字幕";
    return `${title}${forcedSuffix} (${extUpper})${driveSuffix}`;
  });

  subtitles.forEach((sub, idx) => {
    const scopeKey = normalizeSubtitleScopeKey(sub.seasonNumber, sub.episodeCode);
    const baseLabel = baseLabels[idx]!;
    let map = totalsByScope.get(scopeKey);
    if (!map) {
      map = new Map<string, number>();
      totalsByScope.set(scopeKey, map);
    }
    map.set(baseLabel, (map.get(baseLabel) ?? 0) + 1);
    let scopeIds = idsByScope.get(scopeKey);
    if (!scopeIds) {
      scopeIds = new Set<string>();
      idsByScope.set(scopeKey, scopeIds);
    }
    scopeIds.add(sub.id);
    if (sub.ext !== "sup") {
      const list = textByScope.get(scopeKey) ?? [];
      list.push(sub);
      textByScope.set(scopeKey, list);
    }
  });

  for (const [scopeKey, scopeIds] of idsByScope) {
    const savedId = savedDefaults[scopeKey];
    if (savedId && scopeIds.has(savedId)) {
      defaultIdByScope.set(scopeKey, savedId);
      continue;
    }
    const textList = textByScope.get(scopeKey) ?? [];
    const pick =
      textList.find((s) => s.language === "chi" || s.language === "zho" || s.language === "zh") ??
      (textList.length === 1 ? textList[0] : undefined);
    if (pick) defaultIdByScope.set(scopeKey, pick.id);
  }

  const sharedDefaults = new Map<string, string>();
  const resolvedDefaults = new Map<string, string>();
  for (const [scope, id] of Object.entries(savedDefaults)) {
    if (idsByScope.get(scope)?.has(id)) resolvedDefaults.set(scope, id);
  }
  for (const sub of subtitles) if (sub.cinemaPreferred && sub.origin === "cinema") {
    const scope = normalizeSubtitleScopeKey(sub.seasonNumber, sub.episodeCode);
    sharedDefaults.set(scope, sub.id);
    defaultIdByScope.set(scope, sub.id);
    resolvedDefaults.set(scope, sub.id);
  }
  for (const [scope, id] of Object.entries(sessionDefaults)) {
    if (idsByScope.get(scope)?.has(id)) {
      defaultIdByScope.set(scope, id);
      resolvedDefaults.set(scope, id);
    }
  }

  const seenByScope = new Map<string, Map<string, number>>();
  return subtitles.map((sub, idx) => {
    const scopeKey = normalizeSubtitleScopeKey(sub.seasonNumber, sub.episodeCode);
    const baseLabel = baseLabels[idx]!;
    let seen = seenByScope.get(scopeKey);
    if (!seen) {
      seen = new Map<string, number>();
      seenByScope.set(scopeKey, seen);
    }
    const count = (seen.get(baseLabel) ?? 0) + 1;
    seen.set(baseLabel, count);
    const total = totalsByScope.get(scopeKey)?.get(baseLabel) ?? 1;
    const displayTitle = total > 1 ? `${baseLabel} #${count}` : baseLabel;
    return {
      id: sub.id,
      displayTitle,
      language: sub.language,
      ext: sub.ext === "srt" || sub.ext === "ass" || sub.ext === "ssa" || sub.ext === "vtt" || sub.ext === "sup" ? sub.ext : "srt",
      seasonNumber: sub.seasonNumber,
      episodeCode: sub.episodeCode,
      isDefault: defaultIdByScope.get(scopeKey) === sub.id,
      userDefault: resolvedDefaults.get(scopeKey) === sub.id,
      ...(sharedDefaults.get(scopeKey) === sub.id ? { cinemaPreferred: true } : {}),
      ...(sub.versionLabel ? { versionLabel: sub.versionLabel } : {}),
      variant: subtitleVariant(sub.language, sub.title),
      isForced: sub.isForced,
      isHearingImpaired: sub.isHearingImpaired,
      ...(sub.mediaSourceId ? { mediaSourceId: sub.mediaSourceId } : {}),
      source: sub.source ?? "local",
      origin: sub.origin,
      ...(sub.syncPending ? { syncPending: true } : {}),
      availability: sub.availability,
      deletable: sub.deletable,
    };
  });
}
