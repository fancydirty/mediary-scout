import {
  STORAGE_BRANDS,
  getStorageBrand,
  isQueueClaimableKind,
  isRegisteredStorageProvider,
  isTmdbEnrichmentFresh,
  landedSize,
  shortDriveLabel,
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
import { loadCueBrainDocs, type CueBrainDocRecord } from "../cue/brain-files";
import { isDemoMode } from "../demo-mode";
import { collapseToRanges } from "../episode-ranges";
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
  CUE_FEED_EDITION_SETTING_KEY,
  generateCueEdition,
  parseStoredCueEdition,
  resolveEditionLiveStatus,
  toShanghaiIssueDate,
  type CueEditionView,
} from "./edition";

export const FEED_TIMELINE_PAST_DAYS = 7;
export const FEED_TIMELINE_FUTURE_DAYS = 3;

const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;
const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const MAX_FEED_SEASON_ENRICHMENT_WARM = 8;
const LANDED_DRIVE_BRAND_BY_UPPER = new Map(
  STORAGE_BRANDS.map((brand) => {
    const short = shortDriveLabel(brand.label);
    return [short.toUpperCase(), short] as const;
  }),
);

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
  notificationId?: string | undefined;
  workflowRunId?: string | undefined;
  tmdbId: number | null;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  seasonLabel: string | null;
  year: number | null;
  posterPath: string | null;
  summary: string;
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
  missingRanges: string[];
  agentLines: string[];
  selectionPreference?: string | null | undefined;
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

export interface EnrichedEpisodeAirInfo {
  airDate: string | null;
  name?: string | null | undefined;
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
    if (rec.tmdbKind !== "tv" || rec.seasonNumber < 1 || !rec.seasonData) continue;
    for (const ep of rec.seasonData.episodes) {
      if (!Number.isFinite(ep.episodeNumber) || ep.episodeNumber < 1) continue;
      if (!ep.airDate && !ep.name) continue;
      map.set(tmdbEpisodeLookupKey(rec.tmdbId, rec.seasonNumber, ep.episodeNumber), {
        airDate: ep.airDate ?? null,
        name: ep.name ?? null,
      });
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
    .replace(/设置\s*→\s*网盘连接/g, "设置 → 网盘")
    .replace(/「网盘连接」/g, "「设置 → 网盘」")
    .trim();
  if (!normalized) return "获取受阻，可点击重试或让影伴协助换源";

  const looksLikeRawSdkError =
    /failed after \d+ attempts|last error:|provider returned error|ai_retryerror|ai_apicallerror|invalid json response|no output generated|headers timeout|fetch failed|econnrefused|econnreset|etimedout|enotfound|bad gateway|service unavailable|too many requests|\bhttp\s*(?:401|403|429|500|502|503|504)\b|\bstatus\s*(?:401|403|429|500|502|503|504)\b|\bat\s+\S+\s*\([^)]*:\d+:\d+\)/i.test(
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

function parseSeasonNumber(
  seasonLabel: string | null | undefined,
  fallbackText?: string | undefined,
): number | null {
  if (seasonLabel) {
    const zh = /第\s*(\d+)\s*季/.exec(seasonLabel);
    if (zh) return Number(zh[1]);
    const en = /(?:^s|season\s*)0*(\d+)$/i.exec(seasonLabel.trim());
    if (en) return Number(en[1]);
  }
  if (fallbackText) {
    const zh = /第\s*(\d+)\s*季/.exec(fallbackText);
    if (zh) return Number(zh[1]);
  }
  return null;
}

function stripTrailingSeasonLabel(rawTitle: string): string {
  return rawTitle.replace(/\s*第\s*\d+\s*季\s*$/, "").trim() || rawTitle.trim();
}

function parseEpisodeCodeParts(rawCode: string): {
  seasonNumber: number | null;
  episodeNumber: number | null;
} {
  const trimmed = rawCode.trim();
  const sxe = /^S0*(\d+)E0*(\d+)$/i.exec(trimmed);
  if (sxe) {
    return { seasonNumber: Number(sxe[1]), episodeNumber: Number(sxe[2]) };
  }
  const eOnly = /^E0*(\d+)$/i.exec(trimmed);
  if (eOnly) {
    return { seasonNumber: null, episodeNumber: Number(eOnly[1]) };
  }
  const trailing = /(\d+)\s*$/.exec(trimmed);
  if (trailing) {
    return { seasonNumber: null, episodeNumber: Number(trailing[1]) };
  }
  return { seasonNumber: null, episodeNumber: null };
}

function formatDisplayEpisodeCode(rawCode: string, knownSeasonNumber: number | null): string {
  const { seasonNumber, episodeNumber } = parseEpisodeCodeParts(rawCode);
  if (episodeNumber === null || !Number.isFinite(episodeNumber)) {
    return rawCode.trim();
  }
  const epPadded = String(episodeNumber).padStart(2, "0");
  if (knownSeasonNumber !== null) {
    return `E${epPadded}`;
  }
  if (seasonNumber !== null) {
    return `S${String(seasonNumber).padStart(2, "0")}E${epPadded}`;
  }
  return `E${epPadded}`;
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

function isPlaceholderEpisodeTitle(
  rawName: string | null | undefined,
  episodeNumber: number,
  episodeCode: string,
): boolean {
  const trimmed = rawName?.trim();
  if (!trimmed) return true;
  const upper = trimmed.toUpperCase();
  if (upper === episodeCode.trim().toUpperCase()) return true;
  if (upper === `E${episodeNumber}` || upper === `E${String(episodeNumber).padStart(2, "0")}`) {
    return true;
  }
  if (/^episode\s*#?\s*\d+$/i.test(trimmed)) return true;
  if (/^ep\.?\s*\d+$/i.test(trimmed)) return true;
  if (/^第\s*\d+\s*[集话話回幕期]$/u.test(trimmed)) return true;
  if (/^S\d+E\d+$/i.test(trimmed)) return true;
  return false;
}

function isDriveCapacityOrOfflineLine(line: string): boolean {
  return /(?:空间|容量)(?:不足|已满|不够|耗尽)|配额不足|登录(?:已)?(?:失效|过期)|重新(?:登录|扫码|绑定|授权)|掉线|已冻结|账号异常/.test(
    line,
  );
}

function mentionsAnyDriveName(line: string, driveLabel: string | undefined): boolean {
  if (driveLabel && line.includes(driveLabel)) return true;
  return /115|夸克|quark|天翼|123|光鸭|阿里云|alipan|百度|UC\s*网盘|\bUC\b/i.test(line);
}

function normalizeDriveBrand(
  label: string,
  brandByShortNickname?: ReadonlyMap<string, string | null>,
): string | undefined {
  const short = shortDriveLabel(label.trim());
  if (!short) return undefined;
  const canonical = LANDED_DRIVE_BRAND_BY_UPPER.get(short.toUpperCase());
  if (canonical) return canonical;
  const mappedNickname = brandByShortNickname?.get(short);
  return mappedNickname ?? undefined;
}

function hasReportedDestinationDrives(
  report: NotificationEvent["report"],
  brandByShortNickname?: ReadonlyMap<string, string | null>,
): boolean {
  return Boolean(
    report?.driveLabels?.some((label) => Boolean(normalizeDriveBrand(label, brandByShortNickname))),
  );
}

function isInitializedWithFiles(
  { kind, report }: NotificationEvent,
  brandByShortNickname?: ReadonlyMap<string, string | null>,
): boolean {
  if (
    kind !== "series_initialized" &&
    kind !== "package_initialized" &&
    kind !== "tracking_initialized"
  ) {
    return false;
  }
  return (report?.fileCount ?? 0) > 0 || hasReportedDestinationDrives(report, brandByShortNickname);
}

function hasLandedContent(
  item: NotificationEvent,
  brandByShortNickname?: ReadonlyMap<string, string | null>,
): boolean {
  const { kind, report } = item;
  if (report?.newlyObtained?.some((code) => code.trim())) return true;
  const status = report?.status;
  if (
    kind === "no_coverage" || kind === "transfer_failed" || kind === "failed" ||
    status === "no_coverage" || status === "failed" || status === "retrying"
  ) {
    return false;
  }

  return (
    status === "complete" ||
    status === "acquired" ||
    status === "replaced" ||
    kind === "replacement_done" ||
    isInitializedWithFiles(item, brandByShortNickname) ||
    hasReportedDestinationDrives(report, brandByShortNickname) ||
    (!report && LANDED_REPORTLESS_KINDS.has(kind))
  );
}

function resolveEnrichedEpisodeInfo(
  lookup: EpisodeAirDateLookup | undefined,
  tmdbId: number,
  seasonNumber: number,
  episodeNumber: number,
): EnrichedEpisodeAirInfo | null {
  if (!lookup) return null;
  const entry = lookup.get(tmdbEpisodeLookupKey(tmdbId, seasonNumber, episodeNumber));
  if (!entry) return null;
  if (typeof entry === "string") {
    return { airDate: entry, name: null };
  }
  return entry;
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
  driveBrandById?: ReadonlyMap<string, string>;
  driveBrandByNickname?: ReadonlyMap<string, string | null>;
  episodeAirDateLookup?: EpisodeAirDateLookup | undefined;
  storageId?: string | undefined;
  nowMs?: number | undefined;
}

/**
 * Pure server-side 11-day timeline builder (`-7 .. 今天 .. +3` in Asia/Shanghai):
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
  const metaByTitleName = new Map<string, MediaLookupMeta>();

  // Unified storage pool obtained lookup: an episode obtained on ANY connected drive is resolved
  const unifiedObtainedEpisodeKeys = new Set<string>();

  for (const state of input.trackedStates) {
    const key = mediaNamespaceKey(state.title.type, state.title.tmdbId);
    const hasObtained = state.episodes.some((ep) => ep.obtained);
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
    metaByTitleName.set(state.title.title.trim(), merged);

    if (state.title.type !== "movie") {
      const cleanName = state.title.title.trim();
      for (const ep of state.episodes) {
        if (!ep.obtained) continue;
        const { episodeNumber } = parseEpisodeCodeParts(ep.episodeCode);
        if (episodeNumber !== null) {
          unifiedObtainedEpisodeKeys.add(`${key}|s${state.season.seasonNumber}|e${episodeNumber}`);
          unifiedObtainedEpisodeKeys.add(
            `title:${cleanName}|s${state.season.seasonNumber}|e${episodeNumber}`,
          );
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
    metaByTitleName.set(entry.title.trim(), merged);
  }

  const resolveSubject = (notif: NotificationEvent) => {
    const rep = notif.report;
    const seasonNum = parseSeasonNumber(rep?.seasonLabel, !rep ? notif.title : undefined);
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

  // Bucket notifications into Past & Today (`offset <= 0`)
  const eventNotifsByDate = new Map<string, NotificationEvent[]>();
  const routineNotifsByDate = new Map<string, NotificationEvent[]>();

  const sortedAllNotifs = [...input.notifications]
    .filter((n) => n.kind !== "daily_digest")
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));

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

  const activeSubjectKeysByDate = new Map<string, Set<string>>();
  const activeWholeTitleIdentitiesByDate = new Map<string, Set<string>>();

  for (const [dateKey, dayNotifs] of eventNotifsByDate) {
    const day = dayByIso.get(dateKey);
    if (!day) continue;

    const dayActiveSubjects = new Set<string>();
    const dayWholeIdentities = new Set<string>();
    activeSubjectKeysByDate.set(dateKey, dayActiveSubjects);
    activeWholeTitleIdentitiesByDate.set(dateKey, dayWholeIdentities);

    // Group notifications on the same day across ALL drives by (mediaType, tmdbId | titleName, seasonNumber)
    const groups = new Map<string, NotificationEvent[]>();
    for (const notif of dayNotifs) {
      const subjectKey =
        notif.kind === "foreign_work_detected"
          ? `foreign:${notif.workflowRunId || notif.id}`
          : resolveSubject(notif).subjectKey;
      const list = groups.get(subjectKey) ?? [];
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

      dayActiveSubjects.add(subjectKey);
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

      const addedRanges = collapseToRanges(mergedNewlyCodes);
      const addedBadge = addedRanges.length > 0 ? addedRanges.join(" · ") : null;

      // 2. Cross-check `realMissing` against unified `trackedStates` & same-day `newlyObtained`
      const anySeasonComplete = latestPerDrive.some((it) => it.report?.status === "complete");
      const unresolvedMissingCodes: string[] = [];
      const seenMissingCodes = new Set<string>();

      if (!anySeasonComplete) {
        for (const item of latestPerDrive) {
          for (const rawMissing of item.report?.realMissing ?? []) {
            const clean = rawMissing.trim();
            if (!clean) continue;
            const parts = parseEpisodeCodeParts(clean);
            const effSeason = parts.seasonNumber ?? seasonNum;

            let isResolved = false;
            if (parts.episodeNumber !== null) {
              if (effSeason !== null) {
                const sxeKey = `s${effSeason}e${parts.episodeNumber}`;
                const nsEpKey = `${identity}|s${effSeason}|e${parts.episodeNumber}`;
                const titleEpKey = `title:${resolvedTitle.trim()}|s${effSeason}|e${parts.episodeNumber}`;
                if (
                  newlyObtainedSxeKeys.has(sxeKey) ||
                  unifiedObtainedEpisodeKeys.has(nsEpKey) ||
                  unifiedObtainedEpisodeKeys.has(titleEpKey)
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
      const anyReplaced = latestPerDrive.some(
        (it) => it.report?.status === "replaced" || it.kind === "replacement_done",
      );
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
      const anyReportlessLanded = latestPerDrive.some(
        (it) => !it.report && LANDED_REPORTLESS_KINDS.has(it.kind),
      );

      const isLanded =
        addedRanges.length > 0 ||
        anySeasonComplete ||
        anyAcquired ||
        anyReplaced ||
        anyAiringClean ||
        anyInitWithFiles ||
        anyReportlessLanded;

      // Helper to collect and sanitize real agent lines without overwriting human explanations
      const collectProblemLines = (items: readonly NotificationEvent[]): string[] => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const item of items) {
          const driveLabel = item.connectedStorageId
            ? driveLabelById.get(item.connectedStorageId)
            : undefined;
          const rawCandidates =
            item.report && item.report.lines.length > 0
              ? item.report.lines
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
          // Prefer destination `report.driveLabels` attached from verified EpisodeCopy rows
          // (`appendMultiDriveBreakdownToNotifications`), since a run scoped to drive A may
          // land files onto drive B (or both A and B); fall back to `connectedStorageId` only
          // when the report carries no recognized destination brands.
          let addedFromReport = false;
          for (const label of item.report?.driveLabels ?? []) {
            const reportBrand = normalizeDriveBrand(label, input.driveBrandByNickname);
            if (reportBrand) {
              driveBrands.add(reportBrand);
              addedFromReport = true;
            }
          }
          if (!addedFromReport) {
            const mappedBrand = item.connectedStorageId
              ? input.driveBrandById?.get(item.connectedStorageId)
              : undefined;
            const fallbackBrand = mappedBrand
              ? normalizeDriveBrand(mappedBrand, input.driveBrandByNickname)
              : undefined;
            if (fallbackBrand) driveBrands.add(fallbackBrand);
          }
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

        if (anyReplaced) {
          const repLine =
            primaryRep?.lines.find((l) => l.trim() && !/^跨盘分布[：:]/.test(l.trim()))?.trim() ||
            "已更换更高清片源版本";
          summary = repLine;
          statusNote = addedRanges.length > 0 ? repLine : null;
        } else if (anySeasonComplete) {
          statusNote = "全季已收齐";
          summary = addedBadge ? `新增 ${addedBadge} · 全季已收齐` : "全季已收齐";
        } else if (anyAcquired) {
          summary =
            resolvedMediaType === "movie"
              ? "高清片源已就位"
              : addedBadge
                ? `新增 ${addedBadge}`
                : "已入库可播放";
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

        day.landed.push({
          key: `${dateKey}:${subjectKey}`,
          notificationId: latest.id,
          workflowRunId: latest.workflowRunId,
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
          playable: Boolean(
            meta?.playable ||
              anySeasonComplete ||
              anyAcquired ||
              anyInitWithFiles ||
              addedRanges.length > 0,
          ),
          createdAt: latest.createdAt,
        });
        continue;
      }

      // Otherwise classify as `attention` (`partial` / `no_coverage` / `transfer_failed` / `failed`)
      const hasTransferFailed = latestPerDrive.some((it) => it.kind === "transfer_failed");
      const hasFailedOrRetrying = latestPerDrive.some(
        (it) => it.report?.status === "failed" || it.report?.status === "retrying",
      );
      const hasPartial =
        missingRanges.length > 0 &&
        latestPerDrive.some((it) => it.report?.status === "partial");
      const hasNoCoverage = latestPerDrive.some(
        (it) => it.kind === "no_coverage" || it.report?.status === "no_coverage",
      );

      const attKind: FeedAttentionItem["kind"] = hasTransferFailed
        ? "transfer_failed"
        : hasFailedOrRetrying
          ? "failed"
          : hasPartial
            ? "partial"
            : hasNoCoverage
              ? "no_coverage"
              : "partial";

      let agentLines = collectProblemLines(latestPerDrive);
      if (agentLines.length === 0) {
        agentLines = [
          attKind === "no_coverage"
            ? "暂未搜到可用片源，后续巡检继续跟进"
            : attKind === "partial"
              ? "部分已播集数暂未搜到片源"
              : retriableRunId ? "获取受阻，可点击重试" : "本次获取受阻",
        ];
      }

      const summary = agentLines.join(" · ");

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
        missingBadge: missingBadge ? `仍缺 ${missingBadge}` : null,
        missingRanges,
        agentLines,
        ...(selectionPreference ? { selectionPreference } : {}),
        kind: attKind,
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

  // Index extra enriched episodes per `tv:{tmdbId}:s{seasonNumber}` in case TMDB added
  // newly-announced episodes beyond `state.episodes` on active airing seasons.
  const enrichedEpisodesBySeasonKey = new Map<
    string,
    Array<{ episodeNumber: number; info: EnrichedEpisodeAirInfo }>
  >();
  if (input.episodeAirDateLookup) {
    for (const [rawKey, rawVal] of input.episodeAirDateLookup) {
      const m = /^tv:(\d+):s(\d+):e(\d+)$/.exec(rawKey);
      if (!m) continue;
      const seasonPrefix = `tv:${m[1]}:s${m[2]}`;
      const epNum = Number(m[3]);
      const info: EnrichedEpisodeAirInfo =
        typeof rawVal === "string" ? { airDate: rawVal, name: null } : rawVal;
      const arr = enrichedEpisodesBySeasonKey.get(seasonPrefix) ?? [];
      arr.push({ episodeNumber: epNum, info });
      enrichedEpisodesBySeasonKey.set(seasonPrefix, arr);
    }
  }

  // Populate Today (`offset === 0`) & Future (`+1 .. +3`) scheduled releases/episodes
  // using REAL `EpisodeState.airDate` with fallback to `tmdb_enrichment_cache` `airDate` & episode `name`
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
        obtainedByCode: Map<string, boolean>;
        episodeTitleByCode: Map<string, string>;
        movieObtained: boolean;
        anyPlayable: boolean;
      }
    >
  >();

  const seenActiveEnrichedSeasonKeys = new Set<string>();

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
      const obtained = episodes.some((e) => e.obtained);
      const existing = byShow.get(key);
      if (!existing) {
        byShow.set(key, {
          tmdbId: title.tmdbId,
          mediaType: "movie",
          title: title.title,
          posterPath,
          isMovie: true,
          codes: [],
          obtainedByCode: new Map(),
          episodeTitleByCode: new Map(),
          movieObtained: obtained,
          anyPlayable: Boolean(obtained || meta?.playable),
        });
      } else {
        existing.movieObtained = existing.movieObtained || obtained;
        existing.anyPlayable = existing.anyPlayable || obtained;
      }
      continue;
    }

    const addScheduledEpisode = (
      episodeCode: string,
      episodeNumber: number | null,
      airDateStr: string,
      obtained: boolean,
      candidateTitle: string | null,
    ) => {
      const dateStr = airDateStr.slice(0, 10);
      const day = dayByIso.get(dateStr);
      if (!day || day.offset < 0) return; // Only Today (0) and Future (+1..+3)

      let byShow = scheduledGroupsByDate.get(dateStr);
      if (!byShow) {
        byShow = new Map();
        scheduledGroupsByDate.set(dateStr, byShow);
      }
      const showKey = `${title.type}:${title.tmdbId}:s${season.seasonNumber}`;
      const formattedCode = formatEpisodeBadgeCode(season.seasonNumber, episodeCode);
      const realEpTitle =
        episodeNumber !== null &&
        candidateTitle &&
        !isPlaceholderEpisodeTitle(candidateTitle, episodeNumber, formattedCode)
          ? candidateTitle.trim()
          : null;

      let group = byShow.get(showKey);
      if (!group) {
        group = {
          tmdbId: title.tmdbId,
          mediaType: meta?.mediaType === "anime" ? "anime" : title.type,
          title: title.title,
          posterPath,
          isMovie: false,
          codes: [],
          obtainedByCode: new Map(),
          episodeTitleByCode: new Map(),
          movieObtained: false,
          anyPlayable: Boolean(obtained || meta?.playable),
        };
        byShow.set(showKey, group);
      }
      if (!group.codes.includes(formattedCode)) {
        group.codes.push(formattedCode);
      }
      group.obtainedByCode.set(
        formattedCode,
        Boolean(group.obtainedByCode.get(formattedCode) || obtained),
      );
      if (realEpTitle && !group.episodeTitleByCode.has(formattedCode)) {
        group.episodeTitleByCode.set(formattedCode, realEpTitle);
      }
      group.anyPlayable = group.anyPlayable || obtained;
    };

    const seenEpisodeNumsInState = new Set<number>();
    for (const ep of episodes) {
      const { episodeNumber } = parseEpisodeCodeParts(ep.episodeCode);
      if (episodeNumber !== null) {
        seenEpisodeNumsInState.add(episodeNumber);
      }
      const enriched =
        episodeNumber !== null
          ? resolveEnrichedEpisodeInfo(
              input.episodeAirDateLookup,
              title.tmdbId,
              season.seasonNumber,
              episodeNumber,
            )
          : null;
      const effectiveAirDate = ep.airDate ?? enriched?.airDate ?? null;
      if (!effectiveAirDate) continue;

      const candidateTitle = enriched?.name ?? ep.title ?? null;
      addScheduledEpisode(
        ep.episodeCode,
        episodeNumber,
        effectiveAirDate,
        ep.obtained,
        candidateTitle,
      );
    }

    // Also include newly-announced upcoming episodes in `tmdb_enrichment_cache` for active seasons
    const seasonLookupPrefix = `tv:${title.tmdbId}:s${season.seasonNumber}`;
    if (season.status === "active" && !seenActiveEnrichedSeasonKeys.has(seasonLookupPrefix)) {
      seenActiveEnrichedSeasonKeys.add(seasonLookupPrefix);
      const extraList = enrichedEpisodesBySeasonKey.get(seasonLookupPrefix) ?? [];
      for (const extra of extraList) {
        if (seenEpisodeNumsInState.has(extra.episodeNumber)) continue;
        if (!extra.info.airDate) continue;
        const nsKey = mediaNamespaceKey(title.type, title.tmdbId);
        const alreadyObtained = unifiedObtainedEpisodeKeys.has(
          `${nsKey}|s${season.seasonNumber}|e${extra.episodeNumber}`,
        );
        const code = `S${String(season.seasonNumber).padStart(2, "0")}E${String(
          extra.episodeNumber,
        ).padStart(2, "0")}`;
        addScheduledEpisode(
          code,
          extra.episodeNumber,
          extra.info.airDate,
          alreadyObtained,
          extra.info.name ?? null,
        );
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
      const singleCode = !group.isMovie && group.codes.length === 1 ? group.codes[0] : undefined;
      const singleEpTitle = singleCode ? group.episodeTitleByCode.get(singleCode) : undefined;
      const epTitleSuffix = singleEpTitle ? ` · ${singleEpTitle}` : "";
      const allObtained = group.isMovie
        ? group.movieObtained
        : group.codes.length > 0 && group.codes.every((c) => group.obtainedByCode.get(c));
      const anyScheduledObtained = group.isMovie
        ? group.movieObtained
        : group.codes.some((c) => Boolean(group.obtainedByCode.get(c)));

      const label = group.isMovie
        ? allObtained
          ? "已入库"
          : day.isToday
            ? "今日院线 / 流媒体上映"
            : "院线 / 流媒体上映"
        : allObtained
          ? `已入库 ${codeText}${epTitleSuffix}`
          : day.isToday
            ? `今日排期 · 更新 ${codeText}${epTitleSuffix}`
            : `更新 ${codeText}${epTitleSuffix}`;

      day.scheduled.push({
        key: `${dateStr}:sched:${groupKey}`,
        tmdbId: group.tmdbId,
        mediaType: group.mediaType,
        title: group.title,
        posterPath: group.posterPath,
        label,
        obtained: allObtained,
        playable: anyScheduledObtained && group.anyPlayable,
      });
    }
  }

  for (const day of days) {
    day.badgeCount = day.landed.length + day.attention.length + day.scheduled.length;
  }

  return days;
}

export async function getFeedPageData(): Promise<FeedPageData> {
  const repo = getWorkflowRepository();
  const demo = isDemoMode();
  const accountId = await getCurrentAccountId();
  const isAuth = Boolean(accountId && accountId !== "acct_unauthenticated");
  const nowMs = Date.now();
  const eightDaysAgoIso = new Date(nowMs - 8 * 86_400_000).toISOString();

  // Unified account storage pool (`connectedStorageId: null`) — zero `?w=` workspace fragmentation
  const [lib, feedNotifications, activeRuns, storedCollections, brainDocs, rawCachedEdition] =
    await Promise.all([
      getCinemaLibraryData(undefined),
      isAuth
        ? repo
            .listNotifications({
              limit: 200,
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
      loadCueBrainDocs(repo, accountId),
      isAuth && !demo
        ? repo.getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY).catch(() => null)
        : Promise.resolve(null),
    ]);

  const driveLabelById = new Map<string, string>();
  const driveBrandById = new Map<string, string>();
  const driveBrandByNickname = new Map<string, string | null>();
  for (const s of lib.rawStorages) {
    const nickname = s.label?.trim();
    const brandName = isRegisteredStorageProvider(s.provider)
      ? shortDriveLabel(getStorageBrand(s.provider).label)
      : undefined;
    driveLabelById.set(s.id, nickname || brandName || s.provider);
    if (brandName) {
      driveBrandById.set(s.id, brandName);
      if (nickname) {
        const shortNick = shortDriveLabel(nickname);
        if (shortNick && !LANDED_DRIVE_BRAND_BY_UPPER.has(shortNick.toUpperCase())) {
          const prev = driveBrandByNickname.get(shortNick);
          driveBrandByNickname.set(
            shortNick,
            prev === undefined || prev === brandName ? brandName : null,
          );
        }
      }
    }
  }

  // Batch-load `tmdb_enrichment_cache` for tracked TV/anime seasons so Today & +1..+3 upcoming
  // schedules populate from real TMDB episode `airDate` & `name`, and warm up to 8 uncached active seasons.
  const tvTitleKeys: Array<{ tmdbKind: "tv"; tmdbId: number }> = [];
  const seenTvIds = new Set<number>();
  const trackedTvSeasons = new Map<
    string,
    { tmdbId: number; seasonNumber: number; active: boolean }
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
      if (!existing || !isTmdbEnrichmentFresh(existing, nowMs, { seasonSettled: false })) {
        warmTargets.push({
          tmdbKind: "tv",
          tmdbId: item.tmdbId,
          seasonNumber: item.seasonNumber,
          seasonSettled: false,
        });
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
    driveBrandById,
    driveBrandByNickname,
    episodeAirDateLookup,
  });

  const collections = resolveCollectionLiveStatus(
    storedCollections,
    lib.posterEntries,
    activeRunTmdbKeys,
  );

  // Instant 0ms edition when cached! When uncached in production, let client fetch `/api/feed/edition`
  // asynchronously so `/feed` SSR never blocks on a cold LLM call.
  const cachedEdition = parseStoredCueEdition(rawCachedEdition);
  const todayIssueDate = toShanghaiIssueDate();
  let editionView: CueEditionView | null = null;
  let editionNeedsLazyLoad = false;

  if (
    cachedEdition &&
    cachedEdition.units.length > 0 &&
    cachedEdition.source === "llm" &&
    cachedEdition.issueDate === todayIssueDate
  ) {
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
