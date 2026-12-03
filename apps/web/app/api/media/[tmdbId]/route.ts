import { headers } from "next/headers";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  DRIVE_ORDER_SETTING_KEY,
  PLAYBACK_TICKS_PER_SECOND,
  createVirtualEmbyPlaybackToken,
  buildEmbyItemId,
  encodeDriveSubtitleId,
  ensureVirtualEmbyToken,
  isDirectRedirectProvider,
  isMeaningfulResumePosition,
  isVirtualEmbyEnabled,
  countUnindexedVirtualEmbySeasons,
  parseSubtitleMetadata,
  normalizeSubtitleScopeKey,
  parseSubtitleDefaultsMap,
  sortDrivesByOrder,
  subtitleDefaultsSettingKey,
  type EpisodeCopy,
  type LocalSubtitle,
  type MediaType,
  type TmdbEnrichmentRecord,
  type TmdbEnrichmentTarget,
  type TmdbEpisodeEnrichment,
} from "@media-track/workflow";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  getDetailView,
  type DetailView,
  type SheetEpisodeDisplayState,
  type TitleHubEpisode,
} from "../../../../lib/library-catalog";
import {
  ensureVirtualEmbyTmdbEnrichment,
  getCurrentAccountId,
  getWorkflowRepository,
  isRemoteRequest,
  resolveGlobalWorkspace,
} from "../../../../lib/workflow-runtime";

export interface EpisodePlaybackInfo {
  seasonNumber: number;
  episodeNumber: number;
  positionTicks: number;
  durationTicks: number;
  played: boolean;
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
  source: "local" | "drive";
  deletable: boolean;
}

export interface MediaSheetResponse {
  view: DetailView;
  genres: string[];
  runtimeMinutes: number | null;
  playbackTokens: Record<string, string>;
  subtitleCount: number;
  subtitles: MediaSheetSubtitle[];
  progressByEpisode: Record<string, EpisodePlaybackInfo>;
  isDemo: boolean;
  virtualEmbyEnabled: boolean;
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

  const { tmdbId: rawId } = await context.params;
  const tmdbId = Number(rawId);
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    return NextResponse.json({ error: "invalid tmdbId" }, { status: 400 });
  }

  const w = request.nextUrl.searchParams.get("w") ?? undefined;
  const tRaw = request.nextUrl.searchParams.get("t");
  const typeHint: MediaType | undefined =
    tRaw === "movie" || tRaw === "tv" || tRaw === "anime" ? tRaw : undefined;

  const workspace = await resolveGlobalWorkspace(w);
  const allowProxyStreams = !isRemoteRequest(await headers());
  const view = await getDetailView(tmdbId, workspace.connectedStorageId ?? undefined, typeHint, {
    allowProxyStreams,
  });

  if (!view) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const repo = getWorkflowRepository();
  const playbackTokens: Record<string, string> = {};
  const hasAuthenticatedAccount = Boolean(accountId && accountId !== "acct_unauthenticated");
  const virtualEmbyEnabled = !demo && hasAuthenticatedAccount && (await isVirtualEmbyEnabled(repo));

  if (virtualEmbyEnabled && accountId) {
    const masterToken = await ensureVirtualEmbyToken(repo, accountId);
    const mint = (itemId?: string) => {
      if (!itemId || playbackTokens[itemId]) return;
      playbackTokens[itemId] = createVirtualEmbyPlaybackToken({ masterToken, accountId, itemId });
    };
    if (view.kind === "movie") {
      mint(view.embyItemId);
    } else {
      for (const s of view.seasons) {
        for (const ep of s.episodes) {
          mint(ep.embyItemId);
        }
      }
    }
  }

  const mediaType: MediaType = view.kind === "movie" ? "movie" : (view.mediaType ?? "tv");
  const progressRows =
    accountId && accountId !== "acct_unauthenticated" && repo.listPlaybackProgress
      ? await repo.listPlaybackProgress(accountId, { tmdbId, mediaType })
      : [];

  const progressByEpisode: Record<string, EpisodePlaybackInfo> = {};
  for (const row of progressRows) {
    const posSec = row.positionTicks / PLAYBACK_TICKS_PER_SECOND;
    const durSec = row.durationTicks / PLAYBACK_TICKS_PER_SECOND;
    const hasResume = !row.played && isMeaningfulResumePosition(posSec, durSec);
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
      progressPercent: percent,
      remainingMinutes,
      lastPlayedAt: row.lastPlayedAt ?? null,
    };
  }

  const subtitles =
    accountId && accountId !== "acct_unauthenticated" && repo.listLocalSubtitles
      ? await repo.listLocalSubtitles({ accountId, tmdbId, mediaType })
      : [];

  const savedDefaults =
    accountId && accountId !== "acct_unauthenticated" && typeof repo.getAccountSetting === "function"
      ? parseSubtitleDefaultsMap(
          await repo.getAccountSetting(accountId, subtitleDefaultsSettingKey(mediaType, tmdbId)),
        )
      : {};

  let episodeCopies: EpisodeCopy[] = [];
  const selectedCopyByCode = new Map<string, EpisodeCopy>();
  if (hasAuthenticatedAccount && accountId && (repo.listEpisodeCopiesForSeasons || repo.listEpisodeCopies)) {
    const [trackedStates, storages, driveOrderRaw] = await Promise.all([
      typeof repo.listTrackedSeasonStates === "function"
        ? repo.listTrackedSeasonStates({
            accountId,
            connectedStorageId: workspace.connectedStorageId ?? null,
          })
        : Promise.resolve([]),
      typeof repo.listConnectedStorages === "function"
        ? repo.listConnectedStorages(accountId)
        : Promise.resolve([]),
      typeof repo.getAccountSetting === "function"
        ? repo.getAccountSetting(accountId, DRIVE_ORDER_SETTING_KEY)
        : Promise.resolve(null),
    ]);

    const seasonIdSet = new Set<string>();
    for (const st of trackedStates) {
      if (st.title.tmdbId !== tmdbId) continue;
      if (view.kind === "movie" ? st.title.type !== "movie" : st.title.type === "movie") continue;
      seasonIdSet.add(st.season.id);
    }
    if (view.kind === "tv") {
      for (const s of view.seasons) {
        if (s.trackedSeasonId) seasonIdSet.add(s.trackedSeasonId);
      }
    }
    const seasonIds = [...seasonIdSet];
    if (seasonIds.length > 0) {
      episodeCopies = repo.listEpisodeCopiesForSeasons
        ? await repo.listEpisodeCopiesForSeasons(seasonIds)
        : (await Promise.all(seasonIds.map((id) => repo.listEpisodeCopies!(id)))).flat();
    }

    let driveOrder: string[] = [];
    if (driveOrderRaw) {
      try {
        const parsed: unknown = JSON.parse(driveOrderRaw);
        if (Array.isArray(parsed)) {
          driveOrder = parsed.filter((v): v is string => typeof v === "string");
        }
      } catch {
        driveOrder = [];
      }
    }
    const eligibleStorages = storages.filter(
      (s) =>
        (!workspace.connectedStorageId || s.id === workspace.connectedStorageId) &&
        (allowProxyStreams || isDirectRedirectProvider(s.provider)),
    );
    const orderedStorages = sortDrivesByOrder(eligibleStorages, driveOrder);
    const driveRank = new Map<string, number>();
    orderedStorages.forEach((s, idx) => driveRank.set(s.id, idx));
    const storagesById = new Map(orderedStorages.map((s) => [s.id, s]));
    const hasCustomOrder = driveOrder.length > 0;

    const isBetterCopy = (candidate: EpisodeCopy, incumbent: EpisodeCopy): boolean => {
      const storageA = storagesById.get(candidate.storageId);
      const storageB = storagesById.get(incumbent.storageId);
      const activeA = storageA?.status === "active" ? 0 : 1;
      const activeB = storageB?.status === "active" ? 0 : 1;
      if (activeA !== activeB) return activeA < activeB;
      if (hasCustomOrder) {
        const rankA = driveRank.get(candidate.storageId) ?? 9999;
        const rankB = driveRank.get(incumbent.storageId) ?? 9999;
        if (rankA !== rankB) return rankA < rankB;
      } else {
        const redirA = storageA && isDirectRedirectProvider(storageA.provider) ? 0 : 1;
        const redirB = storageB && isDirectRedirectProvider(storageB.provider) ? 0 : 1;
        if (redirA !== redirB) return redirA < redirB;
        const rankA = driveRank.get(candidate.storageId) ?? 9999;
        const rankB = driveRank.get(incumbent.storageId) ?? 9999;
        if (rankA !== rankB) return rankA < rankB;
      }
      const sizeA = candidate.sizeBytes ?? 0;
      const sizeB = incumbent.sizeBytes ?? 0;
      if (sizeA !== sizeB) return sizeA > sizeB;
      return candidate.recordedAt.localeCompare(incumbent.recordedAt) > 0;
    };

    for (const copy of episodeCopies) {
      if (copy.fileStatus === "missing_on_drive" || copy.fileIds.length === 0 || !copy.fileIds[0]) continue;
      if (!storagesById.has(copy.storageId)) continue;
      const key = view.kind === "movie" ? "MOVIE" : copy.episodeCode;
      const previous = selectedCopyByCode.get(key);
      if (!previous || isBetterCopy(copy, previous)) {
        selectedCopyByCode.set(key, copy);
      }
    }
  }

  const driveSubtitles: Array<{
    id: string;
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
  for (const [code, copy] of selectedCopyByCode) {
    const itemId = itemIdForCode.get(code);
    if (!itemId) continue;
    const seasonNumber = view.kind === "movie" ? 0 : Number(/^S(\d+)E/.exec(code)?.[1] ?? 0);
    const rankedCopySubs = (copy.subtitleFiles ?? [])
      .map((subtitle, order) => ({
        subtitle,
        order,
        meta: parseSubtitleMetadata(subtitle.name),
        ext: subtitle.name.split(".").pop()?.toLowerCase(),
      }))
      .filter(
        (
          entry,
        ): entry is typeof entry & { ext: LocalSubtitle["ext"] } =>
          entry.ext === "srt" ||
          entry.ext === "ass" ||
          entry.ext === "ssa" ||
          entry.ext === "vtt" ||
          entry.ext === "sup",
      )
      .sort((a, b) => (a.meta.rank !== b.meta.rank ? a.meta.rank - b.meta.rank : a.order - b.order));

    for (const { subtitle, meta, ext } of rankedCopySubs) {
      const id = encodeDriveSubtitleId({
        v: 1,
        i: itemId,
        s: copy.storageId,
        m: copy.fileIds[0]!,
        f: subtitle.fileId,
      });
      driveSubtitles.push({
        id,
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
  const formattedSubtitles = formatSheetSubtitles(
    [
      ...subtitles.map((subtitle) => ({ ...subtitle, source: "local" as const, deletable: true })),
      ...driveSubtitles.map((subtitle) => ({ ...subtitle, source: "drive" as const, deletable: false })),
    ],
    savedDefaults,
  );
  const obtainedEpisodes =
    view.kind === "movie"
      ? view.obtained
        ? 1
        : 0
      : view.seasons.reduce((sum, season) => sum + season.episodes.filter((episode) => episode.obtained).length, 0);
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
  const backfillCounts =
    virtualEmbyEnabled && accountId
      ? await countUnindexedVirtualEmbySeasons(repo, accountId, { tmdbId, mediaType }).catch(() => ({
          unindexedSeasons: 0,
          unindexedMovies: 0,
          unindexedSeriesSeasons: 0,
        }))
      : { unindexedSeasons: 0, unindexedMovies: 0, unindexedSeriesSeasons: 0 };
  const repairable = virtualEmbyEnabled && backfillCounts.unindexedSeasons > 0;

  const enrichmentTargets: TmdbEnrichmentTarget[] =
    view.kind === "movie"
      ? [{ tmdbKind: "movie", tmdbId, seasonNumber: 0 }]
      : [
          { tmdbKind: "tv", tmdbId, seasonNumber: 0 },
          ...view.seasons.map((season) => ({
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
  const cachedSeasonNums = new Set(enrichmentRecords.map((record) => record.seasonNumber));
  const missingTargets = enrichmentTargets.filter((target) => !cachedSeasonNums.has(target.seasonNumber));
  if (
    missingTargets.length > 0 &&
    !demo &&
    process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb" &&
    typeof ensureVirtualEmbyTmdbEnrichment === "function" &&
    typeof repo.listTmdbEnrichments === "function"
  ) {
    const warmPromise = ensureVirtualEmbyTmdbEnrichment(missingTargets)
      .then(() => true)
      .catch(() => false);
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<false>((resolve) => {
      timeoutId = setTimeout(() => resolve(false), 2200);
    });
    const finishedInTime = await Promise.race([warmPromise, timeoutPromise]);
    if (timeoutId) clearTimeout(timeoutId);
    if (finishedInTime) {
      enrichmentRecords = await repo
        .listTmdbEnrichments(enrichmentLookupKeys)
        .catch(() => enrichmentRecords);
    }
  }

  const titleEnrichment = enrichmentRecords.find((record) => record.seasonNumber === 0 && record.titleData)?.titleData;
  const genres = titleEnrichment?.genres ?? [];
  const runtimeMinutes = titleEnrichment?.runtimeMinutes ?? null;
  const todayUtc = new Date().toISOString().slice(0, 10);

  const enrichedView: DetailView =
    view.kind === "movie"
      ? {
          ...view,
          overview: view.overview || titleEnrichment?.overview || "",
          genres,
          runtimeMinutes,
        }
      : {
          ...view,
          overview: view.overview || titleEnrichment?.overview || "",
          genres,
          runtimeMinutes,
          seasons: view.seasons.map((season) => {
            const seasonData = enrichmentRecords.find(
              (record) => record.seasonNumber === season.seasonNumber && record.seasonData,
            )?.seasonData;
            const tmdbEpByNum = new Map<number, TmdbEpisodeEnrichment>();
            for (const item of seasonData?.episodes ?? []) {
              tmdbEpByNum.set(item.episodeNumber, item);
            }

            if (season.episodes.length === 0 && !season.tracked && seasonData && seasonData.episodes.length > 0) {
              const previewEpisodes: TitleHubEpisode[] = [...seasonData.episodes]
                .sort((a, b) => a.episodeNumber - b.episodeNumber)
                .map((tmdbEp) => {
                  const code = `S${String(season.seasonNumber).padStart(2, "0")}E${String(tmdbEp.episodeNumber).padStart(2, "0")}`;
                  const airedByDate = Boolean(
                    tmdbEp.airDate && /^\d{4}-\d{2}-\d{2}$/.test(tmdbEp.airDate) && tmdbEp.airDate <= todayUtc,
                  );
                  const isAired =
                    season.latestAiredEpisode > 0
                      ? tmdbEp.episodeNumber <= season.latestAiredEpisode
                      : airedByDate;
                  return {
                    episodeCode: code,
                    title: tmdbEp.name,
                    airDate: tmdbEp.airDate,
                    airStatus: isAired ? "aired" : "unaired",
                    obtained: false,
                    metadataStatus: "confirmed",
                    verifiedFileCount: 0,
                    displayState: isAired ? "missing_aired" : "unaired",
                    realTitle: normalizeRealEpisodeTitle(tmdbEp.name, tmdbEp.episodeNumber, code),
                    stillPath: tmdbEp.stillPath,
                    overview: tmdbEp.overview?.trim() ? tmdbEp.overview.trim() : null,
                    runtimeMinutes: tmdbEp.runtimeMinutes ?? null,
                    sheetState: isAired ? "missing_aired" : "unaired",
                  };
                });
              return {
                ...season,
                episodes: previewEpisodes,
              };
            }

            return {
              ...season,
              episodes: season.episodes.map((ep) => {
                const epNum = Number(
                  /E(\d+)$/i.exec(ep.episodeCode)?.[1] ?? /(\d+)$/.exec(ep.episodeCode)?.[1] ?? 0,
                );
                const tmdbEp = epNum > 0 ? tmdbEpByNum.get(epNum) : undefined;
                const realTitle =
                  normalizeRealEpisodeTitle(tmdbEp?.name, epNum, ep.episodeCode) ??
                  normalizeRealEpisodeTitle(ep.title, epNum, ep.episodeCode);
                const airDate = tmdbEp?.airDate ?? ep.airDate ?? null;
                const stillPath = tmdbEp?.stillPath ?? null;
                const overview = tmdbEp?.overview?.trim() ? tmdbEp.overview.trim() : null;
                const epRuntimeMinutes = tmdbEp?.runtimeMinutes ?? null;
                const hasPlayToken = Boolean(ep.embyItemId && playbackTokens[ep.embyItemId]);
                const isAhead =
                  ep.obtained &&
                  (ep.displayState === "provider_ahead" ||
                    (season.latestAiredEpisode > 0 && epNum > season.latestAiredEpisode) ||
                    ep.airStatus === "unaired");
                const isUnaired =
                  !ep.obtained &&
                  (ep.airStatus === "unaired" ||
                    ep.displayState === "unaired" ||
                    (ep.airStatus !== "aired" &&
                      Boolean(airDate && /^\d{4}-\d{2}-\d{2}$/.test(airDate) && airDate > todayUtc)));
                const sheetState: SheetEpisodeDisplayState = ep.allMissingOnDrive
                  ? "missing_on_drive"
                  : ep.obtained && !hasPlayToken && repairable
                    ? "preparing"
                    : isAhead
                      ? "provider_ahead"
                      : ep.obtained
                        ? "playable"
                        : isUnaired
                          ? "unaired"
                          : "missing_aired";
                return {
                  ...ep,
                  realTitle,
                  airDate,
                  stillPath,
                  overview,
                  runtimeMinutes: epRuntimeMinutes,
                  sheetState,
                };
              }),
            };
          }),
        };

  return NextResponse.json<MediaSheetResponse>(
    {
      view: enrichedView,
      genres,
      runtimeMinutes,
      playbackTokens,
      subtitleCount: formattedSubtitles.length,
      subtitles: formattedSubtitles,
      progressByEpisode,
      isDemo: demo,
      virtualEmbyEnabled,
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

type SheetSubtitleInput = Pick<LocalSubtitle, "id" | "isForced" | "title" | "fileName" | "seasonNumber" | "episodeCode" | "language" | "isHearingImpaired"> & { ext: string; source: "local" | "drive"; deletable: boolean };

function formatSheetSubtitles(
  subtitles: readonly SheetSubtitleInput[],
  savedDefaults: Record<string, string> = {},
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
      source: sub.source ?? "local",
      deletable: sub.source !== "drive",
    };
  });
}
