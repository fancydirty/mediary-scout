import {
  getStorageBrand,
  isQueueClaimableKind,
  isRegisteredStorageProvider,
  landedSize,
  type NotificationEvent,
  type TrackedSeasonState,
} from "@media-track/workflow";
import {
  getCinemaLibraryData,
  isCinemaEntryPlayable,
  type CinemaPosterEntry,
} from "../cinema-library";
import { loadCueBrainDocs, type CueBrainDocRecord } from "../cue/brain-files";
import { isDemoMode } from "../demo-mode";
import { collapseToRanges } from "../episode-ranges";
import {
  getCurrentAccountId,
  getWorkflowRepository,
  resolveGlobalWorkspace,
} from "../workflow-runtime";
import {
  listCollections,
  resolveCollectionLiveStatus,
  type CollectionView,
} from "./collections";
import {
  CUE_FEED_EDITION_SETTING_KEY,
  generateCueEdition,
  parseStoredCueEdition,
  resolveEditionLiveStatus,
  type CueEditionView,
} from "./edition";

export const FEED_TIMELINE_PAST_DAYS = 7;
export const FEED_TIMELINE_FUTURE_DAYS = 3;

const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;
const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

const LANDED_REPORTLESS_KINDS = new Set([
  "series_initialized",
  "package_initialized",
  "tracking_initialized",
  "episodes_restored",
  "tracking_completed",
  "replacement_done",
]);

export interface FeedLandedItem {
  key: string;
  tmdbId: number | null;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  seasonLabel: string | null;
  year: number | null;
  posterPath: string | null;
  summary: string;
  addedEpisodeBadge: string | null;
  driveLabels: string[];
  sizeLabel: string | null;
  playable: boolean;
  createdAt: string;
}

export interface FeedAttentionItem {
  key: string;
  notificationId: string;
  workflowRunId: string;
  tmdbId: number | null;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  seasonLabel: string | null;
  posterPath: string | null;
  summary: string;
  missingBadge: string | null;
  kind: "partial" | "no_coverage" | "transfer_failed" | "failed" | "foreign_work";
  retriableRunId?: string | undefined;
  foreignWorkHref?: string | undefined;
  createdAt: string;
}

export interface FeedScheduledItem {
  key: string;
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  posterPath: string | null;
  label: string;
  obtained: boolean;
  playable: boolean;
}

export interface FeedTimelineDay {
  /** YYYY-MM-DD in Asia/Shanghai */
  dateIso: string;
  /** Day offset from Today (-7 .. +3) */
  offset: number;
  dayNumber: number;
  weekdayLabel: string;
  relativeSubtitle: string | null;
  isToday: boolean;
  isFuture: boolean;
  /** Total real items on this day (`landed + attention + scheduled`). Badge shown ONLY when > 0. */
  badgeCount: number;
  landed: FeedLandedItem[];
  attention: FeedAttentionItem[];
  scheduled: FeedScheduledItem[];
}

export interface FeedPageData {
  storageId?: string | undefined;
  libraryCount: number;
  hasSpaceAttention: boolean;
  timelineDays: FeedTimelineDay[];
  collections: CollectionView[];
  edition: CueEditionView | null;
  editionNeedsLazyLoad: boolean;
  proactiveDoc: CueBrainDocRecord;
  userDoc: CueBrainDocRecord;
  isDemo: boolean;
}

export function shanghaiDateIso(baseMs: number, offsetDays: number): {
  dateIso: string;
  dayNumber: number;
  weekdayLabel: string;
} {
  const shifted = new Date(baseMs + SHANGHAI_OFFSET_MS + offsetDays * 86_400_000);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth() + 1;
  const d = shifted.getUTCDate();
  const dow = shifted.getUTCDay();
  return {
    dateIso: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
    dayNumber: d,
    weekdayLabel: WEEKDAYS_ZH[dow] ?? "周",
  };
}

export function shanghaiDateKeyFromIso(iso: string): string | null {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const shifted = new Date(ts + SHANGHAI_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth() + 1;
  const d = shifted.getUTCDate();
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function formatFeedFailureReason(raw: string): string {
  const normalized = raw
    .replace(/设置\s*→\s*网盘连接/g, "设置 → 网盘")
    .replace(/「网盘连接」/g, "「设置 → 网盘」")
    .trim();
  if (!normalized) return "获取受阻，可点击重试或让影伴协助换源";

  const looksLikeRawSdkError =
    /failed after \d+ attempts|last error:|provider returned error|ai_retryerror|ai_apicallerror|invalid json response|no output generated|headers timeout|fetch failed|econnrefused|econnreset|etimedout|enotfound|bad gateway|service unavailable|too many requests|\bhttp\s*(?:401|403|429|500|502|503|504)\b|\bstatus\s*(?:401|403|429|500|502|503|504)\b/i.test(
      normalized,
    );
  if (!looksLikeRawSdkError) return normalized;

  if (/\b429\b|too many requests|rate\s*limit|quota/i.test(normalized)) {
    return "模型请求触发限流，可稍后重试";
  }
  if (/\b(?:401|403)\b|unauthorized|invalid.*api[_\s-]?key|authentication/i.test(normalized)) {
    return "模型鉴权未通过，请在「设置 → AI 与服务」核对密钥";
  }
  if (/\b(?:500|502|503|504)\b|bad gateway|service unavailable|overloaded/i.test(normalized)) {
    return "上游服务暂时波动，下次巡检会自动重试";
  }
  if (/timeout|timed out|aborterror|etimedout|headers timeout/i.test(normalized)) {
    return "上游响应超时，可点击重试";
  }
  if (/econnrefused|econnreset|enotfound|fetch failed|network/i.test(normalized)) {
    return "网络连接短暂波动，可稍后重试";
  }
  return "处理过程遇到临时异常，可点击重试";
}

function mediaNamespaceKey(mediaType: string, tmdbId: number): string {
  return `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

function formatEpisodeBadgeCode(seasonNumber: number, rawCode: string): string {
  const trimmed = rawCode.trim();
  const sxeMatch = trimmed.match(/^S0*(\d+)E0*(\d+)$/i);
  if (sxeMatch) {
    return `S${String(Number(sxeMatch[1])).padStart(2, "0")}E${String(Number(sxeMatch[2])).padStart(2, "0")}`;
  }
  const eOnlyMatch = trimmed.match(/^E0*(\d+)$/i);
  if (eOnlyMatch) {
    return `S${String(seasonNumber).padStart(2, "0")}E${String(Number(eOnlyMatch[1])).padStart(2, "0")}`;
  }
  return `S${String(seasonNumber).padStart(2, "0")} ${trimmed}`;
}

export interface BuildFeedTimelineInput {
  trackedStates: readonly TrackedSeasonState[];
  posterEntries?: readonly Pick<
    CinemaPosterEntry,
    "tmdbId" | "type" | "title" | "year" | "posterPath" | "state" | "obtainedEpisodes"
  >[];
  notifications: readonly NotificationEvent[];
  retriableRunIds?: ReadonlySet<string>;
  driveLabelById?: ReadonlyMap<string, string>;
  storageId?: string | undefined;
  nowMs?: number | undefined;
}

/**
 * Pure server-side 11-day timeline builder (`-7 .. 今天 .. +3` in Asia/Shanghai):
 * - Past & Today (`-7 .. 0`): deduplicated war-report of real notifications (`landed` & `attention`),
 *   plus Today's scheduled episodes/releases from `trackedStates`.
 * - Future (`+1 .. +3`): strictly REAL `EpisodeState.airDate` and `MediaTitle.releaseDate`
 *   (zero fabricated dates, zero legacy watch jargon, zero dead empty cells).
 */
export function buildFeedTimelineDays(input: BuildFeedTimelineInput): FeedTimelineDay[] {
  const nowMs = input.nowMs ?? Date.now();
  const retriableRunIds = input.retriableRunIds ?? new Set<string>();
  const driveLabelById = input.driveLabelById ?? new Map<string, string>();
  const wSuffix = input.storageId ? `?w=${encodeURIComponent(input.storageId)}` : "";

  const days: FeedTimelineDay[] = [];
  const dayByIso = new Map<string, FeedTimelineDay>();

  for (let offset = -FEED_TIMELINE_PAST_DAYS; offset <= FEED_TIMELINE_FUTURE_DAYS; offset += 1) {
    const info = shanghaiDateIso(nowMs, offset);
    const relativeSubtitle =
      offset === -1 ? "昨天" : offset === 1 ? "明天" : null;
    const day: FeedTimelineDay = {
      dateIso: info.dateIso,
      offset,
      dayNumber: info.dayNumber,
      weekdayLabel: offset === 0 ? "今天" : info.weekdayLabel,
      relativeSubtitle,
      isToday: offset === 0,
      isFuture: offset > 0,
      badgeCount: 0,
      landed: [],
      attention: [],
      scheduled: [],
    };
    days.push(day);
    dayByIso.set(info.dateIso, day);
  }

  // Lookup tables from trackedStates & posterEntries for poster backfill, mediaType, & playability
  const metaByKey = new Map<
    string,
    {
      tmdbId: number;
      mediaType: "movie" | "tv" | "anime";
      title: string;
      year: number | null;
      posterPath: string | null;
      playable: boolean;
    }
  >();
  const metaByTmdbId = new Map<
    number,
    {
      tmdbId: number;
      mediaType: "movie" | "tv" | "anime";
      title: string;
      year: number | null;
      posterPath: string | null;
      playable: boolean;
    }
  >();
  const metaByTitleName = new Map<
    string,
    {
      tmdbId: number;
      mediaType: "movie" | "tv" | "anime";
      title: string;
      year: number | null;
      posterPath: string | null;
      playable: boolean;
    }
  >();

  for (const state of input.trackedStates) {
    const key = mediaNamespaceKey(state.title.type, state.title.tmdbId);
    const hasObtained = state.episodes.some((ep) => ep.obtained);
    const prev = metaByKey.get(key);
    const yearMatch = state.title.releaseDate ? /^(\d{4})/.exec(state.title.releaseDate) : null;
    const merged = {
      tmdbId: state.title.tmdbId,
      mediaType: state.title.type,
      title: state.title.title,
      year: prev?.year ?? (yearMatch ? Number(yearMatch[1]) : null),
      posterPath: prev?.posterPath ?? state.title.posterPath ?? null,
      playable: Boolean(prev?.playable || hasObtained),
    };
    metaByKey.set(key, merged);
    if (!metaByTmdbId.has(state.title.tmdbId)) {
      metaByTmdbId.set(state.title.tmdbId, merged);
    }
    metaByTitleName.set(state.title.title, merged);
  }

  for (const entry of input.posterEntries ?? []) {
    const key = mediaNamespaceKey(entry.type, entry.tmdbId);
    const playable = isCinemaEntryPlayable(entry);
    const prev = metaByKey.get(key);
    const merged = {
      tmdbId: entry.tmdbId,
      mediaType: entry.type,
      title: entry.title,
      year: entry.year || prev?.year || null,
      posterPath: entry.posterPath ?? prev?.posterPath ?? null,
      playable: Boolean(playable || prev?.playable),
    };
    metaByKey.set(key, merged);
    metaByTmdbId.set(entry.tmdbId, merged);
    metaByTitleName.set(entry.title, merged);
  }

  // Bucket real non-routine notifications into Past & Today (`offset <= 0`)
  const notifsByDate = new Map<string, NotificationEvent[]>();
  const sortedNotifs = [...input.notifications]
    .filter((n) => n.kind !== "already_current")
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));

  for (const notif of sortedNotifs) {
    const dateKey = shanghaiDateKeyFromIso(notif.createdAt);
    if (!dateKey) continue;
    const targetDay = dayByIso.get(dateKey);
    if (!targetDay || targetDay.isFuture) continue;
    const bucket = notifsByDate.get(dateKey) ?? [];
    bucket.push(notif);
    notifsByDate.set(dateKey, bucket);
  }

  for (const [dateKey, dayNotifs] of notifsByDate) {
    const day = dayByIso.get(dateKey);
    if (!day) continue;

    // Group notifications on the same day by subject (`mediaKey|season` or `title|season` or `foreign:runId`)
    const groups = new Map<string, NotificationEvent[]>();
    for (const notif of dayNotifs) {
      let subjectKey: string;
      if (notif.kind === "foreign_work_detected") {
        subjectKey = `foreign:${notif.workflowRunId || notif.id}`;
      } else {
        const rep = notif.report;
        const resolvedMeta =
          rep?.tmdbId && rep.mediaType
            ? metaByKey.get(mediaNamespaceKey(rep.mediaType, rep.tmdbId))
            : rep?.tmdbId
              ? metaByTmdbId.get(rep.tmdbId)
              : metaByTitleName.get(rep?.titleName ?? notif.title);
        const identity = resolvedMeta
          ? `${resolvedMeta.mediaType}:${resolvedMeta.tmdbId}`
          : rep?.tmdbId
            ? `${rep.mediaType ?? "media"}:${rep.tmdbId}`
            : `title:${(rep?.titleName ?? notif.title).trim()}`;
        const seasonPart = rep?.seasonLabel?.trim() ?? "";
        subjectKey = `${identity}|${seasonPart}`;
      }
      const list = groups.get(subjectKey) ?? [];
      list.push(notif);
      groups.set(subjectKey, list);
    }

    for (const [subjectKey, list] of groups) {
      const latest = list[0]!; // sorted desc by createdAt
      const rep = latest.report;
      const meta =
        rep?.tmdbId && rep.mediaType
          ? metaByKey.get(mediaNamespaceKey(rep.mediaType, rep.tmdbId))
          : rep?.tmdbId
            ? metaByTmdbId.get(rep.tmdbId)
            : metaByTitleName.get(rep?.titleName ?? latest.title);

      const resolvedTmdbId = rep?.tmdbId ?? meta?.tmdbId ?? null;
      const resolvedMediaType: "movie" | "tv" | "anime" =
        rep?.mediaType ?? meta?.mediaType ?? "movie";
      const resolvedTitle = rep?.titleName ?? meta?.title ?? latest.title;
      const resolvedPoster = rep?.posterPath ?? meta?.posterPath ?? null;
      const resolvedYear = rep?.year ?? meta?.year ?? null;
      const seasonLabel = rep?.seasonLabel ?? null;

      if (latest.kind === "foreign_work_detected") {
        day.attention.push({
          key: `${dateKey}:${subjectKey}`,
          notificationId: latest.id,
          workflowRunId: latest.workflowRunId,
          tmdbId: resolvedTmdbId,
          mediaType: resolvedMediaType,
          title: resolvedTitle,
          seasonLabel,
          posterPath: resolvedPoster,
          summary: formatFeedFailureReason(latest.body) || "检测到非目标影片文件，请确认是否入库",
          missingBadge: null,
          kind: "foreign_work",
          foreignWorkHref: `/foreign-work/${encodeURIComponent(latest.workflowRunId)}${wSuffix}`,
          createdAt: latest.createdAt,
        });
        continue;
      }

      // Merge all `newlyObtained` episodes across same-day runs for this show/season
      const mergedNewlyCodes: string[] = [];
      const seenCodes = new Set<string>();
      for (const item of list) {
        for (const code of item.report?.newlyObtained ?? []) {
          const clean = code.trim();
          if (clean && !seenCodes.has(clean)) {
            seenCodes.add(clean);
            mergedNewlyCodes.push(clean);
          }
        }
      }
      const addedRanges = collapseToRanges(mergedNewlyCodes);
      const addedBadge = addedRanges.length > 0 ? addedRanges.slice(0, 3).join(" · ") : null;

      const missingRanges = rep?.realMissing?.length
        ? collapseToRanges([...new Set(rep.realMissing)])
        : [];
      const missingBadge = missingRanges.length > 0 ? missingRanges.slice(0, 3).join(" · ") : null;

      const isLanded =
        mergedNewlyCodes.length > 0 ||
        rep?.status === "complete" ||
        rep?.status === "acquired" ||
        rep?.status === "replaced" ||
        (rep?.status === "airing" && latest.kind !== "no_coverage" && latest.kind !== "transfer_failed") ||
        (!rep && LANDED_REPORTLESS_KINDS.has(latest.kind));

      if (isLanded) {
        let summary: string;
        if (rep?.status === "replaced" || latest.kind === "replacement_done") {
          summary = rep?.lines[0]?.trim() || "已更换更高清片源版本";
        } else if (rep?.status === "complete") {
          summary = addedBadge ? `新增 ${addedBadge} · 全季已收齐` : "全季已收齐";
        } else if (rep?.status === "acquired") {
          summary = resolvedMediaType === "movie" ? "高清片源已就位" : addedBadge ? `新增 ${addedBadge}` : "已入库可播放";
        } else if (addedBadge) {
          summary = missingBadge
            ? `新增 ${addedBadge} · 缺 ${missingBadge} 待补`
            : rep?.status === "airing"
              ? `新增 ${addedBadge} · 已跟至最新`
              : `新增 ${addedBadge}`;
        } else {
          summary = rep?.lines[0]?.trim() || latest.body.trim() || "已同步至最新集数";
        }

        const fallbackDrive =
          latest.connectedStorageId ? driveLabelById.get(latest.connectedStorageId) : undefined;
        const driveLabels =
          rep?.driveLabels && rep.driveLabels.length > 0
            ? rep.driveLabels
            : fallbackDrive
              ? [fallbackDrive]
              : [];
        const sizeInfo = rep ? landedSize(rep) : null;

        day.landed.push({
          key: `${dateKey}:${subjectKey}`,
          tmdbId: resolvedTmdbId,
          mediaType: resolvedMediaType,
          title: resolvedTitle,
          seasonLabel,
          year: resolvedYear,
          posterPath: resolvedPoster,
          summary,
          addedEpisodeBadge: addedBadge,
          driveLabels,
          sizeLabel: sizeInfo ? sizeInfo.value : null,
          playable: Boolean(
            meta?.playable ||
              rep?.status === "complete" ||
              rep?.status === "acquired" ||
              mergedNewlyCodes.length > 0,
          ),
          createdAt: latest.createdAt,
        });
        continue;
      }

      // Otherwise classify as `attention` (`partial` / `no_coverage` / `transfer_failed` / `failed`)
      const isTransferOrFailed =
        latest.kind === "transfer_failed" ||
        rep?.status === "failed" ||
        rep?.status === "retrying";
      const isNoCoverage =
        latest.kind === "no_coverage" || rep?.status === "no_coverage";
      const attKind: FeedAttentionItem["kind"] = isTransferOrFailed
        ? latest.kind === "transfer_failed"
          ? "transfer_failed"
          : "failed"
        : isNoCoverage
          ? "no_coverage"
          : "partial";

      const rawLine =
        rep?.lines.find((l) => l.trim() && l.trim() !== "获取失败")?.trim() ||
        latest.body.trim();

      let summary: string;
      if (attKind === "partial") {
        summary = missingBadge
          ? `缺 ${missingBadge} 暂未出源`
          : rawLine
            ? formatFeedFailureReason(rawLine)
            : "部分已播集数暂未搜到片源";
      } else if (attKind === "no_coverage") {
        summary = missingBadge
          ? `${missingBadge} 暂未搜到可用片源`
          : "暂未搜到可用片源，后续巡检继续跟进";
      } else {
        summary = formatFeedFailureReason(rawLine);
      }

      const retriableRunId =
        latest.workflowRunId && retriableRunIds.has(latest.workflowRunId)
          ? latest.workflowRunId
          : undefined;

      day.attention.push({
        key: `${dateKey}:${subjectKey}`,
        notificationId: latest.id,
        workflowRunId: latest.workflowRunId,
        tmdbId: resolvedTmdbId,
        mediaType: resolvedMediaType,
        title: resolvedTitle,
        seasonLabel,
        posterPath: resolvedPoster,
        summary,
        missingBadge: missingBadge ? `缺 ${missingBadge}` : null,
        kind: attKind,
        ...(retriableRunId ? { retriableRunId } : {}),
        createdAt: latest.createdAt,
      });
    }
  }

  // Populate Today (`offset === 0`) & Future (`+1 .. +3`) scheduled releases/episodes from REAL `trackedStates`
  const scheduledGroupsByDate = new Map<
    string,
    Map<
      string,
      {
        tmdbId: number;
        mediaType: "movie" | "tv" | "anime";
        title: string;
        posterPath: string | null;
        isMovie: boolean;
        codes: string[];
        allObtained: boolean;
        anyPlayable: boolean;
      }
    >
  >();

  for (const state of input.trackedStates) {
    const { title, season, episodes } = state;
    const meta = metaByKey.get(mediaNamespaceKey(title.type, title.tmdbId));
    const posterPath = title.posterPath ?? meta?.posterPath ?? null;

    if (title.type === "movie") {
      if (!title.releaseDate) continue;
      const dateStr = title.releaseDate.slice(0, 10);
      const day = dayByIso.get(dateStr);
      if (!day || day.offset < 0) continue; // Only Today (0) and Future (+1..+3)
      let byShow = scheduledGroupsByDate.get(dateStr);
      if (!byShow) {
        byShow = new Map();
        scheduledGroupsByDate.set(dateStr, byShow);
      }
      const key = `movie:${title.tmdbId}`;
      if (!byShow.has(key)) {
        const obtained = episodes.some((e) => e.obtained);
        byShow.set(key, {
          tmdbId: title.tmdbId,
          mediaType: "movie",
          title: title.title,
          posterPath,
          isMovie: true,
          codes: [],
          allObtained: obtained,
          anyPlayable: Boolean(obtained || meta?.playable),
        });
      }
      continue;
    }

    for (const ep of episodes) {
      if (!ep.airDate) continue;
      const dateStr = ep.airDate.slice(0, 10);
      const day = dayByIso.get(dateStr);
      if (!day || day.offset < 0) continue; // Only Today (0) and Future (+1..+3)
      let byShow = scheduledGroupsByDate.get(dateStr);
      if (!byShow) {
        byShow = new Map();
        scheduledGroupsByDate.set(dateStr, byShow);
      }
      const showKey = `${title.type}:${title.tmdbId}:s${season.seasonNumber}`;
      const formattedCode = formatEpisodeBadgeCode(season.seasonNumber, ep.episodeCode);
      const existing = byShow.get(showKey);
      if (!existing) {
        byShow.set(showKey, {
          tmdbId: title.tmdbId,
          mediaType: title.type,
          title: title.title,
          posterPath,
          isMovie: false,
          codes: [formattedCode],
          allObtained: ep.obtained,
          anyPlayable: Boolean(ep.obtained || meta?.playable),
        });
      } else {
        if (!existing.codes.includes(formattedCode)) {
          existing.codes.push(formattedCode);
        }
        existing.allObtained = existing.allObtained && ep.obtained;
        existing.anyPlayable = existing.anyPlayable || ep.obtained;
      }
    }
  }

  for (const [dateStr, byShow] of scheduledGroupsByDate) {
    const day = dayByIso.get(dateStr);
    if (!day) continue;

    // On Today (`offset === 0`), avoid duplicating titles that already produced a `landed` or `attention` card today
    const alreadyReportedToday = new Set<string>();
    if (day.isToday) {
      for (const item of day.landed) {
        if (item.tmdbId != null) {
          alreadyReportedToday.add(mediaNamespaceKey(item.mediaType, item.tmdbId));
        }
      }
      for (const item of day.attention) {
        if (item.tmdbId != null) {
          alreadyReportedToday.add(mediaNamespaceKey(item.mediaType, item.tmdbId));
        }
      }
    }

    for (const [groupKey, group] of byShow) {
      const nsKey = mediaNamespaceKey(group.mediaType, group.tmdbId);
      if (day.isToday && alreadyReportedToday.has(nsKey)) {
        continue;
      }
      const collapsed = group.isMovie ? [] : collapseToRanges(group.codes);
      const codeText = collapsed.join(" · ");
      const label = group.isMovie
        ? group.allObtained
          ? "已入库"
          : day.isToday
            ? "今日院线 / 流媒体上映"
            : "院线 / 流媒体上映"
        : group.allObtained
          ? `已入库 ${codeText}`
          : day.isToday
            ? `今日排期 · 更新 ${codeText}`
            : `更新 ${codeText}`;

      day.scheduled.push({
        key: `${dateStr}:sched:${groupKey}`,
        tmdbId: group.tmdbId,
        mediaType: group.mediaType,
        title: group.title,
        posterPath: group.posterPath,
        label,
        obtained: group.allObtained,
        playable: group.anyPlayable,
      });
    }
  }

  for (const day of days) {
    day.badgeCount = day.landed.length + day.attention.length + day.scheduled.length;
  }

  return days;
}

export async function getFeedPageData(storageId?: string): Promise<FeedPageData> {
  const repo = getWorkflowRepository();
  const demo = isDemoMode();
  const [workspace, accountId] = await Promise.all([
    resolveGlobalWorkspace(storageId),
    getCurrentAccountId(),
  ]);
  const activeStorageId = workspace.activeStorageId ?? undefined;
  const isAuth = Boolean(accountId && accountId !== "acct_unauthenticated");
  const eightDaysAgoIso = new Date(Date.now() - 8 * 86_400_000).toISOString();

  const [lib, feedNotifications, activeRuns, storedCollections, brainDocs, rawCachedEdition] =
    await Promise.all([
      getCinemaLibraryData(activeStorageId),
      isAuth
        ? repo
            .listNotifications({
              limit: 120,
              accountId,
              connectedStorageId: workspace.connectedStorageId,
              since: eightDaysAgoIso,
            })
            .catch(() => [])
        : Promise.resolve([]),
      isAuth
        ? repo
            .listActiveWorkflowRuns({
              accountId,
              connectedStorageId: workspace.connectedStorageId,
            })
            .catch(() => [])
        : Promise.resolve([]),
      isAuth ? listCollections(repo, accountId).catch(() => []) : Promise.resolve([]),
      loadCueBrainDocs(repo, accountId),
      isAuth && !demo
        ? repo.getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY).catch(() => null)
        : Promise.resolve(null),
    ]);

  const driveLabelById = new Map<string, string>();
  for (const s of lib.rawStorages) {
    const nickname = s.label?.trim();
    const brandName = isRegisteredStorageProvider(s.provider)
      ? getStorageBrand(s.provider).label.replace(/\s*(?:网盘|云盘)$/, "")
      : s.provider;
    driveLabelById.set(s.id, nickname || brandName);
  }

  // Check retriability for failed/transfer_failed notifications in the 8-day window
  const candidateFailedRunIds = new Set<string>();
  for (const n of feedNotifications) {
    if (
      n.workflowRunId &&
      (n.kind === "transfer_failed" || n.report?.status === "failed")
    ) {
      candidateFailedRunIds.add(n.workflowRunId);
    }
  }

  const retriableRunIds = new Set<string>();
  if (isAuth && candidateFailedRunIds.size > 0) {
    const snapshots = await Promise.all(
      [...candidateFailedRunIds].slice(0, 24).map((runId) =>
        repo.getWorkflowRunSnapshot(runId, accountId).catch(() => null),
      ),
    );
    for (const snap of snapshots) {
      if (
        snap &&
        snap.workflowRun.status === "failed" &&
        isQueueClaimableKind(snap.workflowRun.kind)
      ) {
        retriableRunIds.add(snap.workflowRun.id);
      }
    }
  }

  const activeRunTmdbKeys = new Set<string>();
  for (const r of activeRuns) {
    activeRunTmdbKeys.add(mediaNamespaceKey(r.title.type, r.title.tmdbId));
  }
  for (const ip of lib.inProgress) {
    activeRunTmdbKeys.add(mediaNamespaceKey(ip.type, ip.tmdbId));
  }

  const timelineDays = buildFeedTimelineDays({
    trackedStates: lib.rawTrackedStates,
    posterEntries: lib.posterEntries,
    notifications: feedNotifications,
    retriableRunIds,
    driveLabelById,
    storageId: activeStorageId,
  });

  const collections = resolveCollectionLiveStatus(
    storedCollections,
    lib.posterEntries,
    activeRunTmdbKeys,
  );

  // Instant 0ms edition when cached! When uncached in production, let client fetch `/api/feed/edition`
  // asynchronously so `/feed` SSR never blocks on a cold LLM call.
  const cachedEdition = parseStoredCueEdition(rawCachedEdition);
  let editionView: CueEditionView | null = null;
  let editionNeedsLazyLoad = false;

  if (cachedEdition && cachedEdition.units.length > 0) {
    editionView = resolveEditionLiveStatus(cachedEdition, lib.posterEntries, activeRunTmdbKeys);
  } else if (demo) {
    const demoEdition = await generateCueEdition({
      repo,
      accountId,
      trackedStates: lib.rawTrackedStates,
      progressRows: lib.rawProgressRows,
      libraryEntries: lib.posterEntries,
      notifications: feedNotifications,
      accesses: [],
      skipLlm: true,
    });
    editionView = resolveEditionLiveStatus(demoEdition, lib.posterEntries, activeRunTmdbKeys);
  } else if (isAuth) {
    editionNeedsLazyLoad = true;
  }

  const proactiveDoc =
    brainDocs.find((d) => d.id === "proactive") ?? brainDocs[0]!;
  const userDoc =
    brainDocs.find((d) => d.id === "user") ?? brainDocs[0]!;

  return {
    storageId: activeStorageId,
    libraryCount: lib.libraryCount,
    hasSpaceAttention: lib.hasSpaceAttention,
    timelineDays,
    collections,
    edition: editionView,
    editionNeedsLazyLoad,
    proactiveDoc,
    userDoc,
    isDemo: demo,
  };
}
