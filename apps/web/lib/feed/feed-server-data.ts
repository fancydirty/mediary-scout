import { createHash } from "node:crypto";
import {
  hasNonLlmUpstreamCause,
  isLlmAuthError,
  isLlmQuotaError,
  isLlmRateLimitError,
  isQueueClaimableKind,
  isUserVisibleWorkflowKind,
  isTmdbEnrichmentFresh,
  landedSize,
  seasonGapLine,
  userMessageDrive,
  type NotificationEvent,
  type TmdbEnrichmentRecord,
  type TmdbEnrichmentTarget,
  type TrackedSeasonState,
} from "@media-track/workflow";
import {
  getCinemaLibraryData,
  isCinemaEntryPlayable,
  type CinemaPosterEntry,
} from "../cinema-library";
import { readViewerDriveAccess, readViewerFeedDigest, viewerFrozenDrives } from "../sync/viewer-activity";
import { canManageCinema } from "../sync/access";
import { closedNotices, deviceInventory, existingVersion, laterSeasonCompletion, noticeIntent, noticeScope, type DeviceInventory } from "./inventory";
import { markTimelineActions, mergeViewerTimeline } from "./viewer-timeline";
import { formatReplaceOutcomeCopy, indexOutcomes, populateReleaseCalendar, recoveryNote } from "./episode-outcomes";
import type { CueNotice } from "@media-track/workflow/sync";
import { readyCueNotice } from "../cue/ready-notice";
import { readCueAutoRecommendations } from "./cue-auto-recommendations";
import { legacyBrainDocs } from "../cue/brain-files";
import { loadCueWorkspace } from "../cue/cue-workspace";
import { curationNotes } from "../cue/workspace-memory";
import { isDemoMode } from "../demo-mode";
import { settingsDriveId, settingsDriveLabel } from "../settings-drive";
import { collapseToRanges, formatDisplayEpisodeCode, parseDisplaySeasonNumber, parseEpisodeCodeParts, reportedMissingEpisodes } from "../episode-ranges";
import {
  buildNotificationDriveLookups,
  hasLandedContent,
  isInitializedWithFiles,
  isReportlessLanded,
  resolveDestinationDriveLabels,
} from "../notification-drive-labels";
import {
  ensureVirtualEmbyTmdbEnrichment,
  getCurrentAccountId,
  getWorkflowRepository,
} from "../workflow-runtime";
import {
  listCollections,
  resolveCollectionLiveStatus,
  type CollectionView,
} from "./collections";
import {
  CUE_FEED_DISMISSED_SETTING_KEY,
  CUE_FEED_EDITION_SETTING_KEY,
  computeCueEditionPreferenceFingerprint,
  hasSubstantivePlaybackProgress,
  generateCueEdition,
  parseStoredCueEdition,
  reconcileCachedCueEditionForRead,
  resolveEditionLiveStatus,
  type CueEditionView,
} from "./edition";

export const FEED_TIMELINE_PAST_DAYS = 7;
export const FEED_TIMELINE_FUTURE_DAYS = 3;

const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;
const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const MAX_FEED_SEASON_ENRICHMENT_WARM = 8;
interface FeedPosition {
  seasonNumber?: number;
  episodeNumber?: number;
}

// Only canonical inventory codes can identify a playback target. A combined
// batch may identify a season, but it doesn't pick an episode for the viewer.
function feedPosition(season: number | null, codes: readonly string[]): FeedPosition {
  let seasonNumber = season;
  const episodes = new Set<number>();
  let complete = true;
  for (const code of codes) {
    const match = /^(?:S(\d+))?E(\d+)$/i.exec(code.trim());
    const s = match?.[1] ? Number(match[1]) : season;
    const n = Number(match?.[2]);
    if (s && seasonNumber && s !== seasonNumber) return {};
    if (!s || !Number.isSafeInteger(s) || !n || !Number.isSafeInteger(n)) {
      complete = false;
      continue;
    }
    seasonNumber = s;
    episodes.add(n);
  }
  if (!seasonNumber || !Number.isSafeInteger(seasonNumber) || seasonNumber < 1) return {};
  if (!complete || episodes.size !== 1) return { seasonNumber };
  return { seasonNumber, episodeNumber: [...episodes][0]! };
}

interface FeedProblem {
  needsAction?: boolean;
  trigger?: "user" | "scheduled";
  intent?: "explicit" | "replace";
}

export interface FeedLandedItem extends FeedPosition, FeedProblem {
  complete?: true;
  partial?: true;
  key: string;
  notificationId?: string | undefined;
  workflowRunId?: string | undefined;
  tmdbId: number | null;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  seasonLabel: string | null;
  year: number | null;
  posterPath: string | null;
  summary: string;
  followUp?: string;
  statusNote?: string | null | undefined;
  addedEpisodeBadge: string | null;
  addedRanges: string[];
  missingRanges: string[];
  agentLines: string[];
  selectionPreference?: string | null | undefined;
  retriableRunId?: string | undefined;
  driveLabels: string[];
  sizeLabel: string | null;
  playable: boolean;
  createdAt: string;
}

export interface FeedAttentionItem extends FeedProblem {
  resolved?: boolean;
  resolvedByInventory?: boolean;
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
  missingRanges: string[];
  agentLines: string[];
  selectionPreference?: string | null | undefined;
  kind: "partial" | "no_coverage" | "transfer_failed" | "failed" | "retrying" | "foreign_work";
  retriableRunId?: string | undefined;
  foreignWorkHref?: string | undefined;
  createdAt: string;
}

export interface FeedScheduledItem extends FeedPosition {
  key: string;
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  posterPath: string | null;
  label: string;
  obtained: boolean;
  playable: boolean;
}

export interface FeedRoutineCheckedItem {
  key: string;
  tmdbId: number | null;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  seasonLabel: string | null;
  line: string;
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
  routineChecked: FeedRoutineCheckedItem[];
  routineTimeLabel: string | null;
}

export interface FeedPageData {
  canConfigureSources?: boolean;
  cueNotice?: CueNotice | null;
  activeMediaKeys?: string[];
  libraryStatus?: Record<string, "playable" | "acquiring">;
  frozenDrives?: { id: string; label: string }[];
  storageId?: string | undefined;
  libraryCount: number;
  hasSpaceAttention: boolean;
  timelineDays: FeedTimelineDay[];
  collections: CollectionView[];
  edition: CueEditionView | null;
  editionNeedsLazyLoad: boolean;
  editionRevision?: string;
  /** 设置 → 自动选片推荐. When false the feed never shows or fetches Cue's picks. */
  autoRecommendationsEnabled?: boolean;
  proactiveDoc: ReturnType<typeof curationNotes>;
  isDemo: boolean;
}

export interface EnrichedEpisodeAirInfo {
  airDate: string | null;
  name?: string | null | undefined;
  confirmedAirDate?: string;
  previousAirDate?: string;
}

export type EpisodeAirDateLookup = ReadonlyMap<string, EnrichedEpisodeAirInfo | string>;

export function tmdbEpisodeLookupKey(
  tmdbId: number,
  seasonNumber: number,
  episodeNumber: number,
): string {
  return `tv:${Math.trunc(tmdbId)}:s${Math.trunc(seasonNumber)}:e${Math.trunc(episodeNumber)}`;
}

export function buildEpisodeAirDateLookup(
  records: readonly TmdbEnrichmentRecord[],
): Map<string, EnrichedEpisodeAirInfo> {
  const map = new Map<string, EnrichedEpisodeAirInfo>();
  for (const rec of records) {
    if (rec.tmdbKind !== "tv") continue;
    const last = rec.titleData?.lastEpisodeToAir;
    if (last) {
      const key = tmdbEpisodeLookupKey(rec.tmdbId, last.seasonNumber, last.episodeNumber);
      map.set(key, { ...map.get(key), airDate: last.airDate, confirmedAirDate: last.airDate });
    }
    if (!rec.seasonData) continue;
    for (const ep of rec.seasonData.episodes) {
      if (!Number.isSafeInteger(ep.episodeNumber) || ep.episodeNumber < 1) continue;
      const key = tmdbEpisodeLookupKey(rec.tmdbId, rec.seasonNumber, ep.episodeNumber);
      const existing = map.get(key);
      map.set(key, { ...existing, airDate: existing?.confirmedAirDate ?? ep.airDate ?? null, name: ep.name });
    }
    for (const ep of rec.seasonData.priorAirDates ?? []) {
      const key = tmdbEpisodeLookupKey(rec.tmdbId, rec.seasonNumber, ep.episodeNumber);
      map.set(key, { airDate: null, ...map.get(key), previousAirDate: ep.airDate });
    }
  }
  return map;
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

export function shanghaiTimeLabelFromIso(iso: string): string | null {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const shifted = new Date(ts + SHANGHAI_OFFSET_MS);
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatFeedFailureReason(raw: string): string {
  const normalized = raw
    .replace(/设置\s*→\s*网盘连接/g, "设置 → 网盘与片源")
    .replace(/「网盘连接」/g, "「设置 → 网盘与片源」")
    .replaceAll("设置 → 资源与服务", "设置 → 网盘与片源")
    .replaceAll("设置 → AI 与服务", "设置 → 影伴与模型")
    .replaceAll("设置 → 影伴与隐私 → 主模型", "设置 → 影伴与模型 → 模型中心")
    .trim();
  if (!normalized) return "获取受阻，可点击重试或让影伴协助换源";

  const probeError = new Error(normalized);
  if (
    hasNonLlmUpstreamCause(probeError) ||
    /^(?:PAN115|PAN123|QUARK|UC|GUANGYA|TIANYI|PIKPAK|PROWLARR|SOURCE|CONNECTOR|DISCOVERY|LOCAL_SUBTITLE|TMDB|DRIVE|SYNC)_[A-Z0-9_]+:/i.test(
      normalized,
    )
  ) {
    return normalized;
  }

  if (isLlmQuotaError(probeError)) {
    return "模型服务余额或配额不足（非网盘故障），请在「设置 → 影伴与模型 → 模型中心」检查额度或切换模型";
  }

  const looksLikeRawSdkError =
    /failed after \d+ attempts|last error:|provider returned error|ai_retryerror|ai_apicallerror|invalid json response|no output generated|headers timeout|fetch failed|econnrefused|econnreset|etimedout|enotfound|bad gateway|service unavailable|too many requests|payment required|insufficient[_ ](?:quota|balance|credits)|exceeded your current quota|\bhttp\s*(?:401|402|403|429|500|502|503|504)\b|\bstatus(?:\s*code)?\s*(?:401|402|403|429|500|502|503|504)\b|\bat\s+\S+\s*\([^)]*:\d+:\d+\)/i.test(
      normalized,
    );
  if (!looksLikeRawSdkError) return normalized;

  if (isLlmRateLimitError(probeError)) {
    return "模型请求触发限流，可稍后重试";
  }
  if (isLlmAuthError(probeError) || /\b(?:http|status(?:\s*code)?)\s*(?:401|403)\b/i.test(normalized)) {
    return "模型鉴权未通过，请在「设置 → 影伴与模型 → 模型中心」核对密钥";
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

function stripTrailingSeasonLabel(rawTitle: string): string {
  return rawTitle.replace(/\s*第\s*\d+\s*季\s*$/, "").trim() || rawTitle.trim();
}

function isDriveCapacityOrOfflineLine(line: string): boolean {
  return /(?:空间|容量)(?:不足|已满|不够|耗尽)|配额不足|登录(?:已)?(?:失效|过期)|重新(?:登录|扫码|绑定|授权)|掉线|已冻结|账号异常/.test(
    line,
  );
}

function mentionsAnyDriveName(line: string, driveLabel: string | undefined): boolean {
  if (driveLabel && line.includes(driveLabel)) return true;
  return /115|夸克|quark|天翼|123|光鸭|PikPak|阿里云|alipan|百度|UC\s*网盘|\bUC\b/i.test(line);
}

export interface BuildFeedTimelineInput {
  inventory?: DeviceInventory | undefined;
  closed?: ReadonlyMap<string, string>;
  trackedStates: readonly TrackedSeasonState[];
  posterEntries?: readonly Pick<
    CinemaPosterEntry,
    "tmdbId" | "type" | "title" | "year" | "posterPath" | "state" | "obtainedEpisodes"
  >[];
  notifications: readonly NotificationEvent[];
  retriableRunIds?: ReadonlySet<string>;
  driveLabelById?: ReadonlyMap<string, string>;
  driveBrandById?: ReadonlyMap<string, string>;
  driveBrandByNickname?: ReadonlyMap<string, string | null>;
  episodeAirDateLookup?: EpisodeAirDateLookup | undefined;
  storageId?: string | undefined;
  nowMs?: number | undefined;
  pastDays?: number;
}

/**
 * Pure server-side timeline builder (default `-7 .. 今天 .. +3` in Asia/Shanghai):
 * - Past & Today (`-7 .. 0`): unified cross-drive outcome war-report (`landed`, `attention`,
 *   and quiet collapsible `routineChecked`), plus Today's scheduled episodes/releases.
 * - Future (`+1 .. +3`): real `EpisodeState.airDate` + `tmdb_enrichment_cache` episode `airDate`
 *   and `MediaTitle.releaseDate` (zero fabricated dates, zero legacy watch jargon).
 */
export function buildFeedTimelineDays(input: BuildFeedTimelineInput): FeedTimelineDay[] {
  const nowMs = input.nowMs ?? Date.now();
  const retriableRunIds = input.retriableRunIds ?? new Set<string>();
  const driveLabelById = input.driveLabelById ?? new Map<string, string>();
  const wSuffix = input.storageId ? `?w=${encodeURIComponent(input.storageId)}` : "";

  const days: FeedTimelineDay[] = [];
  const dayByIso = new Map<string, FeedTimelineDay>();

  for (let offset = -(input.pastDays ?? FEED_TIMELINE_PAST_DAYS); offset <= FEED_TIMELINE_FUTURE_DAYS; offset += 1) {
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
      routineChecked: [],
      routineTimeLabel: null,
    };
    days.push(day);
    dayByIso.set(info.dateIso, day);
  }

  // Lookup tables from trackedStates & posterEntries for poster backfill, mediaType, & unified pool state
  interface MediaLookupMeta {
    tmdbId: number;
    mediaType: "movie" | "tv" | "anime";
    title: string;
    year: number | null;
    posterPath: string | null;
    playable: boolean;
  }

  const metaByKey = new Map<string, MediaLookupMeta>();
  const metaByTmdbId = new Map<number, MediaLookupMeta>();
  const metaByTitleName = new Map<string, MediaLookupMeta | null>();
  function rememberTitle(name: string, meta: MediaLookupMeta) {
    const old = metaByTitleName.get(name);
    metaByTitleName.set(name, old === undefined || (old && old.tmdbId === meta.tmdbId && (old.mediaType === "movie") === (meta.mediaType === "movie")) ? meta : null);
  }

  // Unified storage pool obtained lookup: an episode obtained on ANY connected drive is resolved
  const unifiedObtainedEpisodeKeys = new Set<string>();

  for (const state of input.trackedStates) {
    const key = mediaNamespaceKey(state.title.type, state.title.tmdbId);
    const hasObtained = input.inventory?.has(key) ?? state.episodes.some((ep) => ep.obtained);
    const prev = metaByKey.get(key);
    const yearMatch = state.title.releaseDate ? /^(\d{4})/.exec(state.title.releaseDate) : null;
    const merged: MediaLookupMeta = {
      tmdbId: state.title.tmdbId,
      mediaType: prev?.mediaType === "anime" ? "anime" : state.title.type,
      title: state.title.title,
      year: prev?.year ?? state.title.year ?? (yearMatch ? Number(yearMatch[1]) : null),
      posterPath: prev?.posterPath ?? state.title.posterPath ?? null,
      playable: Boolean(prev?.playable || hasObtained),
    };
    metaByKey.set(key, merged);
    if (!metaByTmdbId.has(state.title.tmdbId)) {
      metaByTmdbId.set(state.title.tmdbId, merged);
    }
    rememberTitle(state.title.title.trim(), merged);

    if (state.title.type !== "movie") {
      for (const ep of state.episodes) {
        const { episodeNumber } = parseEpisodeCodeParts(ep.episodeCode);
        if (episodeNumber !== null && (input.inventory?.has(key, state.season.seasonNumber, episodeNumber) ?? ep.obtained)) {
          unifiedObtainedEpisodeKeys.add(`${key}|s${state.season.seasonNumber}|e${episodeNumber}`);
        }
      }
    }
  }

  for (const entry of input.posterEntries ?? []) {
    const key = mediaNamespaceKey(entry.type, entry.tmdbId);
    const playable = isCinemaEntryPlayable(entry);
    const prev = metaByKey.get(key);
    const merged: MediaLookupMeta = {
      tmdbId: entry.tmdbId,
      mediaType: entry.type,
      title: entry.title,
      year: entry.year || prev?.year || null,
      posterPath: entry.posterPath ?? prev?.posterPath ?? null,
      playable: Boolean(playable || prev?.playable),
    };
    metaByKey.set(key, merged);
    metaByTmdbId.set(entry.tmdbId, merged);
    rememberTitle(entry.title.trim(), merged);
  }

  const resolveSubject = (notif: NotificationEvent) => {
    const rep = notif.report;
    const seasonNum = parseDisplaySeasonNumber(rep?.seasonLabel, !rep ? notif.title : undefined);
    const rawTitleCandidate = (rep?.titleName ?? notif.title).trim();
    const baseTitleCandidate = stripTrailingSeasonLabel(rawTitleCandidate);
    const meta =
      rep?.tmdbId != null && rep.mediaType
        ? metaByKey.get(mediaNamespaceKey(rep.mediaType, rep.tmdbId))
        : rep?.tmdbId != null
          ? metaByTmdbId.get(rep.tmdbId)
          : (metaByTitleName.get(rawTitleCandidate) ?? metaByTitleName.get(baseTitleCandidate));

    const resolvedTmdbId = rep?.tmdbId ?? meta?.tmdbId ?? null;
    const resolvedMediaType: "movie" | "tv" | "anime" =
      rep?.mediaType === "anime" || meta?.mediaType === "anime"
        ? "anime"
        : (rep?.mediaType ?? meta?.mediaType ?? (seasonNum !== null ? "tv" : "movie"));
    const resolvedTitle = rep?.titleName?.trim() || meta?.title || baseTitleCandidate || notif.title;
    const resolvedPoster = rep?.posterPath ?? meta?.posterPath ?? null;
    const resolvedYear = rep?.year ?? meta?.year ?? null;
    const seasonLabel =
      rep?.seasonLabel !== undefined
        ? rep.seasonLabel
        : seasonNum !== null
          ? `第 ${seasonNum} 季`
          : null;

    const identity =
      resolvedTmdbId != null
        ? mediaNamespaceKey(resolvedMediaType, resolvedTmdbId)
        : `title:${resolvedMediaType === "movie" ? "movie" : "tv"}:${resolvedTitle.trim()}`;
    const seasonKey =
      seasonNum !== null
        ? `s${seasonNum}`
        : seasonLabel?.trim()
          ? `label:${seasonLabel.trim()}`
          : "s0";

    return {
      subjectKey: `${identity}|${seasonKey}`,
      identity,
      seasonKey,
      seasonNum,
      meta,
      resolvedTmdbId,
      resolvedMediaType,
      resolvedTitle,
      resolvedPoster,
      resolvedYear,
      seasonLabel,
    };
  };

  // Only dated receipts belong in the past. A schedule can never prove a landing.
  const eventNotifsByDate = new Map<string, NotificationEvent[]>();
  const routineNotifsByDate = new Map<string, NotificationEvent[]>();

  const sortedAllNotifs = [...input.notifications]
    .filter((n) => n.kind !== "daily_digest")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id));

  for (const notif of sortedAllNotifs) {
    const dateKey = shanghaiDateKeyFromIso(notif.createdAt);
    if (!dateKey) continue;
    const targetDay = dayByIso.get(dateKey);
    if (!targetDay || targetDay.isFuture) continue;

    if (notif.kind === "already_current") {
      const bucket = routineNotifsByDate.get(dateKey) ?? [];
      bucket.push(notif);
      routineNotifsByDate.set(dateKey, bucket);
    } else {
      const bucket = eventNotifsByDate.get(dateKey) ?? [];
      bucket.push(notif);
      eventNotifsByDate.set(dateKey, bucket);
    }
  }

  const history = indexOutcomes([...eventNotifsByDate.values()].flat(), shanghaiDateKeyFromIso);
  const completedLater = laterSeasonCompletion(sortedAllNotifs, input.inventory);
  const activeSubjectKeysByDate = new Map<string, Set<string>>();
  const activeWholeTitleIdentitiesByDate = new Map<string, Set<string>>();

  for (const [dateKey, dayNotifs] of eventNotifsByDate) {
    const day = dayByIso.get(dateKey);
    if (!day) continue;

    const dayActiveSubjects = new Set<string>();
    const dayWholeIdentities = new Set<string>();
    activeSubjectKeysByDate.set(dateKey, dayActiveSubjects);
    activeWholeTitleIdentitiesByDate.set(dateKey, dayWholeIdentities);

    // An inventory-aware view can close a normal request independently of
    // an explicit target. Without inventory retain the combined failure narrative.
    const groups = new Map<string, NotificationEvent[]>();
    for (const notif of dayNotifs) {
      // A later background search must not swallow an actual order or transfer error.
      const patrolMiss = notif.trigger === "scheduled" && notif.report?.status === "no_coverage";
      const manualAttempt = notif.trigger === "user" && (notif.report?.status === "no_coverage" ||
        notif.report?.status === "partial" || notif.report?.status === "failed");
      const suffix = patrolMiss ? ":patrol" : manualAttempt ? ":request:" + notif.workflowRunId : "";
      const subjectKey =
        notif.kind === "foreign_work_detected"
          ? `foreign:${notif.workflowRunId || notif.id}`
          : resolveSubject(notif).subjectKey + (input.inventory ? noticeIntent(notif) : "") + suffix;
      const list = groups.get(subjectKey) ?? [];
      if (patrolMiss && list.length) continue;
      list.push(notif);
      groups.set(subjectKey, list);
    }

    for (const [subjectKey, list] of groups) {
      const latest = list[0]!; // sorted desc by createdAt
      const subj = resolveSubject(latest);
      const {
        identity,
        seasonKey,
        seasonNum,
        meta,
        resolvedTmdbId,
        resolvedMediaType,
        resolvedTitle,
        resolvedPoster,
        resolvedYear,
        seasonLabel,
      } = subj;

      if (latest.kind === "foreign_work_detected") {
        const cleanBody = formatFeedFailureReason(latest.body) || "检测到非目标影片文件，请确认是否入库";
        day.attention.push({
          key: `${dateKey}:${subjectKey}`,
          notificationId: latest.id,
          workflowRunId: latest.workflowRunId,
          tmdbId: resolvedTmdbId,
          mediaType: resolvedMediaType,
          title: resolvedTitle,
          seasonLabel,
          posterPath: resolvedPoster,
          summary: cleanBody,
          missingBadge: null,
          missingRanges: [],
          agentLines: [cleanBody],
          kind: "foreign_work",
          foreignWorkHref: `/foreign-work/${encodeURIComponent(latest.workflowRunId)}${wSuffix}`,
          createdAt: latest.createdAt,
        });
        continue;
      }

      dayActiveSubjects.add(subj.subjectKey);
      if (seasonKey === "s0") {
        dayWholeIdentities.add(identity);
      }

      // Latest notification per drive so same-drive retries supersede stale failures,
      // while distinct drives on the same day preserve cross-drive outcomes!
      const latestPerDrive: NotificationEvent[] = [];
      const seenDriveKeys = new Set<string>();
      for (const item of list) {
        const drvKey = item.connectedStorageId
          ? `id:${item.connectedStorageId}`
          : item.report?.driveLabels && item.report.driveLabels.length > 0
            ? `lbl:${item.report.driveLabels.join(",")}`
            : "__unscoped__";
        if (!seenDriveKeys.has(drvKey)) {
          seenDriveKeys.add(drvKey);
          latestPerDrive.push(item);
        }
      }

      // 1. Merge ALL `newlyObtained` episodes across all same-day runs & drives
      const mergedNewlyCodes: string[] = [];
      const seenNewlyCodes = new Set<string>();
      const newlyObtainedEpNums = new Set<number>();
      const newlyObtainedSxeKeys = new Set<string>();

      for (const item of list) {
        for (const rawCode of item.report?.newlyObtained ?? []) {
          const clean = rawCode.trim();
          if (!clean) continue;
          const parts = parseEpisodeCodeParts(clean);
          const effSeason = parts.seasonNumber ?? seasonNum;
          if (parts.episodeNumber !== null) {
            newlyObtainedEpNums.add(parts.episodeNumber);
            if (effSeason !== null) {
              newlyObtainedSxeKeys.add(`s${effSeason}e${parts.episodeNumber}`);
            }
          }
          const displayCode = formatDisplayEpisodeCode(clean, seasonNum);
          if (!seenNewlyCodes.has(displayCode)) {
            seenNewlyCodes.add(displayCode);
            mergedNewlyCodes.push(displayCode);
          }
        }
      }

      const focus = resolvedMediaType === "movie" ? {} :
        feedPosition(seasonNum, list.flatMap(item => item.report?.newlyObtained ?? []));
      const addedRanges = collapseToRanges(mergedNewlyCodes);
      const addedBadge = addedRanges.length > 0 ? addedRanges.join(" · ") : null;

      // 2. Cross-check `realMissing` against unified `trackedStates` & same-day `newlyObtained`
      const anySeasonComplete = latestPerDrive.some((it) => it.report?.status === "complete");
      const complete = completedLater(latest);
      const unresolvedMissingCodes: string[] = [];
      const seenMissingCodes = new Set<string>();

      if (!anySeasonComplete && !complete) {
        for (const item of latestPerDrive) {
          for (const rawMissing of reportedMissingEpisodes(item.report)) {
            const clean = rawMissing.trim();
            if (!clean) continue;
            const parts = parseEpisodeCodeParts(clean);
            const effSeason = parts.seasonNumber ?? seasonNum;

            let isResolved = false;
            if (parts.episodeNumber !== null) {
              if (effSeason !== null) {
                const sxeKey = `s${effSeason}e${parts.episodeNumber}`;
                const nsEpKey = `${identity}|s${effSeason}|e${parts.episodeNumber}`;
                if (
                  newlyObtainedSxeKeys.has(sxeKey) ||
                  unifiedObtainedEpisodeKeys.has(nsEpKey)
                ) {
                  isResolved = true;
                }
              } else if (newlyObtainedEpNums.has(parts.episodeNumber)) {
                isResolved = true;
              }
            }

            if (!isResolved) {
              const displayCode = formatDisplayEpisodeCode(clean, seasonNum);
              if (!seenMissingCodes.has(displayCode)) {
                seenMissingCodes.add(displayCode);
                unresolvedMissingCodes.push(displayCode);
              }
            }
          }
        }
      }

      const missingRanges = collapseToRanges(unresolvedMissingCodes);
      const missingBadge = missingRanges.length > 0 ? missingRanges.join(" · ") : null;

      // 3. Side chat context: newest non-empty user preference, without the internal TOOLS.md memo
      let selectionPreference: string | null = null;
      for (const item of list) {
        const rawPref = item.report?.selectionPreference?.trim();
        if (!rawPref) continue;
        const cleanedPref = rawPref
          .split(/\n*(?:---\s*\n+)?#\s*设备与网盘备忘/)[0]
          ?.trim();
        if (cleanedPref) {
          selectionPreference = cleanedPref;
          break;
        }
      }

      // 4. Retriable workflow run across drives (never let a 2nd drive's no_coverage hide a 1st drive's retry)
      let retriableRunId: string | undefined;
      for (const item of latestPerDrive) {
        if (item.workflowRunId && retriableRunIds.has(item.workflowRunId)) {
          retriableRunId = item.workflowRunId;
          break;
        }
      }

      const anyAcquired = latestPerDrive.some((it) => it.report?.status === "acquired");
      const isReplaceResult = (it: NotificationEvent) =>
        it.report?.status !== "no_coverage" &&
        it.kind !== "no_coverage" &&
        (it.report?.status === "replaced" ||
          it.kind === "replacement_done" ||
          (it.report?.status === "partial" && Boolean(it.report?.replaceContext)));
      const anyReplaced = latestPerDrive.some(isReplaceResult);
      const cleanAiringItems = latestPerDrive.filter(
        (it) =>
          it.report?.status === "airing" &&
          it.kind !== "no_coverage" &&
          it.kind !== "transfer_failed" &&
          it.kind !== "failed",
      );
      const anyAiringClean = cleanAiringItems.length > 0;
      const anyInitWithFiles = latestPerDrive.some((it) =>
        isInitializedWithFiles(it, input.driveBrandByNickname),
      );
      const anyReportlessLanded = latestPerDrive.some(isReportlessLanded);

      const isLanded =
        addedRanges.length > 0 ||
        anySeasonComplete ||
        anyAcquired ||
        anyReplaced ||
        anyAiringClean ||
        anyInitWithFiles ||
        anyReportlessLanded;

      // Helper to collect and sanitize real agent lines without overwriting human explanations
      let gapsInSummary = false;
      const collectProblemLines = (items: readonly NotificationEvent[]): string[] => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const item of items) {
          const driveLabel = item.connectedStorageId
            ? driveLabelById.get(item.connectedStorageId)
            : undefined;
          // A landing already has episode pills. A miss names only the gaps still open across drives.
          const gapLine = item.report && seasonGapLine(item.report, isLanded ? [] : unresolvedMissingCodes);
          if (gapLine && !isLanded) gapsInSummary = true;
          const rawCandidates =
            item.report && item.report.lines.length > 0
              ? gapLine ? [gapLine, ...item.report.lines.slice(1)] : item.report.lines
              : item.body.trim()
                ? [item.body]
                : [];
          const filteredRaw = rawCandidates
            .map((l) => l.trim())
            .filter((l) => l.length > 0 && !/^跨盘分布[：:]/.test(l));
          const effectiveRaw =
            filteredRaw.length > 1
              ? filteredRaw.filter((l) => l !== "获取失败")
              : filteredRaw;

          for (const rawLine of effectiveRaw) {
            let line = formatFeedFailureReason(rawLine);
            if (isDriveCapacityOrOfflineLine(line) && !mentionsAnyDriveName(line, driveLabel) && driveLabel) {
              line = `${driveLabel}：${line}`;
            }
            if (!seen.has(line)) {
              seen.add(line);
              out.push(line);
            }
          }
        }
        return out;
      };

      if (isLanded) {
        // A later retry can supersede a drive's status, but not files it landed earlier that day.
        const landedRuns = list.filter((it) => hasLandedContent(it, input.driveBrandByNickname));
        const driveBrands = new Set<string>();
        for (const item of landedRuns.length > 0 ? landedRuns : cleanAiringItems) {
          for (const brand of resolveDestinationDriveLabels(item, input)) driveBrands.add(brand);
        }

        // Find real landed size from any run in this group that landed files
        let sizeLabel: string | null = null;
        for (const item of list) {
          const info = item.report ? landedSize(item.report) : undefined;
          if (info) {
            sizeLabel = info.value;
            break;
          }
        }

        let agentLines: string[] = [];
        if (missingRanges.length > 0) {
          const problemItems = latestPerDrive.filter(
            (it) =>
              it.kind === "no_coverage" ||
              it.kind === "transfer_failed" ||
              it.report?.status === "no_coverage" ||
              it.report?.status === "partial" ||
              it.report?.status === "failed" ||
              it.report?.status === "retrying",
          );
          const rawProblemLines = collectProblemLines(
            problemItems.length > 0 ? problemItems : latestPerDrive,
          );
          // Drop redundant generic partial header ONLY when a more specific cross-drive/agent line exists
          agentLines =
            rawProblemLines.length > 1 && addedRanges.length > 0
              ? rawProblemLines.filter((l) => l !== "本次有新增，仍有已播集数待补")
              : rawProblemLines;
        } else {
          // Preserve important landed warnings (e.g. movie subtitle fallback) while omitting everyday drive breakdown
          for (const item of latestPerDrive) {
            for (const l of item.report?.lines ?? []) {
              const trimmed = l.trim();
              if (!trimmed || /^跨盘分布[：:]/.test(trimmed) || trimmed === "已获取入库") continue;
              if (trimmed.includes("字幕") && !agentLines.includes(trimmed)) {
                agentLines.push(trimmed);
              }
            }
          }
        }

        let statusNote: string | null = null;
        let summary: string;
        const primaryRep =
          latestPerDrive.find(
            (it) =>
              it.report?.status === "replaced" ||
              it.report?.status === "complete" ||
              it.report?.status === "acquired" ||
              (it.report?.newlyObtained?.length ?? 0) > 0,
          )?.report ?? latest.report;

        const arrival = landedRuns[0] ?? latest;
        const recovery = landedRuns.find(n => history.previous.has(n.id));
        const earlierMiss = recovery && history.previous.get(recovery.id);
        const filled = earlierMiss && history.recoveryFor(earlierMiss.id);
        const closed = !!filled && shanghaiDateKeyFromIso(filled.createdAt) === dateKey && !missingBadge;

        if (anyReplaced) {
          const replaceNotice = latestPerDrive.find(isReplaceResult);
          const linkedMiss = replaceNotice ? history.previous.get(replaceNotice.id) : undefined;
          const linkedFilled = linkedMiss ? history.recoveryFor(linkedMiss.id) : undefined;
          const replaceComplete =
            replaceNotice?.report?.status === "partial"
              ? false
              : linkedMiss
                ? Boolean(linkedFilled && shanghaiDateKeyFromIso(linkedFilled.createdAt) === dateKey && !missingBadge)
                : !missingBadge;
          const replaceCopy = replaceNotice
            ? formatReplaceOutcomeCopy(replaceNotice, { miss: linkedMiss, complete: replaceComplete })
            : null;
          const repLine =
            replaceCopy ||
            primaryRep?.lines.find((l) => l.trim() && !/^跨盘分布[：:]/.test(l.trim()))?.trim() ||
            "已更换片源";
          summary = repLine;
          statusNote = addedRanges.length > 0 ? repLine : null;
        } else if (anySeasonComplete) {
          statusNote = "全季已收齐";
          summary = addedBadge ? `新增 ${addedBadge} · 全季已收齐` : "全季已收齐";
        } else if (anyAcquired) {
          summary = resolvedMediaType !== "movie" && addedBadge ? `新增 ${addedBadge}` : "已入库";
        } else if (addedBadge) {
          if (missingBadge) {
            summary = `新增 ${addedBadge} · 仍缺 ${missingBadge}`;
          } else if (anyAiringClean || primaryRep?.status === "airing") {
            statusNote = "已跟至最新";
            summary = `新增 ${addedBadge} · 已跟至最新`;
          } else {
            summary = `新增 ${addedBadge}`;
          }
        } else {
          const cleanFirstLine = primaryRep?.lines
            .find((l) => l.trim() && !/^跨盘分布[：:]/.test(l.trim()))
            ?.trim();
          summary = cleanFirstLine || latest.body.trim() || "已同步至最新集数";
        }

        const rawFollowUp = earlierMiss && recovery
          ? recoveryNote(earlierMiss, closed ? filled : recovery, shanghaiDateKeyFromIso, shanghaiTimeLabelFromIso, closed)
          : null;
        const followUp = rawFollowUp && rawFollowUp !== summary && !(anyReplaced && resolvedMediaType === "movie")
          ? rawFollowUp
          : null;
        if (followUp && addedBadge && !anyReplaced) {
          summary = summary.replace(/^新增 /, closed ? "已补齐 " : "补到 ");
          if (!anySeasonComplete) statusNote = closed ? "已补齐" : "部分补齐";
        }
        const { intent } = noticeScope(arrival);
        day.landed.push({
          ...focus,
          ...(anySeasonComplete && { complete: true }),
          ...(arrival.trigger && { trigger: arrival.trigger }),
          ...(intent && { intent }),
          key: `${dateKey}:${subjectKey}`,
          notificationId: arrival.id,
          workflowRunId: arrival.workflowRunId,
          ...(followUp ? {followUp} : {}),
          tmdbId: resolvedTmdbId,
          mediaType: resolvedMediaType,
          title: resolvedTitle,
          seasonLabel,
          year: resolvedYear,
          posterPath: resolvedPoster,
          summary,
          statusNote,
          addedEpisodeBadge: addedBadge,
          addedRanges,
          missingRanges,
          agentLines,
          ...(selectionPreference ? { selectionPreference } : {}),
          ...(missingRanges.length > 0 && retriableRunId ? { retriableRunId } : {}),
          driveLabels: [...driveBrands],
          sizeLabel,
          playable: focus.episodeNumber
            ? unifiedObtainedEpisodeKeys.has(`${identity}|s${focus.seasonNumber}|e${focus.episodeNumber}`)
            : Boolean(meta?.playable),
          createdAt: arrival.createdAt,
        });
        continue;
      }

      // Otherwise classify as `attention` (`partial` / `no_coverage` / `transfer_failed` / `failed`)
      const hasTransferFailed = latestPerDrive.some((it) => it.kind === "transfer_failed");
      const hasFailed = latestPerDrive.some(it => it.report?.status === "failed" || it.kind === "failed" || it.kind === "workflow_failed");
      const hasPartial =
        missingRanges.length > 0 &&
        latestPerDrive.some((it) => it.report?.status === "partial");
      const hasNoCoverage = latestPerDrive.some(
        (it) => it.kind === "no_coverage" || it.report?.status === "no_coverage",
      );

      const attKind: FeedAttentionItem["kind"] = hasTransferFailed
        ? "transfer_failed"
        : hasFailed
          ? "failed"
          : latest.report?.status === "retrying" ? "retrying"
          : hasPartial
            ? "partial"
            : hasNoCoverage
              ? "no_coverage"
              : "partial";

      let agentLines = collectProblemLines(latestPerDrive);
      const replaceItems = latestPerDrive.filter((it) => formatReplaceOutcomeCopy(it) !== null);
      if (replaceItems.length > 0) {
        const otherItems = latestPerDrive.filter((it) => !replaceItems.includes(it));
        const merged: string[] = [];
        for (const it of replaceItems) {
          const line = formatReplaceOutcomeCopy(it)!;
          if (!merged.includes(line)) merged.push(line);
        }
        for (const line of collectProblemLines(otherItems)) {
          if (!merged.includes(line)) merged.push(line);
        }
        agentLines = merged;
      } else if (agentLines.length === 0) {
        agentLines = [
          attKind === "no_coverage"
            ? "暂未搜到可用片源，后续巡检继续跟进"
            : attKind === "partial"
              ? "部分已播集数暂未搜到片源"
              : retriableRunId ? "获取受阻，可点击重试" : "本次获取受阻",
        ];
      }

      const recovered = history.recoveryFor(latest.id);
      const closure = input.closed?.get(latest.id) ?? (latest.report?.replaceContext?.withdrawn ? "换源请求已撤回" : null);
      const { intent } = noticeScope(latest);
      const inventorySatisfied = complete || input.inventory && latestPerDrive.every(n => input.inventory!.meets(n));
      const resolved = closure || inventorySatisfied ||
        (!input.inventory && recovered && latestPerDrive.every(n => n === latest || history.recoveryFor(n.id)));
      if (closure || (inventorySatisfied && !recovered)) {
        agentLines = [closure ?? (complete ? "全季已收齐" : intent === "replace" ? "换源未完成 · 后续已有新版本" :
          intent ? "获取未完成 · 目标网盘已有新版本" : existingVersion)];
        retriableRunId = undefined;
      } else if (resolved && recovered) {
        const replaceResolved = formatReplaceOutcomeCopy(recovered, { miss: latest, complete: true });
        if (replaceResolved) {
          agentLines = [replaceResolved];
        } else {
          const iso = shanghaiDateKeyFromIso(recovered.createdAt)!;
          const when = `${Number(iso.slice(5,7))}月${Number(iso.slice(8,10))}日 ${shanghaiTimeLabelFromIso(recovered.createdAt)}`;
          const reason = attKind === "no_coverage" ? "当时未找到合适片源" : attKind === "transfer_failed" ? "当时转存未成功" : "当时未收齐";
          const gaps = collapseToRanges(reportedMissingEpisodes(latest.report).map(code=>formatDisplayEpisodeCode(code,seasonNum)));
          const scope = gaps.length ? gaps.join("、") + " · " : "";
          agentLines = [`${scope}${reason}，随后已${resolvedMediaType === "movie" ? "入库" : "补齐"} · ${when}`];
        }
        retriableRunId = undefined;
      }
      const summary = agentLines.join(" · ");

      day.attention.push({
        key: `${dateKey}:${subjectKey}`,
        notificationId: latest.id,
        workflowRunId: latest.workflowRunId,
        ...(latest.trigger && { trigger: latest.trigger }),
        ...(intent && { intent }),
        tmdbId: resolvedTmdbId,
        mediaType: resolvedMediaType,
        title: resolvedTitle,
        seasonLabel,
        posterPath: resolvedPoster,
        summary,
        missingBadge: !resolved && !gapsInSummary && missingBadge ? `仍缺 ${missingBadge}` : null,
        missingRanges: resolved || gapsInSummary ? [] : missingRanges,
        agentLines,
        ...(selectionPreference ? { selectionPreference } : {}),
        kind: attKind,
        ...(resolved ? { resolved: true } : {}),
        ...(inventorySatisfied && !closure && { resolvedByInventory: true }),
        ...(retriableRunId ? { retriableRunId } : {}),
        createdAt: latest.createdAt,
      });
    }
  }

  // Populate quiet collapsible `routineChecked` (`already_current`) on Past & Today (`offset <= 0`)
  for (const [dateKey, routineNotifs] of routineNotifsByDate) {
    const day = dayByIso.get(dateKey);
    if (!day || day.isFuture) continue;

    const activeSubjects = activeSubjectKeysByDate.get(dateKey) ?? new Set<string>();
    const activeWholeIdentities = activeWholeTitleIdentitiesByDate.get(dateKey) ?? new Set<string>();
    const seenRoutineSubjects = new Set<string>();

    for (const notif of routineNotifs) {
      // Skip synthetic report-less digest placeholders ("例行巡检") that do not name a show
      if (!notif.report && notif.title.trim() === "例行巡检") {
        continue;
      }
      const subj = resolveSubject(notif);
      if (
        activeSubjects.has(subj.subjectKey) ||
        activeWholeIdentities.has(subj.identity) ||
        seenRoutineSubjects.has(subj.subjectKey)
      ) {
        continue;
      }
      seenRoutineSubjects.add(subj.subjectKey);

      if (!day.routineTimeLabel) {
        day.routineTimeLabel = shanghaiTimeLabelFromIso(notif.createdAt);
      }

      const cleanLine =
        notif.report?.lines
          .find((l) => l.trim() && !/^跨盘分布[：:]/.test(l.trim()))
          ?.trim() ||
        notif.body.trim() ||
        "已是最新";

      day.routineChecked.push({
        key: `${dateKey}:routine:${subj.subjectKey}`,
        tmdbId: subj.resolvedTmdbId,
        mediaType: subj.resolvedMediaType,
        title: subj.resolvedTitle,
        seasonLabel: subj.seasonLabel,
        line: cleanLine,
      });
    }
  }

  populateReleaseCalendar({states: input.trackedStates, lookup: input.episodeAirDateLookup, days: dayByIso,
    history, today: shanghaiDateIso(nowMs,0).dateIso, dateOf: shanghaiDateKeyFromIso});

  markTimelineActions(days);

  return days;
}

export async function getFeedPageData(allowProxyStreams = false): Promise<FeedPageData> {
  const repo = getWorkflowRepository();
  const demo = isDemoMode();
  const accountId = await getCurrentAccountId();
  const isAuth = Boolean(accountId && accountId !== "acct_unauthenticated");
  const nowMs = Date.now();
  const eightDaysAgoIso = new Date(nowMs - 8 * 86_400_000).toISOString();

  // Unified account storage pool (`connectedStorageId: null`) — zero `?w=` workspace fragmentation
  const [
    lib,
    feedNotifications,
    activeRuns,
    storedCollections,
    workspaceFiles,
    rawCachedEdition,
    rawDismissedEdition,
    viewerFeed,
    canConfigureSources,
    autoRecommendationsEnabled,
  ] = await Promise.all([
    getCinemaLibraryData(undefined, allowProxyStreams),
    isAuth
      ? repo
          .listNotifications({
            limit: 10_000,
            accountId,
            connectedStorageId: null,
            since: eightDaysAgoIso,
          })
          .catch(() => [])
      : Promise.resolve([]),
    isAuth
      ? repo
          .listActiveWorkflowRuns({
            accountId,
            connectedStorageId: null,
          })
          .catch(() => [])
      : Promise.resolve([]),
    isAuth ? listCollections(repo, accountId).catch(() => []) : Promise.resolve([]),
    loadCueWorkspace(repo, accountId),
    isAuth && !demo
      ? repo.getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY).catch(() => null)
      : Promise.resolve(null),
    isAuth && !demo
      ? repo.getAccountSetting(accountId, CUE_FEED_DISMISSED_SETTING_KEY).catch(() => null)
      : Promise.resolve(null),
    isAuth && !demo ? readViewerFeedDigest(repo,accountId).catch(() => null) : null,
    isAuth && !demo ? canManageCinema(accountId, repo).catch(() => false) : false,
    isAuth && !demo ? readCueAutoRecommendations(repo, accountId) : true,
  ]);
  const brainDocs = legacyBrainDocs(workspaceFiles);

  const { driveLabelById, driveBrandById, driveBrandByNickname } = buildNotificationDriveLookups(lib.rawStorages);

  // Batch-load `tmdb_enrichment_cache` for tracked TV/anime seasons so Today & +1..+3 upcoming
  // schedules populate from real TMDB episode `airDate` & `name`, and warm up to 8 uncached active seasons.
  const tvTitleKeys: Array<{ tmdbKind: "tv"; tmdbId: number }> = [];
  const seenTvIds = new Set<number>();
  const trackedTvSeasons = new Map<
    string,
    { tmdbId: number; seasonNumber: number; active: boolean; activeSchedule: boolean }
  >();

  for (const state of lib.rawTrackedStates) {
    if (state.title.type === "movie" || state.season.seasonNumber < 1) continue;
    const tmdbId = state.title.tmdbId;
    const seasonNumber = state.season.seasonNumber;
    if (!seenTvIds.has(tmdbId)) {
      seenTvIds.add(tmdbId);
      tvTitleKeys.push({ tmdbKind: "tv", tmdbId });
    }
    const seasonKey = `tv:${tmdbId}:${seasonNumber}`;
    const isActive =
      state.season.status === "active" || state.episodes.some((ep) => !ep.obtained);
    const prev = trackedTvSeasons.get(seasonKey);
    trackedTvSeasons.set(seasonKey, {
      tmdbId,
      seasonNumber,
      active: Boolean(prev?.active || isActive),
      activeSchedule: Boolean(prev?.activeSchedule || (state.season.status === "active" &&
        state.season.latestAiredEpisode < state.season.totalEpisodes)),
    });
  }

  const enrichmentRecords =
    repo.listTmdbEnrichments && tvTitleKeys.length > 0
      ? await repo.listTmdbEnrichments(tvTitleKeys).catch(() => [])
      : [];

  const cachedSeasonRecordByKey = new Map<string, TmdbEnrichmentRecord>();
  for (const rec of enrichmentRecords) {
    if (rec.tmdbKind === "tv" && rec.seasonNumber >= 1) {
      cachedSeasonRecordByKey.set(`tv:${rec.tmdbId}:${rec.seasonNumber}`, rec);
    }
  }

  if (!demo && trackedTvSeasons.size > 0) {
    const warmTargets: TmdbEnrichmentTarget[] = [];
    for (const [seasonKey, item] of trackedTvSeasons) {
      if (!item.active) continue;
      const existing = cachedSeasonRecordByKey.get(seasonKey);
      const target = { tmdbKind: "tv" as const, tmdbId: item.tmdbId, seasonNumber: item.seasonNumber,
        seasonSettled: false, ...(item.activeSchedule && { activeSchedule: true }) };
      if (!existing || !isTmdbEnrichmentFresh(existing, nowMs, target)) {
        warmTargets.push(target);
        if (warmTargets.length >= MAX_FEED_SEASON_ENRICHMENT_WARM) break;
      }
    }
    if (warmTargets.length > 0) {
      void ensureVirtualEmbyTmdbEnrichment(warmTargets).catch(() => undefined);
    }
  }

  const episodeAirDateLookup = buildEpisodeAirDateLookup(enrichmentRecords);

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
    if (!isUserVisibleWorkflowKind(r.workflowRun.kind)) continue;
    activeRunTmdbKeys.add(mediaNamespaceKey(r.title.type, r.title.tmdbId));
  }
  for (const ip of lib.inProgress) {
    activeRunTmdbKeys.add(mediaNamespaceKey(ip.type, ip.tmdbId));
  }

  // Reconcile `replaceContext.hasPending` against live pending_replacements & user_messages
  // so withdrawn requests stop advertising "下次巡检继续找。".
  const reconciledNotifications = isAuth && feedNotifications.some((n) => n.report?.replaceContext?.hasPending)
    ? await (async () => {
        const titleIdsByMedia = new Map<string, Set<string>>();
        for (const st of lib.rawTrackedStates) {
          const mKey = mediaNamespaceKey(st.title.type, st.title.tmdbId);
          const bucket = titleIdsByMedia.get(mKey) ?? new Set<string>();
          bucket.add(st.title.id);
          titleIdsByMedia.set(mKey, bucket);
        }
        const scopeCache = new Map<string, boolean>();
        const checkHasPending = async (n: NotificationEvent): Promise<boolean> => {
          const rep = n.report;
          const scopes = new Map<string, { accountId: string; drive: string; titleKey: string }>();
          const titleIds =
            rep?.tmdbId && rep.mediaType
              ? [...(titleIdsByMedia.get(mediaNamespaceKey(rep.mediaType, rep.tmdbId)) ?? [])]
              : [];
          for (const titleKey of titleIds) {
            const drive = userMessageDrive(n.connectedStorageId ?? null);
            scopes.set(`${drive}\0${titleKey}`, { accountId, drive, titleKey });
            if (drive !== "") scopes.set(`\0${titleKey}`, { accountId, drive: "", titleKey });
          }
          if (scopes.size === 0) return false;
          for (const [cacheKey, scope] of scopes) {
            let live = scopeCache.get(cacheKey);
            if (live === undefined) {
              const [pendingRows, msgs] = await Promise.all([
                repo.listPendingReplacements(scope).catch(() => []),
                repo.listUserMessages(scope).catch(() => []),
              ]);
              live = pendingRows.length > 0 || msgs.some((m) => m.status === "pending");
              scopeCache.set(cacheKey, live);
            }
            if (live) return true;
          }
          return false;
        };
        return Promise.all(
          feedNotifications.map(async (n) => {
            if (!n.report?.replaceContext?.hasPending) return n;
            const livePending = await checkHasPending(n);
            if (livePending) return n;
            return {
              ...n,
              report: {
                ...n.report,
                replaceContext: { ...n.report.replaceContext, hasPending: false },
              },
            };
          }),
        );
      })()
    : feedNotifications;

  const inventory = lib.rawEpisodeCopies && deviceInventory(lib.rawTrackedStates, lib.rawStorages, lib.rawEpisodeCopies, allowProxyStreams, nowMs,
    await readViewerDriveAccess(repo, accountId, lib.rawStorages, viewerFeed));
  const timelineDays = buildFeedTimelineDays({
    inventory, closed: await closedNotices(repo, accountId, reconciledNotifications),
    trackedStates: lib.rawTrackedStates,
    posterEntries: lib.posterEntries,
    notifications: reconciledNotifications,
    retriableRunIds,
    driveLabelById,
    driveBrandById,
    driveBrandByNickname,
    episodeAirDateLookup, nowMs,
  });
  if (viewerFeed) mergeViewerTimeline(timelineDays,viewerFeed,lib.rawTrackedStates,shanghaiDateKeyFromIso,inventory);

  const collections = resolveCollectionLiveStatus(
    storedCollections,
    lib.posterEntries,
    activeRunTmdbKeys,
  );

  // Instant 0ms edition when cached & grounded! When uncached, emptied by withdrawals, or invalidated by
  // preference edits in production, let client fetch `/api/feed/edition` asynchronously so `/feed` SSR never blocks.
  const cachedEdition = autoRecommendationsEnabled ? parseStoredCueEdition(rawCachedEdition) : null;
  const validCachedEdition =
    isAuth && !demo && autoRecommendationsEnabled
      ? reconcileCachedCueEditionForRead({
          cached: cachedEdition,
          workspaceFiles,
          trackedStates: lib.rawTrackedStates,
          libraryEntries: lib.posterEntries,
          progressRows: lib.rawProgressRows,
          rawDismissed: rawDismissedEdition,
          notifications: feedNotifications,
          nowIso: new Date(nowMs).toISOString(),
        })
      : null;

  let editionView: CueEditionView | null = null;
  let editionNeedsLazyLoad = false;

  if (validCachedEdition && validCachedEdition.units.length > 0) {
    editionView = resolveEditionLiveStatus(validCachedEdition, lib.posterEntries, activeRunTmdbKeys);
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
  } else if (isAuth && autoRecommendationsEnabled) {
    editionNeedsLazyLoad = true;
  }

  const proactiveDoc = curationNotes(brainDocs.find((d) => d.id === "proactive")?.content ?? "");

  // Lazy or locally refreshed editions may differ from the cached edition.
  // Supply live availability independently so a refresh never swaps the user's selection.
  const libraryStatus: NonNullable<FeedPageData["libraryStatus"]> = {};
  for (const entry of lib.posterEntries) {
    const key = mediaNamespaceKey(entry.type, entry.tmdbId);
    if (isCinemaEntryPlayable(entry)) libraryStatus[key] = "playable";
    else if (entry.airing || entry.state === "reserved") libraryStatus[key] = "acquiring";
  }

  // A client-side refresh can be newer than the first server response. Retire it only
  // when its inputs change. A clock tick or a few seconds of probing do not start a new issue.
  const editionRevision = createHash("sha256").update(JSON.stringify([
    timelineDays.find(day => day.isToday)?.dateIso,
    computeCueEditionPreferenceFingerprint({ workspaceFiles }),
    rawDismissedEdition,
    lib.posterEntries.map(entry => [mediaNamespaceKey(entry.type, entry.tmdbId), entry.title, isCinemaEntryPlayable(entry)]).sort(),
    [...new Set(lib.rawProgressRows.filter(hasSubstantivePlaybackProgress).map(p => mediaNamespaceKey(p.mediaType, p.tmdbId)))].sort(),
    editionView?.generatedAt, editionView?.units.map(u => mediaNamespaceKey(u.mediaType, u.tmdbId)),
    autoRecommendationsEnabled,
  ])).digest("hex").slice(0, 16);

  const frozen = new Map(viewerFrozenDrives(viewerFeed, lib.rawStorages).map(({ id, label }) => [id, { id, label }]));
  for (const drive of lib.rawStorages) {
    if (drive.status !== "frozen") continue;
    const id = settingsDriveId(drive.id, drive.providerUid);
    const label = settingsDriveLabel(drive.label?.trim() || driveLabelById.get(drive.id) || "网盘", drive.providerUid) || "网盘";
    frozen.set(id, { id, label });
  }
  return {
    canConfigureSources,
    cueNotice: isAuth && !demo ? readyCueNotice(lib, workspaceFiles, allowProxyStreams) : null,
    activeMediaKeys: [...activeRunTmdbKeys],
    libraryStatus,
    libraryCount: lib.libraryCount,
    hasSpaceAttention: lib.hasSpaceAttention,
    frozenDrives: [...frozen.values()],
    timelineDays,
    collections,
    edition: editionView,
    editionRevision,
    editionNeedsLazyLoad,
    autoRecommendationsEnabled,
    proactiveDoc,
    isDemo: demo,
  };
}
