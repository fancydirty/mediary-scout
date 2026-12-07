import {
  DEFAULT_ACCOUNT_ID,
  type AcquisitionSeasonScope,
  type AuditEvent,
  type EpisodeCopy,
  type EpisodeState,
  type MediaTitle,
  type NotificationEvent,
  type TrackedSeason,
  type WorkflowKind,
  type WorkflowRun,
  type WorkflowRunMetadata,
  type WorkflowStatus,
} from "./domain.js";
import type { AgentMemoryStore } from "./agent-memory.js";
import type { LanguageModel } from "ai";
import { runTvAcquisitionV2, type RunTvAcquisitionV2Request } from "./acquisition-v2/run-tv-v2.js";
import type { TitleResearchOptions } from "./acquisition-v2/title-research.js";
import type { BridgedV2Result } from "./acquisition-v2/workflow-v2-bridge.js";
import { makeProgressSink } from "./acquisition-v2/progress-sink.js";
import { makeAgentTraceSink, combineToolEventSinks } from "./acquisition-v2/agent-trace-sink.js";
import { runMovieAcquisitionV2, type MovieAcquisitionV2Result, type RunMovieAcquisitionV2Request } from "./movie-workflow-v2.js";
import type { JevJudge } from "./jev-judge.js";
import type { AcquisitionDriveContext, ResourceProvider, StorageExecutor } from "./ports.js";
import type { PersistWorkflowRunSnapshotInput, WorkflowRepository } from "./repository.js";
import { userMessageDrive } from "./user-requests.js";
import { formatReportPushText, stampReplaceNotification } from "./notification-report.js";
import { shortDriveLabel } from "./storage-brands.js";
import { episodeCodeFromFileName } from "./episode-code.js";
import {
  createLocalSubtitleLandingPort,
  type LocalSubtitleLandingPort,
} from "./local-subtitles.js";

/**
 * Phase 7d — production persist wrappers on the V2 engine. These mirror the old
 * runner.ts `*AndPersist` functions (same persisted record shapes so the
 * repository/frontend are unchanged) but the semantic loop is the sandboxed
 * strong agent (`model` injected) instead of the old weak AgentNodes. type2 /
 * series / type3 are the same resource-sync workflow; only the persistence
 * convention (single record vs per-season records, kind, trigger) differs.
 */

interface TvV2Common {
  title: MediaTitle;
  categoryParentId: string;
  resourceProvider: ResourceProvider;
  storage: StorageExecutor;
  model: LanguageModel;
  repository: WorkflowRepository;
  /** §7: owning account, stamped onto the persisted tracking record so a
   *  multi-user acquisition stays owned by the user who triggered it. */
  accountId?: string;
  /** Tree model: owning connected storage (drive/workspace), stamped alongside
   *  accountId so the record stays pinned to the drive it landed on. */
  connectedStorageId?: string | null;
  workflowRun: WorkflowRunMetadata;
  searchBudget?: number;
  maxSteps?: number;
  preferredLanguage?: string;
  /** Global quality preference ("high"/"medium"); undefined = 不限 (no guidance). */
  qualityPreference?: "high" | "medium";
  /** User-authored standing selection preference (supersedes qualityPreference when non-empty). */
  selectionPreference?: string;
  /** The run's drive brand ("pan115" | "quark") — selects brand-specific skill. */
  storageProvider?: string;
  /** assrt token (Settings → 字幕来源). Undefined = 字幕流程不触发。 */
  assrtToken?: string;
  /** Optional Jev candidate prefilter (Settings); resolved per account by the worker. */
  jevJudge?: JevJudge;
  /** Agent memory on/off (Settings → AI 模型, default on). When on, the repository
   *  itself is the memory store, scoped to `accountId`. */
  agentMemory?: boolean;
  /** Web-reference tools (alternate titles, fan-season ↔ TMDB episode mapping). */
  titleResearch?: TitleResearchOptions;
  /** Ordered active drives for this account in unified multi-drive mode. */
  drives?: AcquisitionDriveContext[];
  /**
   * Wall clock for the run. Drives the engine's timestamps (including the
   * terminal notification's `createdAt`) AND the persisted `finishedAt`, which
   * is stamped *after* the acquisition awaits — so completion time reflects when
   * the run actually ended, not when it was claimed. Defaults to live time;
   * tests inject a deterministic clock. (See worker.ts: passing a precomputed
   * `finishedAt` as a call argument used to freeze it at run-start.)
   */
  now?: () => string;
}

function resolveNow(input: { now?: () => string }): () => string {
  return input.now ?? (() => new Date().toISOString());
}

// ⚠ TS does not excess-property-check spread expressions: a field spread by worker.ts that is NOT listed here is silently dropped (this happened to jevJudge on 2026-09-20 and was only caught by the live A/B). Every optional worker→workflow field must appear in TvV2Common, here, and in run-tv-v2.ts.
function passthrough(
  input: TvV2Common,
  seasons?: readonly number[],
): {
  searchBudget?: number;
  maxSteps?: number;
  preferredLanguage?: string;
  qualityPreference?: "high" | "medium";
  selectionPreference?: string;
  storageProvider?: string;
  assrtToken?: string;
  localSubtitlePort?: LocalSubtitleLandingPort;
  jevJudge?: JevJudge;
  memory?: { store: AgentMemoryStore; accountId: string; drive?: string };
  titleResearch?: TitleResearchOptions;
  drives?: AcquisitionDriveContext[];
} {
  return {
    ...memoryOption(input),
    ...localSubtitlePortOption({ ...input, ...(seasons ? { seasons } : {}) }),
    ...(input.searchBudget === undefined ? {} : { searchBudget: input.searchBudget }),
    ...(input.maxSteps === undefined ? {} : { maxSteps: input.maxSteps }),
    ...(input.preferredLanguage === undefined ? {} : { preferredLanguage: input.preferredLanguage }),
    ...(input.qualityPreference === undefined ? {} : { qualityPreference: input.qualityPreference }),
    ...(input.selectionPreference === undefined ? {} : { selectionPreference: input.selectionPreference }),
    ...(input.storageProvider === undefined ? {} : { storageProvider: input.storageProvider }),
    ...(input.assrtToken === undefined ? {} : { assrtToken: input.assrtToken }),
    ...(input.jevJudge === undefined ? {} : { jevJudge: input.jevJudge }),
    ...(input.titleResearch === undefined ? {} : { titleResearch: input.titleResearch }),
    ...(input.drives === undefined ? {} : { drives: input.drives }),
  };
}

function localSubtitlePortOption(input: {
  repository: WorkflowRepository;
  accountId?: string;
  title: MediaTitle;
  seasons?: readonly number[];
  assrtToken?: string;
}): { localSubtitlePort?: LocalSubtitleLandingPort } {
  if (!input.assrtToken || !input.assrtToken.trim()) return {};
  if (!input.repository.upsertLocalSubtitle || !input.repository.listLocalSubtitles) return {};
  const allowedSeasons = input.seasons?.filter((s) => Number.isInteger(s) && s > 0);
  return {
    localSubtitlePort: createLocalSubtitleLandingPort({
      repository: input.repository,
      accountId: input.accountId ?? DEFAULT_ACCOUNT_ID,
      tmdbId: input.title.tmdbId,
      mediaType: input.title.type,
      ...(allowedSeasons && allowedSeasons.length > 0 ? { allowedSeasons } : {}),
      ...(allowedSeasons && allowedSeasons.length === 1 ? { defaultSeasonNumber: allowedSeasons[0] } : {}),
    }),
  };
}

/** The repository IS the memory store; memory is on unless the account turned it off. */
function memoryOption(input: {
  repository: WorkflowRepository;
  accountId?: string;
  agentMemory?: boolean;
  connectedStorageId?: string | null;
  storageProvider?: string;
}): {
  memory?: { store: AgentMemoryStore; accountId: string; drive?: string };
} {
  if (input.agentMemory === false) return {};
  // The concrete drive (two 115 accounts are two drives); the brand only when the
  // run carries no connected storage (legacy single-drive setups).
  const drive = input.connectedStorageId ?? input.storageProvider;
  return { memory: { store: input.repository, accountId: input.accountId ?? DEFAULT_ACCOUNT_ID, ...(drive ? { drive } : {}) } };
}

/** Episodes of this work (on this drive) that hold an old + replacement copy on
 *  purpose — every run of it protects its existing files and says so to the agent,
 *  so a later keep-larger dedup cannot undo a replacement. A failed read fails
 *  CLOSED: it is logged and the run still protects its existing files, only without
 *  naming episodes (it must never fail a patrol, nor let one delete a kept copy). */
async function protectExistingOption(input: {
  repository: WorkflowRepository;
  accountId?: string;
  connectedStorageId?: string | null;
  title: MediaTitle;
}): Promise<{ protectExisting?: NonNullable<RunTvAcquisitionV2Request["protectExisting"]> }> {
  try {
    const sources = await input.repository.listEpisodeSources({
      accountId: input.accountId ?? DEFAULT_ACCOUNT_ID,
      drive: userMessageDrive(input.connectedStorageId),
      titleKey: input.title.id,
    });
    return sources.length > 0 ? { protectExisting: { episodes: sources.map((s) => s.episode) } } : {};
  } catch (error) {
    console.error(`[user-message] could not read episode sources of ${input.title.id}: ${String(error).slice(0, 300)}`);
    return { protectExisting: { episodes: "unknown" } };
  }
}

const LINK_HISTORY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** This work's transfers from the last 30 days, excluding the run in progress.
 *  Read lazily once the orchestrator starts; a failing read is logged and treated
 *  as an empty list (fail open — it must never fail a run). */
function linkHistoryOption(input: {
  repository: WorkflowRepository;
  accountId?: string;
  connectedStorageId?: string | null;
  title: MediaTitle;
  workflowRunId: string;
  now: () => string;
}): { linkHistory: NonNullable<RunTvAcquisitionV2Request["linkHistory"]> } {
  const accountId = input.accountId ?? DEFAULT_ACCOUNT_ID;
  const drive = userMessageDrive(input.connectedStorageId);
  const titleKey = input.title.id;
  return {
    linkHistory: {
      list: async () => {
        try {
          const since = new Date(Date.parse(input.now()) - LINK_HISTORY_WINDOW_MS).toISOString();
          return await input.repository.listLinkHistory({
            accountId,
            drive,
            titleKey,
            since,
            excludeRunId: input.workflowRunId,
          });
        } catch (error) {
          console.error(`[link-history] could not read link history of ${titleKey}: ${String(error).slice(0, 300)}`);
          return [];
        }
      },
    },
  };
}

/** This work's rejected resources (account + work scoped), for every run of it: the
 *  search filter and the transfer-time guard keep a patrol from landing what the
 *  user rejected. Read lazily on every search/transfer; a failing read is logged and
 *  treated as an empty list (fail open — it must never fail a patrol). */
function rejectedLookupOption(input: {
  repository: WorkflowRepository;
  accountId?: string;
  title: MediaTitle;
}): { rejectedLookup: NonNullable<RunTvAcquisitionV2Request["rejectedLookup"]> } {
  const accountId = input.accountId ?? DEFAULT_ACCOUNT_ID;
  return {
    rejectedLookup: {
      list: async () => {
        try {
          return (await input.repository.listRejectedResources({ accountId, titleKey: input.title.id })).map((r) => ({
            episode: r.episode,
            linkKey: r.linkKey,
            label: r.label,
            sizeBytes: r.sizeBytes,
          }));
        } catch (error) {
          console.error(`[user-message] could not read rejected resources of ${input.title.id}: ${String(error).slice(0, 300)}`);
          return [];
        }
      },
    },
  };
}

/** The run's onProgress: live activity progress (for the activity page) AND the
 *  durable per-step trace (for post-mortem复盘), combined + isolated so one can't
 *  break the other. `apiCallCount` surfaces the 115 budget burn per step (real 115
 *  only; fakes omit it). */
function progressAndTraceSink(input: {
  repository: WorkflowRepository;
  workflowRunId: string;
  neededHint: number;
  storage: StorageExecutor;
}): ReturnType<typeof combineToolEventSinks> {
  return combineToolEventSinks(
    makeProgressSink({
      repository: input.repository,
      workflowRunId: input.workflowRunId,
      neededHint: input.neededHint,
    }),
    makeAgentTraceSink({
      repository: input.repository,
      workflowRunId: input.workflowRunId,
      apiCallCount: () => input.storage.apiCallCount?.(),
    }),
  );
}

export const EXTRA_OR_TRAILER_FILE_RE =
  /(?:^|[\s._\-[\]()])(?:trailer|teaser|sample|featurette|behind[\s._-]*the[\s._-]*scenes|making[\s._-]*of|deleted[\s._-]*scenes?|bonus|extras?|preview|promo|ncop|nced)(?:$|[\s._\-[\]()])|(?:预告片?|花絮|片花|特辑|幕后|删减片段|彩蛋)/i;

export function isExtraOrTrailerFileName(name: string | undefined): boolean {
  if (!name) return false;
  const stem = name.replace(/\.[A-Za-z0-9]+$/, "");
  return EXTRA_OR_TRAILER_FILE_RE.test(stem);
}

const MAIN_VIDEO_THRESHOLD_BYTES = 100 * 1024 * 1024;
const SAMPLE_FILTER_BYTES = 20 * 1024 * 1024;

export function sortVideosDesc<T extends { id: string; sizeBytes: number }>(files: readonly T[]): T[] {
  return [...files].sort((a, b) => {
    const diff = (b.sizeBytes || 0) - (a.sizeBytes || 0);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });
}

export function filterOutTinySamples<T extends { id: string; sizeBytes: number }>(sortedDesc: readonly T[]): T[] {
  if (sortedDesc.length <= 1) return [...sortedDesc];
  const largestSize = sortedDesc[0]?.sizeBytes ?? 0;
  if (largestSize < MAIN_VIDEO_THRESHOLD_BYTES) {
    return [...sortedDesc];
  }
  const kept = sortedDesc.filter((f) => (f.sizeBytes || 0) >= SAMPLE_FILTER_BYTES);
  return kept.length > 0 ? kept : [sortedDesc[0]!];
}

const ROMAN_PART_VALUES: Readonly<Record<string, number>> = {
  I: 1,
  II: 2,
  III: 3,
  IV: 4,
  V: 5,
  VI: 6,
  VII: 7,
  VIII: 8,
  IX: 9,
  X: 10,
  XI: 11,
  XII: 12,
};

const ROMAN_TOKEN_SOURCE = "XII|XI|IX|VIII|VII|VI|IV|V|III|II|I|X";

const PART_OR_EPISODE_RE = new RegExp(
  `(?:^|[^A-Za-z0-9])(?:Part|Pt|Episode)[\\s._-]*(?:0*(\\d{1,4})|(${ROMAN_TOKEN_SOURCE}))(?=$|[^A-Za-z0-9])`,
  "i",
);

const STANDALONE_ROMAN_PART_RE = new RegExp(
  `[\\s._-](${ROMAN_TOKEN_SOURCE})(?=$|[\\s._-]+(?:(?:19|20)\\d{2}|\\d{3,4}[pi]\\b|\\d{1,2}[Kk]\\b|[Bb]lu-?[Rr]ay|BLURAY|[Bb][Dd][Rr]ip|[Ww][Ee][Bb]-?[Dd][Ll]|[Ww][Ee][Bb][Rr]ip|[Hh][Dd][Tt][Vv]|[Dd][Vv][Dd][Rr]ip|[Rr][Ee][Mm][Uu][Xx]|[hx]\\.?26[45]))`,
);

const CHINESE_PART_OR_EP_RE = /第\s*0*(\d{1,4})\s*(?:话|話|期|回|部分|篇)/;

const X_OF_Y_RE = /(?:^|[^A-Za-z0-9])0*(\d{1,3})[\s._-]*of[\s._-]*0*(\d{1,3})(?=$|[^A-Za-z0-9])/i;

const RELEASE_DATE_RE = /(?:^|[^0-9])((?:19[5-9]|20\d)\d)[-._]?(0[1-9]|1[0-2])[-._]?(0[1-9]|[12]\d|3[01])(?=$|[^0-9])/g;

const CHINESE_ORDER_MARKER_RE =
  /([上中下])(?:集|篇)(?=$|[^A-Za-z0-9\u4e00-\u9fff])|(?:^|[\s._\-(（【\[])([上中下])(?:部)?(?=$|[\s._\-)）】\]]|[\s._-]+(?:(?:19|20)\d{2}|\d{3,4}[pi]|4[Kk]|Blu-?Ray|WEB|HDTV|[hx]\.?26[45]))/i;

const CJK_SMALL_NUM_VALUES: Readonly<Record<string, number>> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

/** Part/Pt marker followed by a distinct episode number (e.g. `Part 2 [01]`, `Part 2 - 01`,
 *  `Part 2 EP01`, `Part 2 第01话`), distinguishing split-cour anime from documentary episodes
 *  like `28.Up.Part.2.1984.mkv` where `Part 2` itself is the episode number. */
const SUB_SEASON_PART_WITH_EP_RE = new RegExp(
  `(?:^|[^A-Za-z0-9])(?:Part|Pt)[\\s._-]*(?:0*([1-9])|(${ROMAN_TOKEN_SOURCE}))(?=[\\s._\\]\\)\\-–—]+(?:\\[\\s*0*\\d{1,3}\\s*\\]|[-–—]\\s*0*\\d{1,3}(?=$|[^A-Za-z0-9])|(?:EP|E)[\\s._-]*0*\\d{1,3}(?=$|[^A-Za-z0-9])|第\\s*0*\\d{1,3}\\s*(?:集|话|話|期|回)))`,
  "i",
);

const EXPLICIT_SEASON_WORD_RE =
  /(?:^|[^A-Za-z0-9])Season[\s._-]*0*([1-9]\d?)(?=$|[^A-Za-z0-9])|(?:^|[^A-Za-z0-9])([1-9]\d?)(?:st|nd|rd|th)[\s._-]*Season(?=$|[^A-Za-z0-9])/i;

const CHINESE_SEASON_WORD_RE = /第\s*(?:0*([1-9]\d?)|([一二两三四五六七八九]))\s*季/;

const STANDALONE_S_TAG_RE = /(?:^|[^A-Za-z0-9])[Ss]0*([1-9]\d?)(?=$|[^A-Za-z0-9])/;

const COUR_MARKER_RE =
  /(?:^|[^A-Za-z0-9])Cour[\s._-]*0*([1-9])(?=$|[^A-Za-z0-9])|(?:^|[^A-Za-z0-9])([1-9])(?:st|nd|rd|th)[\s._-]*Cour(?=$|[^A-Za-z0-9])/i;

const SECOND_HALF_COUR_ZH_RE = /(?:下半季|后半季|後半季)/;

function parseExplicitSeasonTag(stem: string): number | null {
  const sEp = /(?:^|[^A-Za-z0-9])[Ss][Ee]?0*([1-9]\d?)[Ee]0*\d/.exec(stem);
  if (sEp?.[1]) return Number(sEp[1]);
  const word = EXPLICIT_SEASON_WORD_RE.exec(stem);
  const wordNum = word?.[1] ?? word?.[2];
  if (wordNum) {
    const n = Number(wordNum);
    if (n > 0 && n <= 30) return n;
  }
  const zh = CHINESE_SEASON_WORD_RE.exec(stem);
  if (zh?.[1]) {
    const n = Number(zh[1]);
    if (n > 0 && n <= 30) return n;
  } else if (zh?.[2]) {
    return CJK_SMALL_NUM_VALUES[zh[2]] ?? null;
  }
  const sTag = STANDALONE_S_TAG_RE.exec(stem);
  if (sTag?.[1]) {
    const n = Number(sTag[1]);
    if (n > 0 && n <= 30) return n;
  }
  return null;
}

/** Identify a follow-up sub-season / split-cour pack marker (`Season 2`, `S2`, `S02E..`,
 *  `2nd Season`, `第2季`, `Part 2 [01]`, `Cour 2`, `下半季`) inside a merged TMDB season.
 *  Never matches earlier seasons (`parsedSeason <= seasonNumber`) or bare title numerals (`三体2`). */
function detectFollowUpSubSeasonKey(fileName: string | undefined, seasonNumber: number): string | null {
  if (!fileName) return null;
  const stem = fileName.replace(/\.[A-Za-z0-9]+$/, "").trim();
  const explicitSeason = parseExplicitSeasonTag(stem);
  if (explicitSeason !== null && explicitSeason > seasonNumber) {
    return `season:${explicitSeason}`;
  }
  const malformed =
    /(?:^|[^A-Za-z0-9])[Ss][Ee]?0*([1-9]\d?)[\s._-]+(?:([Ee][Pp]?)\s*)?(\d{1,4})(?=$|[^A-Za-z0-9])/.exec(stem);
  if (malformed?.[1] && malformed[3]) {
    const n = Number(malformed[1]);
    const epNum = Number(malformed[3]);
    if (n > seasonNumber && n <= 30 && epNum > 0 && (Boolean(malformed[2]) || !looksLikeReleaseYear(malformed[3], epNum))) {
      return `season:${n}`;
    }
  }
  const xSe = /(?:^|[^A-Za-z0-9])0*([1-9]\d?)[xX](\d{2,4})(?=$|[^A-Za-z0-9])/.exec(stem);
  if (xSe?.[1] && xSe[2]) {
    const n = Number(xSe[1]);
    const epNum = Number(xSe[2]);
    if (n > seasonNumber && n <= 30 && epNum > 0 && !looksLikeReleaseYear(xSe[2], epNum)) {
      return `season:${n}`;
    }
  }
  const partWithEp = SUB_SEASON_PART_WITH_EP_RE.exec(stem);
  if (partWithEp) {
    const partNum = partWithEp[1]
      ? Number(partWithEp[1])
      : partWithEp[2]
        ? ROMAN_PART_VALUES[partWithEp[2].toUpperCase()] ?? 0
        : 0;
    if (partNum >= 2) return `part:${partNum}`;
  }
  const cour = COUR_MARKER_RE.exec(stem);
  const courRaw = cour?.[1] ?? cour?.[2];
  if (courRaw) {
    const courNum = Number(courRaw);
    if (courNum >= 2) return `cour:${courNum}`;
  }
  if (SECOND_HALF_COUR_ZH_RE.test(stem)) {
    return "cour:2";
  }
  return null;
}

function extractDirectSubSeasonEpisode(stem: string): number | null {
  const sEp = /[Ss]\d{1,2}[Ee]0*(\d{1,4})/.exec(stem);
  if (sEp?.[1]) {
    const n = Number(sEp[1]);
    if (n > 0) return n;
  }
  const malformed =
    /(?:^|[^A-Za-z0-9])[Ss][Ee]?\d{1,2}[\s._-]+(?:([Ee][Pp]?)\s*)?0*(\d{1,4})(?=$|[^A-Za-z0-9])/.exec(stem);
  if (malformed?.[2]) {
    const n = Number(malformed[2]);
    if (n > 0 && (Boolean(malformed[1]) || !looksLikeReleaseYear(malformed[2], n))) return n;
  }
  const xSe = /(?:^|[^A-Za-z0-9])\d{1,2}[xX]0*(\d{2,4})(?=$|[^A-Za-z0-9])/.exec(stem);
  if (xSe?.[1]) {
    const n = Number(xSe[1]);
    if (n > 0 && !looksLikeReleaseYear(xSe[1], n)) return n;
  }
  const epTag = /(?:^|[^A-Za-z0-9])(?:EP[\s._-]*|E\s*)0*(\d{1,4})(?=$|[^A-Za-z0-9])/i.exec(stem);
  if (epTag?.[1]) {
    const n = Number(epTag[1]);
    if (n > 0 && !looksLikeReleaseYear(epTag[1], n)) return n;
  }
  const zh = /第\s*0*(\d{1,4})\s*(?:集|话|話|期|回)/.exec(stem);
  if (zh?.[1]) {
    const n = Number(zh[1]);
    if (n > 0) return n;
  }
  const bracketed = [...stem.matchAll(/\[\s*0*(\d{1,3})\s*\]/g)];
  if (bracketed.length === 1 && bracketed[0]?.[1]) {
    const n = Number(bracketed[0][1]);
    if (n > 0) return n;
  }
  return null;
}

/** Extract exact 1..N local episode numbers across a homogeneous sub-season pack. */
function resolveContiguousSubSeasonPack(
  files: readonly SeasonDirectoryVideoFile[],
  expectedCount: number,
): SeasonDirectoryVideoFile[] | null {
  if (files.length !== expectedCount || expectedCount < 2) return null;
  if (!files.every((f) => Boolean(f.name?.trim()))) return null;
  const stems = files.map((f) => f.name!.replace(/\.[A-Za-z0-9]+$/, "").trim());

  const validateAndOrder = (nums: readonly (number | null)[]): SeasonDirectoryVideoFile[] | null => {
    const ordered = new Array<SeasonDirectoryVideoFile | undefined>(expectedCount);
    for (let i = 0; i < files.length; i += 1) {
      const n = nums[i];
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > expectedCount) return null;
      if (ordered[n - 1] !== undefined) return null;
      ordered[n - 1] = files[i]!;
    }
    return ordered.every((f): f is SeasonDirectoryVideoFile => f !== undefined) ? ordered : null;
  };

  const directOrder = validateAndOrder(stems.map((s) => extractDirectSubSeasonEpisode(s)));
  if (directOrder) return directOrder;

  const tokenLists = stems.map((s) => stripSeasonFileTechTokens(s).match(/\d+/g) ?? []);
  const tokenCount = tokenLists[0]?.length ?? 0;
  if (tokenCount >= 1 && tokenLists.every((t) => t.length === tokenCount)) {
    const varyingIndices: number[] = [];
    for (let i = 0; i < tokenCount; i += 1) {
      if (new Set(tokenLists.map((t) => Number(t[i]))).size > 1) varyingIndices.push(i);
    }
    if (varyingIndices.length === 1) {
      const v = varyingIndices[0]!;
      return validateAndOrder(
        tokenLists.map((t) => {
          const raw = t[v]!;
          return raw.length <= 4 ? Number(raw) : null;
        }),
      );
    }
  }
  return null;
}

function parseContiguousEpisodeRange(codes: readonly string[]): { first: number; length: number } | null {
  if (codes.length === 0) return null;
  const nums: number[] = [];
  let expectedSeason: number | null = null;
  for (const code of codes) {
    const m = /^S(\d+)E(\d+)$/i.exec(code);
    if (!m?.[1] || !m[2]) return null;
    const s = Number(m[1]);
    const e = Number(m[2]);
    if (expectedSeason === null) expectedSeason = s;
    else if (s !== expectedSeason) return null;
    nums.push(e);
  }
  nums.sort((a, b) => a - b);
  for (let i = 1; i < nums.length; i += 1) {
    if (nums[i] !== nums[i - 1]! + 1) return null;
  }
  return { first: nums[0]!, length: nums.length };
}

function looksLikeReleaseYear(rawDigits: string, num: number): boolean {
  return rawDigits.length === 4 && num >= 1900 && num <= 2099;
}

function stripSeasonFileTechTokens(stem: string): string {
  return stem
    .replace(/\d{3,4}[pi]\b/gi, " ")
    .replace(/\b\d{1,2}k\b/gi, " ")
    .replace(/[hx]\.?26[45]/gi, " ")
    .replace(/(?:^|[^A-Za-z0-9])(?:hdr10\+?|av1)(?=$|[^A-Za-z0-9])/gi, " ")
    .replace(/\d+(?:\.\d+)?\s*(?:fps|帧|bit)/gi, " ")
    .replace(/\d+\s*audios?/gi, " ")
    .replace(/(?:dd(?:p|\+)?|e?ac-?3|aac|dts(?:-?hd)?(?:\s*ma)?|truehd|atmos|flac|opus|lpcm)[\s._-]*\d\.\d/gi, " ")
    .replace(/(?:19|20)\d{2}/g, " ")
    .replace(/s\d{1,2}(?!\d)/gi, " ");
}

function compareEpisodeCodes(a: string, b: string): number {
  const ma = /^S(\d+)E(\d+)$/i.exec(a);
  const mb = /^S(\d+)E(\d+)$/i.exec(b);
  if (ma && mb) {
    const sDiff = Number(ma[1]) - Number(mb[1]);
    if (sDiff !== 0) return sDiff;
    return Number(ma[2]) - Number(mb[2]);
  }
  return a.localeCompare(b, undefined, { numeric: true });
}

export type SeasonFileEpisodeClassification =
  | { kind: "matched"; code: string; confidence: "explicit" | "heuristic" }
  | { kind: "other_season" }
  | { kind: "unmapped" };

/** Classify a file inside a known `Season NN` directory into:
 *  - `matched` (`explicit` tag vs `heuristic` Roman/bare-number guess),
 *  - `other_season` (explicitly names another season — misfiled, never falls back),
 *  - `unmapped` (no episode signal in filename alone). */
export function classifySeasonFileEpisode(
  fileName: string | undefined,
  seasonNumber: number,
  explicitCode: string | null,
): SeasonFileEpisodeClassification {
  const seasonPrefix = `S${String(seasonNumber).padStart(2, "0")}`;
  const formatEp = (epNum: number): string => `${seasonPrefix}E${String(epNum).padStart(2, "0")}`;
  // The file sits in this season's directory. The parser reports a season-less name
  // (`第3集`) as S01; it is this season's episode. A code naming another season — or
  // one with no file name to show it was season-less — is misfiled: `other_season`.
  const inThisSeason = (code: string): SeasonFileEpisodeClassification => {
    const parts = /^S(\d+)E(\d+)$/.exec(code);
    if (!parts || Number(parts[1]) === seasonNumber) {
      return { kind: "matched", code, confidence: "explicit" };
    }
    return fileName === undefined || /[Ss]\d{1,2}[Ee]\d/.test(fileName)
      ? { kind: "other_season" }
      : { kind: "matched", code: `${seasonPrefix}E${parts[2]}`, confidence: "explicit" };
  };
  if (explicitCode) return inThisSeason(explicitCode);
  if (!fileName) return { kind: "unmapped" };
  const named = episodeCodeFromFileName(fileName);
  if (named) return inThisSeason(named);
  const stem = fileName.replace(/\.[A-Za-z0-9]+$/, "").trim();
  // Malformed season+episode notations seen in real cloud-drive packs, e.g.:
  // `天蝎.H265.1080P.SE01.18.mkv`, `Show.S01.E05.mkv`, `Show.S01.EP05.mkv`, `Show.S01-05.mkv`.
  const malformedSeasonEp =
    /(?:^|[^A-Za-z0-9])[Ss][Ee]?(\d{1,2})[\s._-]+(?:([Ee][Pp]?)\s*)?(\d{1,4})(?=$|[^A-Za-z0-9])/.exec(stem);
  if (malformedSeasonEp?.[1] && malformedSeasonEp[3]) {
    const parsedSeason = Number(malformedSeasonEp[1]);
    const epRaw = malformedSeasonEp[3];
    const epNum = Number(epRaw);
    const hasExplicitEpTag = Boolean(malformedSeasonEp[2]);
    if (parsedSeason > 0 && epNum > 0 && (hasExplicitEpTag || !looksLikeReleaseYear(epRaw, epNum))) {
      return parsedSeason === seasonNumber
        ? { kind: "matched", code: `S${String(parsedSeason).padStart(2, "0")}E${String(epNum).padStart(2, "0")}`, confidence: "explicit" }
        : { kind: "other_season" };
    }
  }
  // Classic `1x05` / `02x18` notation (require 2-4 digit episode so `16x9` / `4x3` never match).
  const xSeasonEp = /(?:^|[^A-Za-z0-9])(\d{1,2})[xX](\d{2,4})(?=$|[^A-Za-z0-9])/.exec(stem);
  if (xSeasonEp?.[1] && xSeasonEp[2]) {
    const parsedSeason = Number(xSeasonEp[1]);
    const epNum = Number(xSeasonEp[2]);
    if (parsedSeason > 0 && epNum > 0 && !looksLikeReleaseYear(xSeasonEp[2], epNum)) {
      return parsedSeason === seasonNumber
        ? { kind: "matched", code: `S${String(parsedSeason).padStart(2, "0")}E${String(epNum).padStart(2, "0")}`, confidence: "explicit" }
        : { kind: "other_season" };
    }
  }
  // Explicit season word/tag naming a different season (`Season 2 [01]`, `2nd Season [01]`,
  // `第2季 [01]`, `[Show S2][01]`): never collide with this season's episode numbers.
  const explicitSeasonTag = parseExplicitSeasonTag(stem);
  if (explicitSeasonTag !== null && explicitSeasonTag !== seasonNumber) {
    return { kind: "other_season" };
  }
  const bareDigits = /^0*(\d{1,4})$/.exec(stem);
  if (bareDigits?.[1]) {
    const epNum = Number(bareDigits[1]);
    if (epNum > 0) {
      return { kind: "matched", code: formatEp(epNum), confidence: "explicit" };
    }
  }
  // `EP03`, `EP.03`, `EP-03`, `E03`, `E 03` (guard against release years like `Wall-E 2008`).
  const epTag = /(?:^|[^A-Za-z0-9])(?:EP[\s._-]*|E\s*)0*(\d{1,4})(?=$|[^A-Za-z0-9])/i.exec(stem);
  if (epTag?.[1]) {
    const epNum = Number(epTag[1]);
    if (epNum > 0 && !looksLikeReleaseYear(epTag[1], epNum)) {
      return { kind: "matched", code: formatEp(epNum), confidence: "explicit" };
    }
  }
  // Chinese episode/part counters missed by `第N集`: `第03话`, `第05期`, `第12回`, `第2部分`, `第3篇`.
  const chinesePart = CHINESE_PART_OR_EP_RE.exec(stem);
  if (chinesePart?.[1]) {
    const epNum = Number(chinesePart[1]);
    if (epNum > 0) {
      return { kind: "matched", code: formatEp(epNum), confidence: "explicit" };
    }
  }
  // Documentary / miniseries part notations: `28.Up.Part1.1984`, `49.up.Part.2.2005`, `Pt.III`, `Episode.2`.
  // Skip when `Part N` is followed by its own distinct episode counter (`Part 2 [01]`, `Part 2 - 01`).
  const isSplitCourPartWithEp = SUB_SEASON_PART_WITH_EP_RE.test(stem);
  const partMatch = isSplitCourPartWithEp ? null : PART_OR_EPISODE_RE.exec(stem);
  if (partMatch?.[1]) {
    const epNum = Number(partMatch[1]);
    if (epNum > 0 && !looksLikeReleaseYear(partMatch[1], epNum)) {
      return { kind: "matched", code: formatEp(epNum), confidence: "explicit" };
    }
  } else if (partMatch?.[2]) {
    const romanNum = ROMAN_PART_VALUES[partMatch[2].toUpperCase()];
    if (romanNum && romanNum > 0) {
      return { kind: "matched", code: formatEp(romanNum), confidence: "explicit" };
    }
  }
  // BBC / PBS documentary `1of3` / `2 of 6` counters.
  const xOfY = X_OF_Y_RE.exec(stem);
  if (xOfY?.[1] && xOfY[2]) {
    const epNum = Number(xOfY[1]);
    const totalNum = Number(xOfY[2]);
    if (epNum > 0 && totalNum >= 2 && epNum <= totalNum) {
      return { kind: "matched", code: formatEp(epNum), confidence: "explicit" };
    }
  }
  // Case-sensitive uppercase Roman numeral part marker before release year / tech tag / end of stem,
  // e.g. `42.up.I.1998.1080p`, `28.up.II.1984.1080p`. Marked `heuristic` so out-of-range title numerals
  // (e.g. `World.War.II.1999` in a 1-episode season) still demote cleanly to season-level fallback.
  const romanMatch = STANDALONE_ROMAN_PART_RE.exec(stem);
  if (romanMatch?.[1]) {
    const before = stem.slice(0, romanMatch.index);
    const isEnglishPronounI = romanMatch[1] === "I" && /(?:^|[\s._-])and$/i.test(before);
    const romanNum = !isEnglishPronounI ? ROMAN_PART_VALUES[romanMatch[1]] : undefined;
    if (romanNum && romanNum > 0) {
      return { kind: "matched", code: formatEp(romanNum), confidence: "heuristic" };
    }
  }
  // `38~4K`, `52 4K`, `CZZLZDWS-45`: once the technical tokens are gone, a name
  // left with exactly one number names the episode. Two numbers is a guess — none.
  const numbers = stripSeasonFileTechTokens(stem).match(/\d+/g);
  if (numbers?.length === 1 && numbers[0]!.length <= 4) {
    const epNum = Number(numbers[0]);
    if (epNum > 0) {
      return { kind: "matched", code: formatEp(epNum), confidence: "heuristic" };
    }
  }
  return { kind: "unmapped" };
}

/** Infer an episode code for a file already placed inside a known `Season NN`
 *  directory when `episodeCodeFromFileName` returned null (e.g. `1.mp4`..`8.mp4`
 *  or `EP03.mkv`). Used ONLY for attributing already-marked `obtainedEpisodes` to
 *  their storage drive and file IDs — never to decide whether an episode is obtained
 *  (that stays 100% the agent's `markObtained`). */
export function inferSeasonFileEpisodeCode(
  fileName: string | undefined,
  seasonNumber: number,
  explicitCode: string | null,
): string | null {
  const result = classifySeasonFileEpisode(fileName, seasonNumber, explicitCode);
  return result.kind === "matched" ? result.code : null;
}

export interface SeasonDirectoryVideoFile {
  id: string;
  name?: string;
  sizeBytes: number;
  episodeCode: string | null;
}

export interface AssignSeasonDirectoryFilesInput {
  videoFiles: readonly SeasonDirectoryVideoFile[];
  seasonNumber: number;
  targetCodes: readonly string[];
  /** All episode codes known for this season (obtained + unobtained + existing).
   *  Heuristic matches outside this set (e.g. `7.Plus.Seven` → `S02E07` in a 1-ep season)
   *  demote to unmapped instead of hijacking or blocking season-level fallback. */
  knownSeasonCodes?: ReadonlySet<string>;
  /** File IDs already bound to existing `present` copies on this `(season, storage)`. */
  existingFileIds?: ReadonlySet<string>;
  /** Allow deterministic season-level fallbacks (varying-number stripping, `上/中/下`,
   *  distinct `YYYY-MM-DD` dates, and exact 1-to-1 single remaining file ↔ episode). */
  allowFallback?: boolean;
  /** Skip files lacking a non-empty file name (used by Virtual Emby backfill). */
  requireFileName?: boolean;
}

function dedupAndFilterSeasonFiles(files: readonly SeasonDirectoryVideoFile[]): SeasonDirectoryVideoFile[] {
  const filtered = files.length > 1 ? filterOutTinySamples(sortVideosDesc(files)) : [...files];
  const dedup: SeasonDirectoryVideoFile[] = [];
  const seen = new Set<string>();
  for (const f of filtered) {
    if (seen.has(f.id)) continue;
    seen.add(f.id);
    dedup.push(f);
  }
  return dedup;
}

/** Map a season directory's video listing to `targetCodes`, sharing one canonical
 *  implementation across live V2 landing (`runner-v2.ts`) and historical Virtual
 *  Emby backfill (`virtual-emby-backfill.ts`). Never binds cross-season misfiled
 *  files, trailers/extras, tiny samples, or stray explicit episodes. */
export function assignSeasonDirectoryFiles(
  input: AssignSeasonDirectoryFilesInput,
): Map<string, SeasonDirectoryVideoFile[]> {
  const targetSet = new Set(input.targetCodes);
  if (targetSet.size === 0 || input.videoFiles.length === 0) {
    return new Map();
  }
  const knownSet = new Set(input.knownSeasonCodes ?? []);
  for (const code of targetSet) knownSet.add(code);
  const seasonPrefix = `S${String(input.seasonNumber).padStart(2, "0")}`;

  const explicitByCode = new Map<string, SeasonDirectoryVideoFile[]>();
  const heuristicByCode = new Map<string, SeasonDirectoryVideoFile[]>();
  const unmappedRaw: SeasonDirectoryVideoFile[] = [];
  const followUpSubSeasonRaw: Array<{ file: SeasonDirectoryVideoFile; key: string }> = [];
  let largestMainSize = 0;

  for (const vf of input.videoFiles) {
    if (!vf.id) continue;
    if (input.requireFileName && !vf.name?.trim()) continue;
    if (isExtraOrTrailerFileName(vf.name)) continue;
    if (Number.isFinite(vf.sizeBytes) && vf.sizeBytes > largestMainSize) {
      largestMainSize = vf.sizeBytes;
    }
    if (input.existingFileIds?.has(vf.id)) continue;

    const subSeasonKey = detectFollowUpSubSeasonKey(vf.name, input.seasonNumber);
    const classified = classifySeasonFileEpisode(vf.name, input.seasonNumber, vf.episodeCode);
    if (classified.kind === "other_season") {
      if (subSeasonKey) {
        followUpSubSeasonRaw.push({ file: vf, key: subSeasonKey });
      }
      continue;
    }
    const hasCanonicalSameSeasonCode =
      classified.kind === "matched" &&
      classified.confidence === "explicit" &&
      /[Ss]\d{1,2}[Ee]\d/.test(vf.name ?? "");
    if (
      !hasCanonicalSameSeasonCode &&
      subSeasonKey &&
      (subSeasonKey.startsWith("part:") || subSeasonKey.startsWith("cour:"))
    ) {
      // Split-cour pack inside the same TMDB season (e.g. `Part 2 [01..12]`, `Cour 2 [01..12]`).
      // Keep out of regular `S01E01..E12` slots so it cannot collide with Part 1,
      // while letting already-canonical `Cour 2 S01E13` names bind directly.
      followUpSubSeasonRaw.push({ file: vf, key: subSeasonKey });
      continue;
    }
    if (classified.kind === "unmapped") {
      unmappedRaw.push(vf);
      continue;
    }
    if (classified.confidence === "explicit") {
      const bucket = explicitByCode.get(classified.code) ?? [];
      bucket.push(vf);
      explicitByCode.set(classified.code, bucket);
      continue;
    }
    if (knownSet.has(classified.code)) {
      const bucket = heuristicByCode.get(classified.code) ?? [];
      bucket.push(vf);
      heuristicByCode.set(classified.code, bucket);
    } else {
      // Out-of-range title number (e.g. `21.up.1977` → `S03E21` in a 1-ep season).
      unmappedRaw.push(vf);
    }
  }

  const assigned = new Map<string, SeasonDirectoryVideoFile[]>();
  for (const [code, files] of explicitByCode) {
    if (targetSet.has(code)) assigned.set(code, [...files]);
  }
  for (const [code, files] of heuristicByCode) {
    if (explicitByCode.has(code)) {
      // Another file explicitly claimed this episode; demote the weaker guess to unmapped.
      unmappedRaw.push(...files);
    } else if (targetSet.has(code)) {
      assigned.set(code, [...files]);
    }
  }

  if (input.allowFallback) {
    let remainingCodes = [...targetSet].filter((c) => !assigned.has(c)).sort(compareEpisodeCodes);
    let pool =
      largestMainSize >= MAIN_VIDEO_THRESHOLD_BYTES
        ? unmappedRaw.filter((f) => (f.sizeBytes || 0) >= SAMPLE_FILTER_BYTES)
        : [...unmappedRaw];

    // 1. Constant title-number stripping across >= 2 unmapped files (e.g. `三体2 01.mkv`, `三体2 02.mkv`).
    if (remainingCodes.length > 0 && pool.length >= 2 && pool.every((f) => Boolean(f.name?.trim()))) {
      const tokenLists = pool.map((f) =>
        stripSeasonFileTechTokens(f.name!.replace(/\.[A-Za-z0-9]+$/, "").trim()).match(/\d+/g) ?? [],
      );
      const tokenCount = tokenLists[0]?.length ?? 0;
      if (tokenCount >= 2 && tokenLists.every((t) => t.length === tokenCount)) {
        const varyingIndices: number[] = [];
        for (let i = 0; i < tokenCount; i += 1) {
          const vals = new Set(tokenLists.map((t) => Number(t[i])));
          if (vals.size > 1) varyingIndices.push(i);
        }
        if (varyingIndices.length === 1) {
          const v = varyingIndices[0]!;
          const proposed = pool.map((f, idx) => {
            const raw = tokenLists[idx]![v]!;
            const epNum = Number(raw);
            return {
              file: f,
              epNum,
              code: epNum > 0 && raw.length <= 4 ? `${seasonPrefix}E${String(epNum).padStart(2, "0")}` : null,
            };
          });
          const proposedCodes = proposed.map((p) => p.code);
          const allValidAndUnique =
            proposedCodes.every((c): c is string => c !== null && knownSet.has(c)) &&
            new Set(proposedCodes).size === proposed.length;
          if (allValidAndUnique) {
            const remainingSet = new Set(remainingCodes);
            const resolvedIds = new Set<string>();
            for (const p of proposed) {
              if (!p.code) continue;
              if (remainingSet.has(p.code) && !assigned.has(p.code)) {
                assigned.set(p.code, [p.file]);
              }
              resolvedIds.add(p.file.id);
            }
            pool = pool.filter((f) => !resolvedIds.has(f.id));
            remainingCodes = [...targetSet].filter((c) => !assigned.has(c)).sort(compareEpisodeCodes);
          }
        }
      }
    }

    // 1.5. Merged-season / split-cour sub-season offset pack (common for anime on TMDB,
    // e.g. `Kyokou Suiri S1 [01..12]` + `Season 2 [01..12]` landed inside a 24-ep Season 01).
    // Fires ONLY when:
    // - earlier episodes of this season are already bound (assigned now or present in existingFileIds);
    // - remainingCodes is a contiguous >= 2 block starting strictly after E01 (e.g. E13..E24);
    // - zero unrelated unmapped videos remain in `pool`;
    // - every follow-up sub-season file shares one identical marker (`season:2` / `part:2` / `cour:2`)
    //   and resolves to the exact contiguous local sequence `1..N` (`N === remainingCodes.length`).
    const subSeasonPool =
      largestMainSize >= MAIN_VIDEO_THRESHOLD_BYTES
        ? followUpSubSeasonRaw.filter((x) => (x.file.sizeBytes || 0) >= SAMPLE_FILTER_BYTES)
        : [...followUpSubSeasonRaw];
    const hasPriorBound = assigned.size > 0 || (input.existingFileIds?.size ?? 0) > 0;
    if (
      hasPriorBound &&
      pool.length === 0 &&
      remainingCodes.length >= 2 &&
      subSeasonPool.length === remainingCodes.length
    ) {
      const range = parseContiguousEpisodeRange(remainingCodes);
      const distinctKeys = new Set(subSeasonPool.map((x) => x.key));
      if (range && range.first > 1 && distinctKeys.size === 1) {
        const ordered = resolveContiguousSubSeasonPack(
          subSeasonPool.map((x) => x.file),
          remainingCodes.length,
        );
        if (ordered) {
          for (let i = 0; i < ordered.length; i += 1) {
            assigned.set(remainingCodes[i]!, [ordered[i]!]);
          }
          remainingCodes = [];
        }
      }
    }

    // 2. Exact Chinese `上`/`下` (2 eps) or `上`/`中`/`下` (3 eps) marker set.
    if (remainingCodes.length === pool.length && (pool.length === 2 || pool.length === 3)) {
      const orderRank: Record<string, number> = { 上: 1, 中: 2, 下: 3 };
      const marked = pool.map((f) => {
        const stem = (f.name ?? "").replace(/\.[A-Za-z0-9]+$/, "").trim();
        const m = CHINESE_ORDER_MARKER_RE.exec(stem);
        const marker = m?.[1] ?? m?.[2] ?? null;
        return { file: f, marker };
      });
      const markerSet = new Set(marked.map((x) => x.marker).filter((m): m is string => m !== null));
      const validPair = pool.length === 2 && markerSet.size === 2 && markerSet.has("上") && markerSet.has("下");
      const validTriple =
        pool.length === 3 && markerSet.size === 3 && markerSet.has("上") && markerSet.has("中") && markerSet.has("下");
      if (validPair || validTriple) {
        const sorted = [...marked].sort((a, b) => orderRank[a.marker!]! - orderRank[b.marker!]!);
        for (let i = 0; i < sorted.length; i += 1) {
          assigned.set(remainingCodes[i]!, [sorted[i]!.file]);
        }
        pool = [];
        remainingCodes = [];
      }
    }

    // 3. Exact distinct `YYYY-MM-DD` / `YYYYMMDD` release dates (variety/talk/docs).
    if (remainingCodes.length === pool.length && pool.length >= 2) {
      const dated = pool.map((f) => {
        const stem = (f.name ?? "").replace(/\.[A-Za-z0-9]+$/, "").trim();
        const matches = [...stem.matchAll(RELEASE_DATE_RE)].map((m) => `${m[1]}${m[2]}${m[3]}`);
        return { file: f, date: matches.length === 1 ? matches[0]! : null };
      });
      const dateSet = new Set(dated.map((d) => d.date).filter((d): d is string => d !== null));
      if (dateSet.size === pool.length) {
        const sorted = [...dated].sort((a, b) => a.date!.localeCompare(b.date!));
        for (let i = 0; i < sorted.length; i += 1) {
          assigned.set(remainingCodes[i]!, [sorted[i]!.file]);
        }
        pool = [];
        remainingCodes = [];
      }
    }

    // 4. Unambiguous 1-to-1 single remaining video file ↔ single remaining episode.
    if (remainingCodes.length === 1 && pool.length === 1) {
      assigned.set(remainingCodes[0]!, [pool[0]!]);
    }
  }

  const out = new Map<string, SeasonDirectoryVideoFile[]>();
  for (const [code, files] of assigned) {
    const cleaned = dedupAndFilterSeasonFiles(files);
    if (cleaned.length > 0) out.set(code, cleaned);
  }
  return out;
}

interface TouchedSeasonDriveScan {
  drive: NonNullable<BridgedV2Result["touchedTargetDrives"]>[number];
  seasonDirId: string;
  videoFiles: Array<{ id: string; name?: string; sizeBytes: number; episodeCode: string | null }>;
  byEp: Map<string, { fileIds: string[]; sizeBytes: number }>;
  /** Video files whose names name no episode. */
  unmappedFileCount: number;
}

async function scanTouchedSeasonDrives(
  touched: NonNullable<BridgedV2Result["touchedTargetDrives"]>,
  seasonNumber: number,
): Promise<TouchedSeasonDriveScan[]> {
  const results = await Promise.all(
    touched.map(async (drive): Promise<TouchedSeasonDriveScan | null> => {
      const seasonDirId = drive.seasonDirectoryIds[seasonNumber];
      if (!seasonDirId) return null;
      let videoFiles: Array<{ id: string; name?: string; sizeBytes: number; episodeCode: string | null }> = [];
      try {
        videoFiles = await drive.executor.listVideoFiles(seasonDirId);
      } catch {
        videoFiles = [];
      }
      const byEp = new Map<string, { fileIds: string[]; sizeBytes: number }>();
      let unmappedFileCount = 0;
      for (const vf of videoFiles) {
        const classified = classifySeasonFileEpisode(vf.name, seasonNumber, vf.episodeCode);
        if (classified.kind === "other_season") {
          // A misfiled episode of another season says plenty and must not draw the fallback to its drive.
          continue;
        }
        if (classified.kind === "unmapped") {
          if (!isExtraOrTrailerFileName(vf.name)) unmappedFileCount += 1;
          continue;
        }
        const cur = byEp.get(classified.code) ?? { fileIds: [], sizeBytes: 0 };
        cur.fileIds.push(vf.id);
        cur.sizeBytes += vf.sizeBytes;
        byEp.set(classified.code, cur);
      }
      return { drive, seasonDirId, videoFiles, byEp, unmappedFileCount };
    }),
  );
  return results.filter((s): s is TouchedSeasonDriveScan => s !== null);
}

function createLazySeasonScans(
  touched: BridgedV2Result["touchedTargetDrives"],
  seasonNumber: number,
): () => Promise<TouchedSeasonDriveScan[]> {
  let promise: Promise<TouchedSeasonDriveScan[]> | undefined;
  return () => {
    promise ??= scanTouchedSeasonDrives(touched ?? [], seasonNumber);
    return promise;
  };
}

/**
 * Which drive each episode the agent marked this run is on, read from the season
 * directories the run touched. One drive with files takes them all; otherwise a
 * file name naming the episode places it. An episode no name names still goes
 * somewhere: to the drive with the most files whose names name nothing, else the
 * primary. Dropped, it would be missing again on the next patrol, found again in
 * the directory and reported as new every day (伟大的长征: `38~4K.mp4`,
 * `CZZLZDWS-45.mkv`).
 */
function countUnmappedFilesForSeason(
  scan: TouchedSeasonDriveScan,
  seasonNumber: number,
  knownSeasonCodes?: ReadonlySet<string>,
): number {
  if (!knownSeasonCodes || knownSeasonCodes.size === 0) return scan.unmappedFileCount;
  let count = scan.unmappedFileCount;
  for (const vf of scan.videoFiles) {
    if (isExtraOrTrailerFileName(vf.name)) continue;
    const classified = classifySeasonFileEpisode(vf.name, seasonNumber, vf.episodeCode);
    if (classified.kind === "matched" && classified.confidence === "heuristic" && !knownSeasonCodes.has(classified.code)) {
      count += 1;
    }
  }
  return count;
}

function attributeLandedEpisodes(
  scans: readonly TouchedSeasonDriveScan[],
  landed: readonly string[],
  primaryStorageId: string | null,
  seasonNumber?: number,
  knownSeasonCodes?: ReadonlySet<string>,
): Map<string, Set<string>> {
  const byDrive = new Map<string, Set<string>>();
  const place = (storageId: string, code: string) => {
    const set = byDrive.get(storageId) ?? new Set<string>();
    set.add(code);
    byDrive.set(storageId, set);
  };
  if (landed.length === 0) return byDrive;
  const nonEmpty = scans.filter((s) => s.videoFiles.length > 0);
  const only = nonEmpty.length === 1 ? nonEmpty[0] : scans.length === 1 ? scans[0] : undefined;
  if (only) {
    for (const code of landed) place(only.drive.storageId, code);
    return byDrive;
  }
  const landedSet = new Set(landed);
  const placed = new Set<string>();
  for (const scan of scans) {
    for (const code of scan.byEp.keys()) {
      if (!landedSet.has(code)) continue;
      place(scan.drive.storageId, code);
      placed.add(code);
    }
  }
  const unplaced = landed.filter((code) => !placed.has(code));
  if (unplaced.length > 0) {
    let target: string | null = null;
    let most = 0;
    for (const scan of scans) {
      const isPrimary = scan.drive.storageId === primaryStorageId;
      const unmapped =
        seasonNumber !== undefined
          ? countUnmappedFilesForSeason(scan, seasonNumber, knownSeasonCodes)
          : scan.unmappedFileCount;
      if (unmapped > most || (unmapped === most && most > 0 && isPrimary)) {
        target = scan.drive.storageId;
        most = unmapped;
      }
    }
    target ??= primaryStorageId;
    if (target) for (const code of unplaced) place(target, code);
  }
  return byDrive;
}

async function resolvePrimaryDriveSeasonEpisodes(input: {
  repository: WorkflowRepository;
  accountId: string;
  primaryStorageId: string | null;
  seasonResult: BridgedV2Result["seasons"][number];
  touchedTargetDrives: BridgedV2Result["touchedTargetDrives"];
  getScans?: () => Promise<TouchedSeasonDriveScan[]>;
  /** See recordTouchedSeasonCopies. */
  priorObtained?: ReadonlySet<string>;
}): Promise<EpisodeState[]> {
  const touched = input.touchedTargetDrives ?? [];
  if (touched.length === 0 || !input.primaryStorageId) {
    return input.seasonResult.episodes;
  }
  const scans = input.getScans
    ? await input.getScans()
    : await scanTouchedSeasonDrives(touched, input.seasonResult.season.seasonNumber);
  const nonEmptyScans = scans.filter((s) => s.videoFiles.length > 0);
  const primaryScan = scans.find((s) => s.drive.storageId === input.primaryStorageId);
  const seasonNumber = input.seasonResult.season.seasonNumber;
  const knownSeasonCodes = new Set(input.seasonResult.episodes.map((ep) => ep.episodeCode));
  const prior = input.priorObtained ?? new Set<string>();
  const landed = input.seasonResult.episodes
    .filter((ep) => ep.obtained && !prior.has(ep.episodeCode))
    .map((ep) => ep.episodeCode);
  if (
    (touched.length === 1 && primaryScan) ||
    (nonEmptyScans.length === 1 && nonEmptyScans[0]!.drive.storageId === input.primaryStorageId)
  ) {
    if (!primaryScan || landed.length === 0) return input.seasonResult.episodes;
    const needsIds = input.seasonResult.episodes.some(
      (ep) => ep.obtained && !prior.has(ep.episodeCode) && ep.verifiedFileIds.length === 0,
    );
    if (!needsIds) return input.seasonResult.episodes;
    const resolved = assignSeasonDirectoryFiles({
      videoFiles: primaryScan.videoFiles,
      seasonNumber,
      targetCodes: landed,
      knownSeasonCodes,
      allowFallback: prior.size === 0,
    });
    if (resolved.size === 0) return input.seasonResult.episodes;
    return input.seasonResult.episodes.map((ep) => {
      if (!ep.obtained || prior.has(ep.episodeCode) || ep.verifiedFileIds.length > 0) return ep;
      const files = resolved.get(ep.episodeCode);
      return files && files.length > 0 ? { ...ep, verifiedFileIds: files.map((f) => f.id) } : ep;
    });
  }
  const existingState = await input.repository.getTrackedSeasonState(
    input.seasonResult.season.id,
    { accountId: input.accountId, connectedStorageId: input.primaryStorageId },
  );
  const priorByCode = new Map(
    (existingState?.episodes ?? []).filter((e) => e.obtained).map((e) => [e.episodeCode, e.verifiedFileIds]),
  );
  const onPrimary = attributeLandedEpisodes(
    scans,
    landed,
    input.primaryStorageId,
    seasonNumber,
    knownSeasonCodes,
  ).get(input.primaryStorageId);
  const byEp = new Map<string, string[]>();
  if (primaryScan) {
    for (const [code, info] of primaryScan.byEp) {
      byEp.set(code, info.fileIds);
    }
    if (onPrimary && onPrimary.size > 0) {
      const resolved = assignSeasonDirectoryFiles({
        videoFiles: primaryScan.videoFiles,
        seasonNumber,
        targetCodes: [...onPrimary],
        knownSeasonCodes,
        allowFallback: prior.size === 0,
      });
      for (const [code, files] of resolved) {
        if (files.length > 0) byEp.set(code, files.map((f) => f.id));
      }
    }
  }
  return input.seasonResult.episodes.map((ep) => {
    const driveFiles = ep.obtained ? byEp.get(ep.episodeCode) : undefined;
    const priorFiles = priorByCode.get(ep.episodeCode);
    const hasDriveFiles = Boolean(driveFiles && driveFiles.length > 0);
    const obtainedOnPrimary = Boolean(onPrimary?.has(ep.episodeCode)) || priorFiles !== undefined;
    return {
      ...ep,
      obtained: obtainedOnPrimary,
      verifiedFileIds: hasDriveFiles ? driveFiles! : priorFiles ?? [],
    };
  });
}

async function recordTouchedSeasonCopies(input: {
  repository: WorkflowRepository;
  accountId: string;
  primaryStorageId: string | null;
  title: MediaTitle;
  seasonResult: BridgedV2Result["seasons"][number];
  touchedTargetDrives: BridgedV2Result["touchedTargetDrives"];
  runId: string;
  recordedAt: string;
  getScans?: () => Promise<TouchedSeasonDriveScan[]>;
  /** Episodes the primary drive already held before this run. Their copies were
   *  recorded when they landed; this run carries no file ids for them, so it must not
   *  record them again, nor hand them to another drive. */
  priorObtained?: ReadonlySet<string>;
}): Promise<EpisodeCopy[]> {
  if (!input.repository.upsertEpisodeCopies) {
    return [];
  }
  const touched = input.touchedTargetDrives ?? [];
  const obtainedEpisodes = input.seasonResult.episodes.filter((ep) => ep.obtained);
  if (obtainedEpisodes.length === 0) {
    return [];
  }
  const prior = input.priorObtained ?? new Set<string>();
  const landedThisRun = obtainedEpisodes.filter((ep) => !prior.has(ep.episodeCode));
  const landedCodes = new Set(landedThisRun.map((ep) => ep.episodeCode));

  // If no multi-drive coordinator ran (or only the primary drive was touched),
  // record episode_copies against the primary drive when known — only for what
  // landed this run: an already-current patrol has nothing to record (issue #369).
  if (touched.length === 0) {
    if (!input.primaryStorageId || landedThisRun.length === 0) return [];
    const copies: EpisodeCopy[] = landedThisRun.map((ep) => ({
      trackedSeasonId: input.seasonResult.season.id,
      episodeCode: ep.episodeCode,
      storageId: input.primaryStorageId!,
      fileIds: [...ep.verifiedFileIds],
      sizeBytes: null,
      quality: null,
      runId: input.runId,
      recordedAt: input.recordedAt,
    }));
    await input.repository.upsertEpisodeCopies(copies);
    return copies;
  }

  // Inspect each touched drive's season directory to attribute episodes and file sizes
  // to the exact storageId where they landed (C8 single source of truth).
  // An empty directory created during a read-only probe on another drive (0 videoFiles)
  // must not prevent single-drive attribution when only one drive actually holds files.
  const scans = input.getScans
    ? await input.getScans()
    : await scanTouchedSeasonDrives(touched, input.seasonResult.season.seasonNumber);
  // A read-only inspection also counts a drive as touched; its directory shows the
  // earlier episodes too, which were recorded when they landed — only this run's are
  // attributed.
  const seasonNumber = input.seasonResult.season.seasonNumber;
  const knownSeasonCodes = new Set(input.seasonResult.episodes.map((ep) => ep.episodeCode));
  const attribution = attributeLandedEpisodes(
    scans,
    [...landedCodes],
    input.primaryStorageId,
    seasonNumber,
    knownSeasonCodes,
  );

  const copies: EpisodeCopy[] = [];
  const verifiedByCode = new Map(
    obtainedEpisodes.map((e) => [e.episodeCode, e.verifiedFileIds]),
  );
  for (const scan of scans) {
    const { drive, seasonDirId, videoFiles, byEp } = scan;
    const driveCodes = [...(attribution.get(drive.storageId) ?? [])];
    // What a secondary drive already held: kept in its snapshot below, and a reason
    // not to share its directory's bytes among this run's episodes.
    const existingDriveState =
      drive.storageId !== input.primaryStorageId && driveCodes.length > 0
        ? await input.repository.getTrackedSeasonState(input.seasonResult.season.id, {
            accountId: input.accountId,
            connectedStorageId: drive.storageId,
          })
        : null;
    const driveHeldBefore =
      drive.storageId === input.primaryStorageId
        ? prior.size > 0
        : (existingDriveState?.episodes ?? []).some((e) => e.obtained);
    // Opaque names: share the directory's bytes among the episodes — only when the
    // directory holds nothing but this run's files (no episode the drive held before).
    const dirHoldsOnlyThisRun = !driveHeldBefore;
    const resolvedByEp = assignSeasonDirectoryFiles({
      videoFiles,
      seasonNumber,
      targetCodes: driveCodes,
      knownSeasonCodes,
      allowFallback: dirHoldsOnlyThisRun,
    });
    const infoForCode = (code: string): { fileIds: string[]; sizeBytes: number } | undefined => {
      const files = resolvedByEp.get(code);
      if (files && files.length > 0) {
        return {
          fileIds: files.map((f) => f.id),
          sizeBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0),
        };
      }
      return byEp.get(code);
    };
    const perFileFallbackBytes =
      resolvedByEp.size === 0 && byEp.size === 0 && videoFiles.length > 0 && driveCodes.length > 0 && dirHoldsOnlyThisRun
        ? Math.round(videoFiles.reduce((sum, vf) => sum + vf.sizeBytes, 0) / driveCodes.length)
        : null;
    for (const code of driveCodes) {
      const info = infoForCode(code);
      const fallbackFileIds = verifiedByCode.get(code) ?? [];
      copies.push({
        trackedSeasonId: input.seasonResult.season.id,
        episodeCode: code,
        storageId: drive.storageId,
        fileIds: info && info.fileIds.length > 0 ? info.fileIds : [...fallbackFileIds],
        sizeBytes: info ? info.sizeBytes : perFileFallbackBytes,
        quality: null,
        runId: input.runId,
        recordedAt: input.recordedAt,
      });
    }

    // If episodes landed on a secondary drive (different from primaryStorageId),
    // also persist/update that drive's (tracked_season_id, connected_storage_id) bucket
    // so `episode_states` and `episode_copies` stay 100% consistent across all drives.
    if (drive.storageId !== input.primaryStorageId && driveCodes.length > 0) {
      const driveCodeSet = new Set(driveCodes);
      const priorByCode = new Map(
        (existingDriveState?.episodes ?? []).filter((e) => e.obtained).map((e) => [e.episodeCode, e.verifiedFileIds]),
      );
      const driveEpisodes = input.seasonResult.episodes.map((ep) => {
        const inDriveSet = driveCodeSet.has(ep.episodeCode);
        const info = inDriveSet ? infoForCode(ep.episodeCode) : undefined;
        const priorFiles = priorByCode.get(ep.episodeCode);
        const isObtained = inDriveSet || priorFiles !== undefined;
        let verifiedFileIds: string[] = [];
        if (info && info.fileIds.length > 0) {
          verifiedFileIds = info.fileIds;
        } else if (priorFiles !== undefined) {
          verifiedFileIds = priorFiles;
        } else if (inDriveSet) {
          verifiedFileIds = ep.verifiedFileIds;
        }
        return {
          ...ep,
          obtained: isObtained,
          verifiedFileIds,
        };
      });
      // The snapshot replaces this drive's records: an episode it held that the run's
      // result has no row for (a provider-ahead episode past the season's range) stays.
      const resultCodes = new Set(input.seasonResult.episodes.map((ep) => ep.episodeCode));
      for (const held of existingDriveState?.episodes ?? []) {
        if (held.obtained && !resultCodes.has(held.episodeCode)) driveEpisodes.push(held);
      }
      const sideRunId = `${input.runId}_drv_${drive.storageId.slice(-8)}`;
      await input.repository.saveWorkflowRunSnapshot({
        accountId: input.accountId,
        connectedStorageId: drive.storageId,
        title: input.title,
        season: {
          ...input.seasonResult.season,
          storageDirectoryId: seasonDirId,
        },
        workflowRun: {
          id: sideRunId,
          kind: "type2_init",
          status: "succeeded",
          trackedSeasonId: input.seasonResult.season.id,
          startedAt: input.recordedAt,
          finishedAt: input.recordedAt,
          auditEvents: [],
        },
        episodes: driveEpisodes,
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });
    }
  }
  // The primary can be given episodes without a scan of its own (no season dir was
  // touched there): record them like its episode_states do.
  const scanned = new Set(scans.map((scan) => scan.drive.storageId));
  for (const [storageId, codes] of attribution) {
    if (scanned.has(storageId)) continue;
    for (const code of codes) {
      copies.push({
        trackedSeasonId: input.seasonResult.season.id,
        episodeCode: code,
        storageId,
        fileIds: [...(verifiedByCode.get(code) ?? [])],
        sizeBytes: null,
        quality: null,
        runId: input.runId,
        recordedAt: input.recordedAt,
      });
    }
  }
  if (copies.length > 0) {
    await input.repository.upsertEpisodeCopies(copies);
  }
  return copies;
}

function appendMultiDriveBreakdownToNotifications(
  notifications: readonly NotificationEvent[],
  touchedTargetDrives: BridgedV2Result["touchedTargetDrives"],
  copies: readonly EpisodeCopy[],
): NotificationEvent[] {
  const touched = touchedTargetDrives ?? [];
  if (touched.length === 0) {
    return [...notifications];
  }
  const storageIdsWithCopies = new Set(copies.map((c) => c.storageId));
  const drivesWithFiles =
    storageIdsWithCopies.size > 0
      ? touched.filter((d) => storageIdsWithCopies.has(d.storageId))
      : [];
  const labelById = new Map(
    touched.map((d) => [d.storageId, shortDriveLabel(d.label)]),
  );
  const driveLabels = [...new Set(drivesWithFiles.map((d) => shortDriveLabel(d.label)))];
  const countByStorage = new Map<string, Set<string>>();
  for (const c of copies) {
    let set = countByStorage.get(c.storageId);
    if (!set) {
      set = new Set();
      countByStorage.set(c.storageId, set);
    }
    set.add(`${c.trackedSeasonId}:${c.episodeCode}`);
  }
  let breakdownLine: string | null = null;
  if (touched.length > 1 && countByStorage.size > 1) {
    const parts: string[] = [];
    for (const [storageId, codes] of countByStorage) {
      const label = labelById.get(storageId) ?? storageId;
      parts.push(`${label} ${codes.size} 集`);
    }
    breakdownLine = `跨盘分布：${parts.join(" · ")}`;
  }
  return notifications.map((n) => {
    if (!n.report) return n;
    const nextReport = {
      ...n.report,
      ...(driveLabels.length > 0 ? { driveLabels } : {}),
      ...(breakdownLine ? { lines: [...n.report.lines, breakdownLine] } : {}),
    };
    return {
      ...n,
      report: nextReport,
      body: breakdownLine ? formatReportPushText(nextReport) : n.body,
    };
  });
}

async function persistSingleSeason(input: {
  kind: WorkflowKind;
  title: MediaTitle;
  bridged: BridgedV2Result;
  workflowRun: WorkflowRunMetadata;
  repository: WorkflowRepository;
  accountId?: string;
  connectedStorageId?: string | null;
  /** See recordTouchedSeasonCopies. */
  priorObtained?: ReadonlySet<string>;
}): Promise<void> {
  const seasonResult = input.bridged.seasons[0]!;
  const accountId = input.accountId ?? DEFAULT_ACCOUNT_ID;
  const primaryStorageId =
    input.connectedStorageId ?? input.bridged.touchedTargetDrives?.[0]?.storageId ?? null;
  const getScans = createLazySeasonScans(
    input.bridged.touchedTargetDrives,
    seasonResult.season.seasonNumber,
  );
  const primaryEpisodes = await resolvePrimaryDriveSeasonEpisodes({
    repository: input.repository,
    accountId,
    primaryStorageId,
    seasonResult,
    touchedTargetDrives: input.bridged.touchedTargetDrives,
    getScans,
    ...(input.priorObtained ? { priorObtained: input.priorObtained } : {}),
  });
  const copies = await recordTouchedSeasonCopies({
    repository: input.repository,
    accountId,
    primaryStorageId,
    title: input.title,
    seasonResult,
    touchedTargetDrives: input.bridged.touchedTargetDrives,
    runId: input.workflowRun.id,
    recordedAt: input.workflowRun.finishedAt ?? input.workflowRun.startedAt,
    getScans,
    ...(input.priorObtained ? { priorObtained: input.priorObtained } : {}),
  });
  const notifications = appendMultiDriveBreakdownToNotifications(
    input.bridged.notifications,
    input.bridged.touchedTargetDrives,
    copies,
  );
  await input.repository.saveWorkflowRunSnapshot({
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId !== undefined ? { connectedStorageId: input.connectedStorageId } : {}),
    title: input.title,
    season: seasonResult.season,
    workflowRun: {
      id: input.workflowRun.id,
      kind: input.kind,
      status: input.bridged.status,
      trackedSeasonId: seasonResult.season.id,
      startedAt: input.workflowRun.startedAt,
      finishedAt: input.workflowRun.finishedAt,
      auditEvents: input.bridged.auditEvents,
    },
    episodes: primaryEpisodes,
    resourceSnapshots: input.bridged.resourceSnapshots,
    decisions: input.bridged.decisions,
    transferAttempts: input.bridged.transferAttempts,
    notifications,
  });
}

export async function runType2InitializationV2AndPersist(
  input: TvV2Common & { season: TrackedSeason },
): Promise<BridgedV2Result> {
  const now = resolveNow(input);
  const bridged = await runTvAcquisitionV2({
    title: input.title,
    mode: "type2",
    seasons: [
      {
        seasonNumber: input.season.seasonNumber,
        totalEpisodes: input.season.totalEpisodes,
        latestAiredEpisode: input.season.latestAiredEpisode,
        qualityPreference: input.season.qualityPreference,
        status: input.season.status,
      },
    ],
    categoryParentId: input.categoryParentId,
    resourceProvider: input.resourceProvider,
    storage: input.storage,
    deadLinkStore: input.repository,
    model: input.model,
    workflowRunId: input.workflowRun.id,
    now,
    onProgress: progressAndTraceSink({
      repository: input.repository,
      workflowRunId: input.workflowRun.id,
      neededHint: Math.min(input.season.latestAiredEpisode, input.season.totalEpisodes),
      storage: input.storage,
    }),
    ...passthrough(input, [input.season.seasonNumber]),
    ...(await protectExistingOption(input)),
    ...rejectedLookupOption(input),
    ...linkHistoryOption({ ...input, workflowRunId: input.workflowRun.id, now }),
  });

  await persistSingleSeason({
    kind: "type2_init",
    title: input.title,
    bridged,
    // Stamp finishedAt AFTER the run — it (and the notification createdAt) must
    // be the real completion time, not the claim time.
    workflowRun: { ...input.workflowRun, finishedAt: now() },
    repository: input.repository,
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId != null ? { connectedStorageId: input.connectedStorageId } : {}),
  });
  return bridged;
}

export async function runType3MonitoringV2AndPersist(
  input: TvV2Common & {
    season: TrackedSeason;
    /** This drive's own episode records. */
    episodes: EpisodeState[];
    /** Episodes obtained on any of the account's drives. They count as had when the
     *  need is worked out, but are never written into this drive's records. */
    crossDriveObtained?: string[];
    /** This account already published tracking_completed for the season. */
    completionAlreadyNotified?: boolean;
  },
): Promise<BridgedV2Result> {
  const now = resolveNow(input);
  const localObtained = new Set(input.episodes.filter((episode) => episode.obtained).map((episode) => episode.episodeCode));
  const obtainedAnywhere = new Set([...localObtained, ...(input.crossDriveObtained ?? [])]);
  const bridged = await runTvAcquisitionV2({
    title: input.title,
    mode: "type3",
    seasons: [
      {
        seasonNumber: input.season.seasonNumber,
        totalEpisodes: input.season.totalEpisodes,
        latestAiredEpisode: input.season.latestAiredEpisode,
        qualityPreference: input.season.qualityPreference,
        status: input.season.status,
      },
    ],
    categoryParentId: input.categoryParentId,
    resourceProvider: input.resourceProvider,
    storage: input.storage,
    deadLinkStore: input.repository,
    model: input.model,
    workflowRunId: input.workflowRun.id,
    // 实有 = the DB obtained marks; the need is aired − these (NOT a 115 scan).
    priorObtained: [...obtainedAnywhere],
    ...(input.completionAlreadyNotified === undefined
      ? {}
      : { completionAlreadyNotified: input.completionAlreadyNotified }),
    now,
    onProgress: progressAndTraceSink({
      repository: input.repository,
      workflowRunId: input.workflowRun.id,
      neededHint: input.episodes.filter((episode) => episode.airStatus === "aired" && !obtainedAnywhere.has(episode.episodeCode)).length,
      storage: input.storage,
    }),
    ...passthrough(input, [input.season.seasonNumber]),
    ...(await protectExistingOption(input)),
    ...rejectedLookupOption(input),
    ...linkHistoryOption({ ...input, workflowRunId: input.workflowRun.id, now }),
  });

  const elsewhereOnly = new Set([...obtainedAnywhere].filter((code) => !localObtained.has(code)));
  await persistSingleSeason({
    kind: "type3_monitor",
    title: input.title,
    bridged: {
      ...bridged,
      seasons: bridged.seasons.map((seasonResult) => keepDriveLocalRecords(seasonResult, input.episodes, elsewhereOnly)),
    },
    workflowRun: { ...input.workflowRun, finishedAt: now() },
    repository: input.repository,
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId != null ? { connectedStorageId: input.connectedStorageId } : {}),
    priorObtained: localObtained,
  });
  return bridged;
}

/**
 * The engine's season result as THIS drive's records (issue #369). The engine sees
 * every episode obtained on any drive as had and returns them obtained with no file
 * ids. Written as-is, a patrol would mark another drive's episodes obtained on this
 * one and empty the file ids this drive recorded. So an episode only another drive
 * has stays as this drive had it, and one this drive had keeps its file ids.
 */
function keepDriveLocalRecords(
  seasonResult: BridgedV2Result["seasons"][number],
  localEpisodes: readonly EpisodeState[],
  elsewhereOnly: ReadonlySet<string>,
): BridgedV2Result["seasons"][number] {
  const local = new Map(localEpisodes.map((episode) => [episode.episodeCode, episode]));
  const episodes: EpisodeState[] = [];
  for (const episode of seasonResult.episodes) {
    const mine = local.get(episode.episodeCode);
    if (episode.obtained && elsewhereOnly.has(episode.episodeCode)) {
      // A provider-ahead row past the season's range exists only because it was had.
      if (!mine && episode.metadataStatus === "provider_ahead") continue;
      episodes.push({ ...episode, obtained: false, metadataStatus: mine?.metadataStatus ?? "confirmed", verifiedFileIds: [] });
    } else if (episode.obtained && mine?.obtained && episode.verifiedFileIds.length === 0) {
      episodes.push({ ...episode, verifiedFileIds: [...mine.verifiedFileIds] });
    } else {
      episodes.push(episode);
    }
  }
  return { ...seasonResult, episodes };
}

export async function runSeriesInitializationV2AndPersist(
  // `seasonQualityRecord` is the LEGACY per-season record string (e.g. "4K"),
  // distinct from TvV2Common.qualityPreference (the new high/medium agent
  // preference that drives qualityGuidance via passthrough). Renamed to avoid a
  // key collision on the intersection type.
  input: TvV2Common & { seasons: AcquisitionSeasonScope[]; seasonQualityRecord?: string },
): Promise<BridgedV2Result> {
  const quality = input.seasonQualityRecord ?? "4K";
  const now = resolveNow(input);
  const bridged = await runTvAcquisitionV2({
    title: input.title,
    mode: "series",
    seasons: input.seasons.map((season) => ({
      seasonNumber: season.seasonNumber,
      totalEpisodes: season.totalEpisodes,
      latestAiredEpisode: season.latestAiredEpisode,
      qualityPreference: quality,
    })),
    categoryParentId: input.categoryParentId,
    resourceProvider: input.resourceProvider,
    storage: input.storage,
    deadLinkStore: input.repository,
    model: input.model,
    workflowRunId: input.workflowRun.id,
    now,
    onProgress: progressAndTraceSink({
      repository: input.repository,
      workflowRunId: input.workflowRun.id,
      neededHint: input.seasons.reduce(
        (sum, season) => sum + Math.min(season.latestAiredEpisode, season.totalEpisodes),
        0,
      ),
      storage: input.storage,
    }),
    ...passthrough(input, input.seasons.map((season) => season.seasonNumber)),
    ...(await protectExistingOption(input)),
    ...rejectedLookupOption(input),
    ...linkHistoryOption({ ...input, workflowRunId: input.workflowRun.id, now }),
  });

  // Stamp completion AFTER the run; one finishedAt shared across all season
  // records (the title-level run finished once).
  const finishedAt = now();
  const accountId = input.accountId ?? DEFAULT_ACCOUNT_ID;
  const primaryStorageId =
    input.connectedStorageId ?? bridged.touchedTargetDrives?.[0]?.storageId ?? null;
  // One record per season under `${runId}_s${n}`, mirroring the old series
  // persistence: resource evidence + notifications ride on the first season
  // only (title-level), not duplicated across N season records.
  const allCopies: EpisodeCopy[] = [];
  const preparedSeasons: Array<{
    seasonResult: BridgedV2Result["seasons"][number];
    seasonRunId: string;
    primaryEpisodes: EpisodeState[];
  }> = [];
  for (const seasonResult of bridged.seasons) {
    const seasonRunId = `${input.workflowRun.id}_s${seasonResult.season.seasonNumber}`;
    const getScans = createLazySeasonScans(
      bridged.touchedTargetDrives,
      seasonResult.season.seasonNumber,
    );
    const primaryEpisodes = await resolvePrimaryDriveSeasonEpisodes({
      repository: input.repository,
      accountId,
      primaryStorageId,
      seasonResult,
      touchedTargetDrives: bridged.touchedTargetDrives,
      getScans,
    });
    const copies = await recordTouchedSeasonCopies({
      repository: input.repository,
      accountId,
      primaryStorageId,
      title: input.title,
      seasonResult,
      touchedTargetDrives: bridged.touchedTargetDrives,
      runId: seasonRunId,
      recordedAt: finishedAt,
      getScans,
    });
    allCopies.push(...copies);
    preparedSeasons.push({ seasonResult, seasonRunId, primaryEpisodes });
  }
  const enrichedNotifications = appendMultiDriveBreakdownToNotifications(
    bridged.notifications,
    bridged.touchedTargetDrives,
    allCopies,
  );
  for (const [index, { seasonResult, seasonRunId, primaryEpisodes }] of preparedSeasons.entries()) {
    await input.repository.saveWorkflowRunSnapshot({
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.connectedStorageId !== undefined ? { connectedStorageId: input.connectedStorageId } : {}),
      title: input.title,
      season: seasonResult.season,
      workflowRun: {
        id: seasonRunId,
        kind: "type1_package_init",
        status: bridged.status,
        trackedSeasonId: seasonResult.season.id,
        startedAt: input.workflowRun.startedAt,
        finishedAt,
        auditEvents: index === 0 ? bridged.auditEvents : [],
      },
      episodes: primaryEpisodes,
      resourceSnapshots: index === 0 ? bridged.resourceSnapshots : [],
      decisions: index === 0 ? bridged.decisions : [],
      transferAttempts:
        index === 0
          ? bridged.transferAttempts.map((attempt) => ({ ...attempt, workflowRunId: seasonRunId }))
          : [],
      notifications:
        index === 0
          ? enrichedNotifications.map((notification) => ({
              ...notification,
              id: notification.id.replace(input.workflowRun.id, seasonRunId),
              workflowRunId: seasonRunId,
            }))
          : [],
    });
  }
  return bridged;
}

/**
 * A replace_request run on a show (user message): the same resource-sync workflow
 * over EVERY tracked season of the work on this drive, with the user's request
 * threaded to the agent. The episodes to replace stay obtained (the old files are
 * still there), gaps found on the way are filled too.
 *
 * Persistence: every other season gets a bare `${runId}_s${n}` record with its episode
 * states only; then the claimed lock run itself becomes the lock season's record and
 * carries the run's evidence + the replacement notification (so the activity page,
 * which follows the lock run id, sees it finish). With holdLockOpen the lock record is
 * saved `running` and the caller writes the terminal one last (see HeldLockRun).
 */
export async function runReplaceRequestV2AndPersist(
  input: TvV2Common & {
    seasons: Array<{ season: TrackedSeason; episodes: EpisodeState[] }>;
    /** The claimed lock run's season and audit trail (queued/claimed events are kept). */
    lockSeasonNumber: number;
    lockAuditEvents: AuditEvent[];
    // Declared, not spread: see the ⚠ above passthrough.
    userRequest: NonNullable<RunTvAcquisitionV2Request["userRequest"]>;
    /** How the replacement notification is pushed (see stampReplaceNotification). */
    notice?: ReplaceNotice;
    /** See HeldLockRun. */
    holdLockOpen?: boolean;
  },
): Promise<BridgedV2Result & Partial<HeldLockRun>> {
  const now = resolveNow(input);
  const priorObtained = input.seasons.flatMap((entry) =>
    entry.episodes.filter((episode) => episode.obtained).map((episode) => episode.episodeCode),
  );
  const missing = input.seasons.reduce(
    (sum, entry) => sum + entry.episodes.filter((episode) => episode.airStatus === "aired" && !episode.obtained).length,
    0,
  );
  const bridged = await runTvAcquisitionV2({
    title: input.title,
    mode: "replace",
    seasons: input.seasons.map(({ season }) => ({
      seasonNumber: season.seasonNumber,
      totalEpisodes: season.totalEpisodes,
      latestAiredEpisode: season.latestAiredEpisode,
      qualityPreference: season.qualityPreference,
      status: season.status,
    })),
    categoryParentId: input.categoryParentId,
    resourceProvider: input.resourceProvider,
    storage: input.storage,
    deadLinkStore: input.repository,
    model: input.model,
    workflowRunId: input.workflowRun.id,
    priorObtained,
    userRequest: input.userRequest,
    now,
    onProgress: progressAndTraceSink({
      repository: input.repository,
      workflowRunId: input.workflowRun.id,
      neededHint: Math.max(1, missing + input.userRequest.requestedEpisodes.length),
      storage: input.storage,
    }),
    ...passthrough(input, input.seasons.map(({ season }) => season.seasonNumber)),
    ...(await protectExistingOption(input)),
    ...rejectedLookupOption(input),
    ...linkHistoryOption({ ...input, workflowRunId: input.workflowRun.id, now }),
  });

  const lock = bridged.seasons.find((entry) => entry.season.seasonNumber === input.lockSeasonNumber);
  if (!lock) {
    // Without it the claimed run would never get a record of its own and stay running.
    throw new Error(`REPLACE_LOCK_SEASON_MISSING: season ${input.lockSeasonNumber} is not among the run's seasons`);
  }
  const accountId = input.accountId ?? DEFAULT_ACCOUNT_ID;
  const primaryStorageId =
    input.connectedStorageId ?? bridged.touchedTargetDrives?.[0]?.storageId ?? null;
  const owner = {
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId !== undefined ? { connectedStorageId: input.connectedStorageId } : {}),
  };
  const finishedAt = now();
  // What each season held before the run: those episodes did not land now. One the
  // agent reported replaced did — its new file is attributed like any landing.
  const replaced = new Set(
    (bridged.replacement?.results ?? []).filter((r) => r.outcome === "replaced").map((r) => r.episode),
  );
  const heldBefore = (seasonNumber: number): ReadonlySet<string> =>
    new Set(
      (input.seasons.find((entry) => entry.season.seasonNumber === seasonNumber)?.episodes ?? [])
        .filter((episode) => episode.obtained && !replaced.has(episode.episodeCode))
        .map((episode) => episode.episodeCode),
    );
  const allReplaceCopies: EpisodeCopy[] = [];
  for (const seasonResult of bridged.seasons) {
    if (seasonResult === lock) continue;
    const runId = `${input.workflowRun.id}_s${seasonResult.season.seasonNumber}`;
    const getScans = createLazySeasonScans(
      bridged.touchedTargetDrives,
      seasonResult.season.seasonNumber,
    );
    const primaryEpisodes = await resolvePrimaryDriveSeasonEpisodes({
      repository: input.repository,
      accountId,
      primaryStorageId,
      seasonResult,
      touchedTargetDrives: bridged.touchedTargetDrives,
      getScans,
      priorObtained: heldBefore(seasonResult.season.seasonNumber),
    });
    await input.repository.saveWorkflowRunSnapshot({
      ...owner,
      title: input.title,
      season: seasonResult.season,
      workflowRun: {
        id: runId,
        kind: "replace_request",
        status: bridged.status,
        trackedSeasonId: seasonResult.season.id,
        startedAt: input.workflowRun.startedAt,
        finishedAt,
        auditEvents: [],
      },
      episodes: primaryEpisodes,
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    const copies = await recordTouchedSeasonCopies({
      repository: input.repository,
      accountId,
      primaryStorageId,
      title: input.title,
      seasonResult,
      touchedTargetDrives: bridged.touchedTargetDrives,
      runId,
      recordedAt: finishedAt,
      getScans,
      priorObtained: heldBefore(seasonResult.season.seasonNumber),
    });
    allReplaceCopies.push(...copies);
  }
  const getLockScans = createLazySeasonScans(
    bridged.touchedTargetDrives,
    lock.season.seasonNumber,
  );
  const lockPrimaryEpisodes = await resolvePrimaryDriveSeasonEpisodes({
    repository: input.repository,
    accountId,
    primaryStorageId,
    seasonResult: lock,
    touchedTargetDrives: bridged.touchedTargetDrives,
    getScans: getLockScans,
    priorObtained: heldBefore(lock.season.seasonNumber),
  });
  const lockCopies = await recordTouchedSeasonCopies({
    repository: input.repository,
    accountId,
    primaryStorageId,
    title: input.title,
    seasonResult: lock,
    touchedTargetDrives: bridged.touchedTargetDrives,
    runId: input.workflowRun.id,
    recordedAt: finishedAt,
    getScans: getLockScans,
    priorObtained: heldBefore(lock.season.seasonNumber),
  });
  allReplaceCopies.push(...lockCopies);
  const enrichedReplaceNotifications = appendMultiDriveBreakdownToNotifications(
    stampNotifications(bridged.notifications, input.notice),
    bridged.touchedTargetDrives,
    allReplaceCopies,
  );
  const held = await saveRunRecord(
    { ...input, now },
    bridged.status,
    enrichedReplaceNotifications,
    (run, notifications) => ({
      ...owner,
      title: input.title,
      season: lock.season,
      workflowRun: {
        ...run,
        id: input.workflowRun.id,
        kind: "replace_request",
        trackedSeasonId: lock.season.id,
        startedAt: input.workflowRun.startedAt,
        auditEvents: [...input.lockAuditEvents, ...bridged.auditEvents],
      },
      episodes: lockPrimaryEpisodes,
      resourceSnapshots: bridged.resourceSnapshots,
      decisions: bridged.decisions,
      transferAttempts: bridged.transferAttempts,
      notifications,
    }),
  );
  return { ...bridged, ...held };
}

/**
 * A leftover staging dir, judged by the agent and persisted like any other TV run.
 * No notification. The lock season keeps the claimed run id; other seasons get a
 * sibling record so their obtained marks land. Each of those writes is skipped
 * when the season was untracked while this hidden run was going — the untrack wins.
 * Memory reflection is skipped inside the engine (`stagingRecovery`).
 */
export async function runStagingRecoveryV2AndPersist(
  input: TvV2Common & {
    seasons: Array<{ season: TrackedSeason; episodes: EpisodeState[] }>;
    lockSeasonNumber: number;
    lockAuditEvents: AuditEvent[];
    stagingRecovery: NonNullable<RunTvAcquisitionV2Request["stagingRecovery"]>;
  },
): Promise<BridgedV2Result> {
  const now = resolveNow(input);
  const priorObtained = input.seasons.flatMap((entry) =>
    entry.episodes.filter((episode) => episode.obtained).map((episode) => episode.episodeCode),
  );
  const bridged = await runTvAcquisitionV2({
    title: input.title,
    mode: "type3",
    seasons: input.seasons.map(({ season }) => ({
      seasonNumber: season.seasonNumber,
      totalEpisodes: season.totalEpisodes,
      latestAiredEpisode: season.latestAiredEpisode,
      qualityPreference: season.qualityPreference,
      status: season.status,
    })),
    categoryParentId: input.categoryParentId,
    resourceProvider: input.resourceProvider,
    storage: input.storage,
    deadLinkStore: input.repository,
    model: input.model,
    workflowRunId: input.workflowRun.id,
    priorObtained,
    stagingRecovery: input.stagingRecovery,
    now,
    onProgress: progressAndTraceSink({
      repository: input.repository,
      workflowRunId: input.workflowRun.id,
      neededHint: Math.max(1, input.seasons.reduce((sum, entry) => sum + entry.season.totalEpisodes, 0)),
      storage: input.storage,
    }),
    ...passthrough(input),
  });

  const lock = bridged.seasons.find((entry) => entry.season.seasonNumber === input.lockSeasonNumber);
  if (!lock) {
    throw new Error(`STAGING_RECOVERY_LOCK_SEASON_MISSING: season ${input.lockSeasonNumber} is not among the run's seasons`);
  }
  const owner = {
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId !== undefined ? { connectedStorageId: input.connectedStorageId } : {}),
  };
  const finishedAt = now();
  const accountId = input.accountId ?? DEFAULT_ACCOUNT_ID;
  const primaryStorageId =
    input.connectedStorageId ?? bridged.touchedTargetDrives?.[0]?.storageId ?? null;
  // What each season held before the recovery: only what the leftover added landed now.
  const heldBefore = (seasonNumber: number): ReadonlySet<string> =>
    new Set(
      (input.seasons.find((entry) => entry.season.seasonNumber === seasonNumber)?.episodes ?? [])
        .filter((episode) => episode.obtained)
        .map((episode) => episode.episodeCode),
    );
  for (const seasonResult of bridged.seasons) {
    if (seasonResult === lock) continue;
    const runId = `${input.workflowRun.id}_s${seasonResult.season.seasonNumber}`;
    await input.repository.saveWorkflowRunSnapshot({
      ...owner,
      title: input.title,
      season: seasonResult.season,
      workflowRun: {
        id: runId,
        kind: "staging_recovery",
        status: bridged.status,
        trackedSeasonId: seasonResult.season.id,
        startedAt: input.workflowRun.startedAt,
        finishedAt,
        auditEvents: [],
      },
      episodes: seasonResult.episodes,
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
      requireTrackedSeason: true,
    });
    await recordTouchedSeasonCopies({
      repository: input.repository,
      accountId,
      primaryStorageId,
      title: input.title,
      seasonResult,
      touchedTargetDrives: bridged.touchedTargetDrives,
      runId,
      recordedAt: finishedAt,
      priorObtained: heldBefore(seasonResult.season.seasonNumber),
    });
  }
  await input.repository.saveWorkflowRunSnapshot({
    ...owner,
    title: input.title,
    season: lock.season,
    workflowRun: {
      id: input.workflowRun.id,
      kind: "staging_recovery",
      status: bridged.status,
      trackedSeasonId: lock.season.id,
      startedAt: input.workflowRun.startedAt,
      finishedAt,
      auditEvents: [...input.lockAuditEvents, ...bridged.auditEvents],
    },
    episodes: lock.episodes,
    resourceSnapshots: bridged.resourceSnapshots,
    decisions: bridged.decisions,
    transferAttempts: bridged.transferAttempts,
    notifications: [],
    requireTrackedSeason: true,
  });
  await recordTouchedSeasonCopies({
    repository: input.repository,
    accountId,
    primaryStorageId,
    title: input.title,
    seasonResult: lock,
    touchedTargetDrives: bridged.touchedTargetDrives,
    runId: input.workflowRun.id,
    recordedAt: finishedAt,
    priorObtained: heldBefore(lock.season.seasonNumber),
  });
  return { ...bridged, notifications: [] };
}

/**
 * holdLockOpen (replace runs): the run's own record is saved with status `running` —
 * episodes and evidence written, no notification — and finishLockRun writes the
 * terminal record (status, finishedAt, notification). The caller makes that its very
 * last write, after the request bookkeeping: while a replace run is active, untracking
 * its work is refused (in_flight), so nothing the run still has to write can land on a
 * work the user has just untracked.
 */
export interface HeldLockRun {
  finishLockRun: () => Promise<void>;
}

/** The run fields a record builder fills in; the builder adds the run's identity. */
type RunRecordFields = Partial<WorkflowRun> & Pick<WorkflowRun, "status" | "finishedAt">;

/** Saves a run's own record: terminal now, or — holdLockOpen — `running`, with a
 *  finishLockRun for the terminal one (see HeldLockRun). */
async function saveRunRecord(
  input: {
    repository: WorkflowRepository;
    accountId?: string;
    connectedStorageId?: string | null;
    workflowRun: WorkflowRunMetadata;
    holdLockOpen?: boolean;
    now: () => string;
  },
  status: WorkflowStatus,
  notifications: NotificationEvent[],
  record: (run: RunRecordFields, notifications: NotificationEvent[]) => PersistWorkflowRunSnapshotInput,
): Promise<Partial<HeldLockRun>> {
  const terminal = () => input.repository.saveWorkflowRunSnapshot(record({ status, finishedAt: input.now() }, notifications));
  if (!input.holdLockOpen) {
    await terminal();
    return {};
  }
  // Saved over the live run: what the claim and the run left on it stay — the
  // crash-recovery count (the poison-run cap) and the progress the activity page shows.
  await input.repository.saveWorkflowRunSnapshot(record({ ...(await liveRun(input)), status: "running", finishedAt: null }, []));
  return { finishLockRun: terminal };
}

/** The run as stored now. Best-effort: a failed read only loses the fields it would keep. */
async function liveRun(input: {
  repository: WorkflowRepository;
  accountId?: string;
  connectedStorageId?: string | null;
  workflowRun: WorkflowRunMetadata;
}): Promise<Partial<WorkflowRun>> {
  try {
    const stored = await input.repository.getWorkflowRunSnapshot(input.workflowRun.id, {
      accountId: input.accountId ?? DEFAULT_ACCOUNT_ID,
      connectedStorageId: input.connectedStorageId ?? null,
    });
    return stored?.workflowRun ?? {};
  } catch (error) {
    console.error(`[user-message] run ${input.workflowRun.id} could not read its live record: ${String(error).slice(0, 300)}`);
    return {};
  }
}

/** See stampReplaceNotification. */
export type ReplaceNotice = Parameters<typeof stampReplaceNotification>[1];

function stampNotifications<T extends NotificationEvent>(notifications: T[], notice: ReplaceNotice | undefined): NotificationEvent[] {
  return notice ? notifications.map((n) => stampReplaceNotification(n, notice)) : notifications;
}

export async function runMovieAcquisitionV2AndPersist(input: {
  title: MediaTitle;
  categoryParentId: string;
  resourceProvider: ResourceProvider;
  storage: StorageExecutor;
  model: LanguageModel;
  repository: WorkflowRepository;
  /** §7: owning account for the persisted record (see TvV2Common.accountId). */
  accountId?: string;
  /** Tree model: owning connected storage (see TvV2Common.connectedStorageId). */
  connectedStorageId?: string | null;
  workflowRun: WorkflowRunMetadata;
  searchBudget?: number;
  maxSteps?: number;
  preferredLanguage?: string;
  /** Global quality preference ("high"/"medium"); undefined = 不限 (no guidance). */
  qualityPreference?: "high" | "medium";
  /** User-authored standing selection preference (supersedes qualityPreference when non-empty). */
  selectionPreference?: string;
  /** The run's drive brand ("pan115" | "quark") — selects brand-specific skill. */
  storageProvider?: string;
  /** assrt token (Settings → 字幕来源). Undefined = 字幕流程不触发。 */
  assrtToken?: string;
  /** Optional Jev candidate prefilter (Settings); resolved per account by the worker. */
  jevJudge?: JevJudge;
  /** See TvV2Common.agentMemory. */
  agentMemory?: boolean;
  /** Web-reference tools (alternate titles). */
  titleResearch?: TitleResearchOptions;
  /** Ordered active drives for this account in unified multi-drive mode. */
  drives?: AcquisitionDriveContext[];
  /** A replace_request run (user message): persisted under kind replace_request. */
  userRequest?: RunMovieAcquisitionV2Request["userRequest"];
  /** Replace runs: whether the film was obtained before (see RunMovieAcquisitionV2Request). */
  priorObtained?: boolean;
  /** How the notification is pushed (see stampReplaceNotification): replace runs, and
   *  the patrol's film runs (scheduled, into the daily digest). */
  notice?: ReplaceNotice;
  /** Replace runs: see HeldLockRun. */
  holdLockOpen?: boolean;
  /** See TvV2Common.now — finishedAt is stamped post-run from this clock. */
  now?: () => string;
}): Promise<MovieAcquisitionV2Result & Partial<HeldLockRun>> {
  const now = resolveNow(input);
  const result = await runMovieAcquisitionV2({
    title: input.title,
    resourceProvider: input.resourceProvider,
    storage: input.storage,
    model: input.model,
    workflowRunId: input.workflowRun.id,
    moviesParentDirectoryId: input.categoryParentId,
    now,
    deadLinkStore: input.repository,
    onProgress: progressAndTraceSink({
      repository: input.repository,
      workflowRunId: input.workflowRun.id,
      neededHint: 1,
      storage: input.storage,
    }),
    ...(input.searchBudget === undefined ? {} : { searchBudget: input.searchBudget }),
    ...(input.maxSteps === undefined ? {} : { maxSteps: input.maxSteps }),
    ...(input.preferredLanguage === undefined ? {} : { preferredLanguage: input.preferredLanguage }),
    ...(input.qualityPreference === undefined ? {} : { qualityPreference: input.qualityPreference }),
    ...(input.selectionPreference === undefined ? {} : { selectionPreference: input.selectionPreference }),
    ...(input.storageProvider === undefined ? {} : { storageProvider: input.storageProvider }),
    ...(input.assrtToken === undefined ? {} : { assrtToken: input.assrtToken }),
    ...(input.jevJudge === undefined ? {} : { jevJudge: input.jevJudge }),
    ...(input.userRequest === undefined ? {} : { userRequest: input.userRequest }),
    ...(input.priorObtained === undefined ? {} : { priorObtained: input.priorObtained }),
    ...(await protectExistingOption(input)),
    ...rejectedLookupOption(input),
    ...linkHistoryOption({ ...input, workflowRunId: input.workflowRun.id, now }),
    ...memoryOption(input),
    ...localSubtitlePortOption(input),
    ...(input.titleResearch === undefined ? {} : { titleResearch: input.titleResearch }),
    ...(input.drives === undefined ? {} : { drives: input.drives }),
  });

  const accountId = input.accountId ?? DEFAULT_ACCOUNT_ID;
  const effectiveStorageId =
    input.connectedStorageId ?? result.touchedTargetDrives?.[0]?.storageId ?? null;
  const touchedMovieDrives = result.touchedTargetDrives ?? [];
  const movieDriveScans = await Promise.all(
    touchedMovieDrives.map(async (drive) => {
      const movieDirId = drive.directoryIds[0];
      if (!movieDirId) {
        return { drive, movieDirId: undefined, scanOk: false, videoFiles: [] as Array<{ id: string; sizeBytes: number }> };
      }
      try {
        const videoFiles = await drive.executor.listVideoFiles(movieDirId);
        return { drive, movieDirId, scanOk: true, videoFiles };
      } catch {
        return { drive, movieDirId, scanOk: false, videoFiles: [] as Array<{ id: string; sizeBytes: number }> };
      }
    }),
  );
  const isReplaceRun = Boolean(input.userRequest || result.replacement);
  const replacedMovieResult = (result.replacement?.results ?? []).find(
    (r) => r.outcome === "replaced" && r.episode === "MOVIE",
  );
  const replacedMovieDriveIds = new Set(
    (result.replacement?.results ?? [])
      .filter((r) => r.outcome === "replaced" && r.driveId)
      .map((r) => r.driveId!),
  );
  let activeMovieScans = movieDriveScans;
  if (replacedMovieDriveIds.size > 0) {
    activeMovieScans = movieDriveScans.filter((s) => replacedMovieDriveIds.has(s.drive.storageId));
  } else if (isReplaceRun && !replacedMovieResult) {
    activeMovieScans = [];
  } else {
    const nonEmpty = movieDriveScans.filter((s) => s.videoFiles.length > 0);
    activeMovieScans = nonEmpty.length > 0 ? nonEmpty : movieDriveScans.slice(0, 1);
  }
  let movieDrive = activeMovieScans[0]?.drive;
  if (!movieDrive && replacedMovieDriveIds.size === 0 && !(isReplaceRun && !replacedMovieResult)) {
    movieDrive = touchedMovieDrives[0];
  }
  const primaryScan = input.connectedStorageId
    ? movieDriveScans.find((s) => s.drive.storageId === input.connectedStorageId)
    : undefined;
  const primaryGotNewMovie =
    input.connectedStorageId !== null &&
    input.connectedStorageId !== undefined &&
    (activeMovieScans.some((s) => s.drive.storageId === input.connectedStorageId && s.videoFiles.length > 0) ||
      (touchedMovieDrives.length === 1 && movieDrive?.storageId === input.connectedStorageId));
  let primaryMovieEpisodes = result.episodes;
  if (
    input.connectedStorageId &&
    !primaryGotNewMovie &&
    (movieDrive || replacedMovieDriveIds.size > 0 || isReplaceRun)
  ) {
    const existingPrimary = await input.repository.getTrackedSeasonState(result.season.id, {
      accountId,
      connectedStorageId: input.connectedStorageId,
    });
    const priorByCode = new Map(
      (existingPrimary?.episodes ?? []).filter((e) => e.obtained).map((e) => [e.episodeCode, e.verifiedFileIds]),
    );
    const primaryDiskFiles = primaryScan && primaryScan.scanOk ? primaryScan.videoFiles.map((f) => f.id) : undefined;
    primaryMovieEpisodes = result.episodes.map((ep) => {
      const priorFiles = priorByCode.get(ep.episodeCode);
      const effectiveFiles = primaryDiskFiles !== undefined && primaryDiskFiles.length > 0 ? primaryDiskFiles : priorFiles;
      const hadPriorOnPrimary = (primaryDiskFiles !== undefined && primaryDiskFiles.length > 0) || priorFiles !== undefined;
      return {
        ...ep,
        obtained: hadPriorOnPrimary,
        verifiedFileIds: effectiveFiles ?? [],
      };
    });
  }
  const obtainedMovie = result.episodes.filter((ep) => ep.obtained);
  let movieDriveLabels: string[] = [];
  if (obtainedMovie.length > 0) {
    if (activeMovieScans.length > 0) {
      movieDriveLabels = activeMovieScans.map((s) => shortDriveLabel(s.drive.label));
    } else if (replacedMovieResult?.driveLabel) {
      movieDriveLabels = [replacedMovieResult.driveLabel];
    }
  }
  const movieNotifications = stampNotifications(result.notifications, input.notice).map((n) => {
    if (!n.report) return n;
    const nextLines =
      n.report.status === "replaced" && replacedMovieResult?.label
        ? ["已换成新版本", replacedMovieResult.label]
        : n.report.lines;
    const nextSize =
      n.report.status === "replaced" &&
      typeof replacedMovieResult?.sizeBytes === "number" &&
      replacedMovieResult.sizeBytes > 0
        ? { fileCount: 1, totalBytes: replacedMovieResult.sizeBytes }
        : {};
    const nextReport = {
      ...n.report,
      lines: nextLines,
      ...nextSize,
      ...(movieDriveLabels.length > 0 ? { driveLabels: [...new Set(movieDriveLabels)] } : {}),
    };
    return {
      ...n,
      report: nextReport,
      body: n.report.status === "replaced" ? formatReportPushText(nextReport) : n.body,
    };
  });
  const persistSecondaryMovieAndCopies = async () => {
    if (!input.repository.upsertEpisodeCopies || !effectiveStorageId) return;
    if (obtainedMovie.length === 0) return;
    if (isReplaceRun && replacedMovieDriveIds.size === 0 && !replacedMovieResult) return;
    const finishedAt = now();
    let targetScans = activeMovieScans;
    if (targetScans.length === 0 && movieDrive) {
      targetScans = [{ drive: movieDrive, movieDirId: movieDrive.directoryIds[0], scanOk: false, videoFiles: [] as Array<{ id: string; sizeBytes: number }> }];
    }
    if (targetScans.length === 0) {
      const fallbackStorageId = replacedMovieResult?.driveId ?? effectiveStorageId;
      if (input.connectedStorageId && fallbackStorageId !== input.connectedStorageId) {
        const sideRunId = `${input.workflowRun.id}_drv_${fallbackStorageId.slice(-8)}`;
        await input.repository.saveWorkflowRunSnapshot({
          accountId,
          connectedStorageId: fallbackStorageId,
          title: input.title,
          season: result.season,
          workflowRun: {
            id: sideRunId,
            kind: input.userRequest ? "replace_request" : "movie_init",
            status: "succeeded",
            trackedSeasonId: result.season.id,
            startedAt: finishedAt,
            finishedAt,
            auditEvents: [],
          },
          episodes: result.episodes,
          resourceSnapshots: [],
          decisions: [],
          transferAttempts: [],
          notifications: [],
        });
      }
      await input.repository.upsertEpisodeCopies(
        obtainedMovie.map((ep) => ({
          trackedSeasonId: result.season.id,
          episodeCode: ep.episodeCode,
          storageId: fallbackStorageId,
          fileIds: [...ep.verifiedFileIds],
          sizeBytes: replacedMovieResult?.sizeBytes ?? null,
          quality: null,
          runId: input.workflowRun.id,
          recordedAt: finishedAt,
        })),
      );
      return;
    }
    const copiesToUpsert: EpisodeCopy[] = [];
    const secondaryWrites: Array<Promise<void>> = [];
    for (const scan of targetScans) {
      const { drive, movieDirId, videoFiles } = scan;
      const fileIds = videoFiles.map((f) => f.id);
      const sizeBytes =
        videoFiles.reduce((sum, f) => sum + f.sizeBytes, 0) ||
        (replacedMovieDriveIds.has(drive.storageId) && typeof replacedMovieResult?.sizeBytes === "number"
          ? replacedMovieResult.sizeBytes
          : null);
      if (input.connectedStorageId && drive.storageId !== input.connectedStorageId) {
        const sideRunId = `${input.workflowRun.id}_drv_${drive.storageId.slice(-8)}`;
        secondaryWrites.push(
          input.repository.saveWorkflowRunSnapshot({
            accountId,
            connectedStorageId: drive.storageId,
            title: input.title,
            season: {
              ...result.season,
              ...(movieDirId ? { storageDirectoryId: movieDirId } : {}),
            },
            workflowRun: {
              id: sideRunId,
              kind: input.userRequest ? "replace_request" : "movie_init",
              status: "succeeded",
              trackedSeasonId: result.season.id,
              startedAt: finishedAt,
              finishedAt,
              auditEvents: [],
            },
            episodes: result.episodes,
            resourceSnapshots: [],
            decisions: [],
            transferAttempts: [],
            notifications: [],
          }),
        );
      }
      for (const ep of obtainedMovie) {
        copiesToUpsert.push({
          trackedSeasonId: result.season.id,
          episodeCode: ep.episodeCode,
          storageId: drive.storageId,
          fileIds: fileIds.length > 0 ? fileIds : [...ep.verifiedFileIds],
          sizeBytes,
          quality: null,
          runId: input.workflowRun.id,
          recordedAt: finishedAt,
        });
      }
    }
    await Promise.all(secondaryWrites);
    if (copiesToUpsert.length > 0) {
      await input.repository.upsertEpisodeCopies(copiesToUpsert);
    }
  };
  await persistSecondaryMovieAndCopies();
  const held = await saveRunRecord({ ...input, now }, result.status, movieNotifications, (run, notifications) => ({
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId !== undefined ? { connectedStorageId: input.connectedStorageId } : {}),
    title: input.title,
    season: result.season,
    workflowRun: {
      ...run,
      id: input.workflowRun.id,
      kind: input.userRequest ? "replace_request" : "movie_init",
      trackedSeasonId: result.season.id,
      startedAt: input.workflowRun.startedAt,
      auditEvents: result.auditEvents,
    },
    episodes: primaryMovieEpisodes,
    resourceSnapshots: result.resourceSnapshots,
    decisions: result.decisions,
    transferAttempts: result.transferAttempts,
    notifications,
  }));
  return { ...result, ...held };
}
