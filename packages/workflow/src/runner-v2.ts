import { todayInShanghai } from "./episode-airing.js";
import { copyRepairPlan } from "./copy-repair.js";
import type { PersistedWorkflowRunSnapshot } from "./repository.js";
import {
  DEFAULT_ACCOUNT_ID,
  episodePartsFromCode,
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
import { splitSandboxFileId, type VerifiedEpisodeBinding } from "./episode-binding.js";
import { knownCopyQuality, resolveCopyQualityFromVideos, sameFileIdSet } from "./copy-resolution.js";
import { explicitSeasonEpisodeCode } from "./virtual-emby-subtitles.js";

export { explicitSeasonEpisodeCode };
import { getCachedLandedVideos, readLandedVideos } from "./acquisition-v2/landed-size.js";
import { makeProgressSink } from "./acquisition-v2/progress-sink.js";
import { makeAgentTraceSink, combineToolEventSinks } from "./acquisition-v2/agent-trace-sink.js";
import { runMovieAcquisitionV2, type MovieAcquisitionV2Result, type RunMovieAcquisitionV2Request } from "./movie-workflow-v2.js";
import type { JevJudge } from "./jev-judge.js";
import type { AcquisitionDriveContext, MetadataProvider, ResourceProvider, StorageExecutor } from "./ports.js";
import type { VerifiedMediaContext } from "./connector-protocol.js";
import type { PersistWorkflowRunSnapshotInput, WorkflowRepository } from "./repository.js";
import { userMessageDrive } from "./user-requests.js";
import { formatReportPushText, stampReplaceNotification } from "./notification-report.js";
import { shortDriveLabel } from "./storage-brands.js";
import { episodeCodeFromFileName } from "./episode-code.js";
import {
  createLocalSubtitleLandingPort,
  type LocalSubtitleLandingPort,
} from "./local-subtitles.js";
import { hasAnySubtitleSource, type SubtitleProviderConfig } from "./multi-subtitle-provider.js";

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
  mediaContext?: VerifiedMediaContext;
  metadataProvider?: MetadataProvider;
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
  /** Multi-source subtitle config (assrt.net + SubDL). */
  subtitleConfig?: SubtitleProviderConfig;
  /** Optional local subtitle storage directory override (defaults to MEDIA_TRACK_DATA_DIR/subtitles). */
  subtitlesRootDir?: string;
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
  mediaContext?: VerifiedMediaContext;
  metadataProvider?: MetadataProvider;
  searchBudget?: number;
  maxSteps?: number;
  preferredLanguage?: string;
  qualityPreference?: "high" | "medium";
  selectionPreference?: string;
  storageProvider?: string;
  assrtToken?: string;
  subtitleConfig?: SubtitleProviderConfig;
  localSubtitlePort?: LocalSubtitleLandingPort;
  jevJudge?: JevJudge;
  memory?: { store: AgentMemoryStore; accountId: string; drive?: string };
  titleResearch?: TitleResearchOptions;
  drives?: AcquisitionDriveContext[];
} {
  return {
    ...memoryOption(input),
    ...localSubtitlePortOption({ ...input, ...(seasons ? { seasons } : {}) }),
    ...(input.mediaContext ? { mediaContext: input.mediaContext } : {}),
    ...(input.metadataProvider ? { metadataProvider: input.metadataProvider } : {}),
    ...(input.searchBudget === undefined ? {} : { searchBudget: input.searchBudget }),
    ...(input.maxSteps === undefined ? {} : { maxSteps: input.maxSteps }),
    ...(input.preferredLanguage === undefined ? {} : { preferredLanguage: input.preferredLanguage }),
    ...(input.qualityPreference === undefined ? {} : { qualityPreference: input.qualityPreference }),
    ...(input.selectionPreference === undefined ? {} : { selectionPreference: input.selectionPreference }),
    ...(input.storageProvider === undefined ? {} : { storageProvider: input.storageProvider }),
    ...(input.assrtToken === undefined ? {} : { assrtToken: input.assrtToken }),
    ...(input.subtitleConfig === undefined ? {} : { subtitleConfig: input.subtitleConfig }),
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
  subtitleConfig?: SubtitleProviderConfig;
  subtitlesRootDir?: string;
}): { localSubtitlePort?: LocalSubtitleLandingPort } {
  const effectiveCfg: SubtitleProviderConfig = {
    ...(input.subtitleConfig ?? {}),
    ...(input.assrtToken ? { assrtToken: input.assrtToken } : {}),
  };
  if (!hasAnySubtitleSource(effectiveCfg)) return {};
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
      ...(input.subtitlesRootDir !== undefined ? { rootDir: input.subtitlesRootDir } : {}),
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
  accountId?: string | undefined;
  neededHint: number;
  storage: StorageExecutor;
}): ReturnType<typeof combineToolEventSinks> {
  return combineToolEventSinks(
    makeProgressSink(input),
    makeAgentTraceSink({
      repository: input.repository,
      workflowRunId: input.workflowRunId,
      apiCallCount: () => input.storage.apiCallCount?.(),
    }),
  );
}

const VARIETY_NON_MAIN_RE =
  /(?:加更|纯享|花絮|先导|特辑|番外|未播|预告|彩蛋|幕后|会员版|超前营业|衍生|看点)/;
const VARIETY_SPLIT_PART_RE = /第\s*0*(\d{1,3})\s*期[\s._\-—()（）【】\[\]]*(上|下)/;
const VARIETY_SINGLE_PART_RE = /第\s*0*(\d{1,3})\s*期(?![\s._\-—()（）【】\[\]]*[上中下])/;

/** Infer an episode code for a file already placed inside a known `Season NN`
 *  directory when `episodeCodeFromFileName` returned null (e.g. `1.mp4`..`8.mp4`,
 *  `EP03.mkv`, or Chinese variety `2026.04.04-第1期上.mkv`). Used ONLY for
 *  attributing already-marked `obtainedEpisodes` to their storage drive and file
 *  IDs on the legacy unbound fallback path — never to decide whether an episode
 *  is obtained (that stays 100% the agent's `markObtained`).
 *  @deprecated Use agent-submitted `VerifiedEpisodeBinding` or `explicitSeasonEpisodeCode`. */
export function legacyInferSeasonFileEpisodeCode(
  fileName: string | undefined,
  seasonNumber: number,
  explicitCode: string | null,
  opts?: { hasSplitVarietyParts?: boolean },
): string | null {
  const seasonPrefix = `S${String(seasonNumber).padStart(2, "0")}`;
  // The file sits in this season's directory. The parser reports a season-less name
  // (`第3集`) as S01; it is this season's episode. A code naming another season — or
  // one with no file name to show it was season-less — is misfiled: nothing.
  const inThisSeason = (code: string): string | null => {
    const parts = /^S(\d+)E(\d+)$/.exec(code);
    if (!parts || Number(parts[1]) === seasonNumber) return code;
    return fileName === undefined || /[Ss]\d{1,2}[Ee]\d/.test(fileName) ? null : `${seasonPrefix}E${parts[2]}`;
  };
  if (explicitCode) return inThisSeason(explicitCode);
  if (!fileName) return null;
  const named = episodeCodeFromFileName(fileName);
  if (named) return inThisSeason(named);
  const stem = fileName.replace(/\.[A-Za-z0-9]+$/, "").trim();
  if (VARIETY_NON_MAIN_RE.test(stem)) {
    return null;
  }
  if (/第\s*0*\d{1,3}\s*期/.test(stem)) {
    const splitVariety = VARIETY_SPLIT_PART_RE.exec(stem);
    if (splitVariety?.[1] && splitVariety[2]) {
      const issueNum = Number(splitVariety[1]);
      if (issueNum > 0) {
        const epNum = splitVariety[2] === "上" ? (issueNum - 1) * 2 + 1 : issueNum * 2;
        return `${seasonPrefix}E${String(epNum).padStart(2, "0")}`;
      }
    }
    if (!opts?.hasSplitVarietyParts) {
      const singleVariety = VARIETY_SINGLE_PART_RE.exec(stem);
      if (singleVariety?.[1]) {
        const issueNum = Number(singleVariety[1]);
        if (issueNum > 0) {
          return `${seasonPrefix}E${String(issueNum).padStart(2, "0")}`;
        }
      }
    }
    return null;
  }
  const bareDigits = /^0*(\d{1,4})$/.exec(stem);
  if (bareDigits?.[1]) {
    const epNum = Number(bareDigits[1]);
    if (epNum > 0) {
      return `${seasonPrefix}E${String(epNum).padStart(2, "0")}`;
    }
  }
  const epTag = /(?:^|[^A-Za-z0-9])(?:EP?|E)\s*0*(\d{1,4})(?:$|[^A-Za-z0-9])/i.exec(stem);
  if (epTag?.[1]) {
    const epNum = Number(epTag[1]);
    if (epNum > 0) {
      return `${seasonPrefix}E${String(epNum).padStart(2, "0")}`;
    }
  }
  // `38~4K`, `52 4K`, `CZZLZDWS-45`: once the technical tokens are gone, a name
  // left with exactly one number names the episode. Two numbers is a guess — none.
  const numbers = stem
    .replace(/\d{3,4}[pi]\b/gi, " ")
    .replace(/\b\d{1,2}k\b/gi, " ")
    .replace(/[hx]\.?26[45]/gi, " ")
    .replace(/\d+(?:\.\d+)?\s*(?:fps|帧|bit)/gi, " ")
    .replace(/\d+\s*audios?/gi, " ")
    .replace(/(?:ddp?|e?ac3|aac|dts(?:-?hd)?(?:\s*ma)?|truehd|atmos|flac|opus)[\s.]*\d\.\d/gi, " ")
    .replace(/(?:19|20)\d{2}/g, " ")
    .replace(/s\d{1,2}(?!\d)/gi, " ")
    .match(/\d+/g);
  if (numbers?.length === 1 && numbers[0]!.length <= 4) {
    const epNum = Number(numbers[0]);
    if (epNum > 0) {
      return `${seasonPrefix}E${String(epNum).padStart(2, "0")}`;
    }
  }
  return null;
}

interface TouchedSeasonDriveScan {
  drive: NonNullable<BridgedV2Result["touchedTargetDrives"]>[number];
  seasonDirId: string;
  videoFiles: Array<{ id: string; name?: string; sizeBytes: number; episodeCode: string | null }>;
  byEp: Map<string, { fileIds: string[]; videoNames: Array<string | undefined>; sizeBytes: number }>;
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
        const cached = getCachedLandedVideos(drive.executor, seasonDirId);
        const raw = cached !== undefined ? (cached ?? []) : await drive.executor.listVideoFiles(seasonDirId);
        videoFiles = raw.filter((f) => f.sizeBytes > 0);
      } catch {
        videoFiles = [];
      }
      const byEp = new Map<string, { fileIds: string[]; videoNames: Array<string | undefined>; sizeBytes: number }>();
      let unmappedFileCount = 0;
      const hasSplitVarietyParts = videoFiles.some((vf) =>
        Boolean(vf.name && !VARIETY_NON_MAIN_RE.test(vf.name) && VARIETY_SPLIT_PART_RE.test(vf.name)),
      );
      for (const vf of videoFiles) {
        const code = legacyInferSeasonFileEpisodeCode(vf.name, seasonNumber, vf.episodeCode, { hasSplitVarietyParts });
        if (!code) {
          // Only a name that says nothing counts; a misfiled episode of another season
          // says plenty and must not draw the fallback to its drive.
          if (!vf.episodeCode && !episodeCodeFromFileName(vf.name ?? "")) unmappedFileCount += 1;
          continue;
        }
        const cur = byEp.get(code) ?? { fileIds: [], videoNames: [], sizeBytes: 0 };
        cur.fileIds.push(vf.id);
        cur.videoNames.push(vf.name);
        cur.sizeBytes += vf.sizeBytes;
        byEp.set(code, cur);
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
function attributeLandedEpisodes(
  scans: readonly TouchedSeasonDriveScan[],
  landed: readonly string[],
  primaryStorageId: string | null,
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
      if (scan.unmappedFileCount > most || (scan.unmappedFileCount === most && most > 0 && isPrimary)) {
        target = scan.drive.storageId;
        most = scan.unmappedFileCount;
      }
    }
    target ??= primaryStorageId;
    if (target) for (const code of unplaced) place(target, code);
  }
  return byDrive;
}

interface DriveBoundGroup {
  videoIds: string[];
  videoPaths: string[];
  sizeBytes: number;
  subtitles: Array<{ fileId: string; name: string; sizeBytes: number }>;
}

function groupBindingFilesByDrive(
  binding: VerifiedEpisodeBinding,
  knownStorageIds: ReadonlySet<string>,
  fallbackStorageId: string | null,
): { byDrive: Map<string, DriveBoundGroup>; unscopedVideoIds: string[] } {
  const byDrive = new Map<string, DriveBoundGroup>();
  const unscopedVideoIds: string[] = [];
  for (const file of binding.files) {
    const split = splitSandboxFileId(file.fileId, knownStorageIds, fallbackStorageId);
    if (!split.storageId) {
      if (file.role === "video") unscopedVideoIds.push(split.rawId);
      continue;
    }
    const group = byDrive.get(split.storageId) ?? { videoIds: [], videoPaths: [], sizeBytes: 0, subtitles: [] };
    if (file.role === "video") {
      group.videoIds.push(split.rawId);
      group.videoPaths.push(file.path);
      group.sizeBytes += file.sizeBytes;
    } else {
      const name = file.path.replace(/\\/g, "/").split("/").pop() ?? file.path;
      group.subtitles.push({ fileId: split.rawId, name, sizeBytes: file.sizeBytes });
    }
    byDrive.set(split.storageId, group);
  }
  return { byDrive, unscopedVideoIds };
}

function episodeCopyLookupKey(storageId: string, episodeCode: string): string {
  return JSON.stringify([storageId, episodeCode]);
}

async function loadExistingCopiesMap(
  repository: WorkflowRepository,
  trackedSeasonId: string,
): Promise<Map<string, EpisodeCopy>> {
  if (!repository.listEpisodeCopies) return new Map();
  try {
    const rows = await repository.listEpisodeCopies(trackedSeasonId);
    return new Map(rows.map((copy) => [episodeCopyLookupKey(copy.storageId, copy.episodeCode), copy]));
  } catch {
    return new Map();
  }
}

function resolveUpsertQuality(
  existing: EpisodeCopy | undefined,
  nextFileIds: readonly string[],
  inferred: string | null,
): string | null {
  // Never overwrite existing quality on an unchanged physical file set.
  if (existing && nextFileIds.length > 0 && sameFileIdSet(existing.fileIds, nextFileIds)) {
    return knownCopyQuality(existing) ?? inferred;
  }
  return inferred;
}

function addClaimedFileOwner(
  ownersByFileId: Map<string, Set<string>>,
  fileId: string,
  episodeCode: string,
): void {
  if (!fileId) return;
  let owners = ownersByFileId.get(fileId);
  if (!owners) {
    owners = new Set<string>();
    ownersByFileId.set(fileId, owners);
  }
  owners.add(episodeCode);
}

function isFileClaimedByOtherEpisode(
  ownersByFileId: ReadonlyMap<string, ReadonlySet<string>>,
  fileId: string,
  candidateCode: string,
): boolean {
  const owners = ownersByFileId.get(fileId);
  return Boolean(owners && owners.size > 0 && !owners.has(candidateCode));
}

interface VerifiedSeasonReplacement {
  episode: string;
  fileIds: string[];
  sizeBytes?: number;
  storageId: string | null;
}

function buildDriveFileOwnershipMap(input: {
  persistedPairs: Iterable<readonly [episodeCode: string, fileIds: readonly string[]]>;
  explicitPairs: Iterable<readonly [episodeCode: string, fileIds: readonly string[]]>;
}): {
  ownersByFileId: Map<string, Set<string>>;
  explicitOwnersByFileId: Map<string, Set<string>>;
} {
  const explicitOwnersByFileId = new Map<string, Set<string>>();
  for (const [code, fileIds] of input.explicitPairs) {
    for (const fid of fileIds) {
      addClaimedFileOwner(explicitOwnersByFileId, fid, code);
    }
  }
  const ownersByFileId = new Map<string, Set<string>>();
  for (const [fid, owners] of explicitOwnersByFileId) {
    ownersByFileId.set(fid, new Set(owners));
  }
  for (const [code, fileIds] of input.persistedPairs) {
    for (const fid of fileIds) {
      // Current explicit bindings and verified replacements supersede prior persisted ownership.
      if (explicitOwnersByFileId.has(fid)) continue;
      addClaimedFileOwner(ownersByFileId, fid, code);
    }
  }
  return { ownersByFileId, explicitOwnersByFileId };
}

async function safeGetTrackedSeasonState(
  repository: WorkflowRepository,
  trackedSeasonId: string,
  accountId: string,
  connectedStorageId: string | null,
): Promise<Awaited<ReturnType<WorkflowRepository["getTrackedSeasonState"]>>> {
  try {
    return await repository.getTrackedSeasonState(
      trackedSeasonId,
      connectedStorageId !== null ? { accountId, connectedStorageId } : accountId,
    );
  } catch {
    return null;
  }
}

async function inferSingleDriveLegacySeasonFiles(input: {
  storage?: StorageExecutor | undefined;
  seasonDirId: string | undefined;
  seasonNumber: number;
  targetCodes: readonly string[];
  claimedOwnersByFileId?: ReadonlyMap<string, ReadonlySet<string>>;
  persistedFilesByCode?: ReadonlyMap<string, readonly string[]>;
}): Promise<Map<string, { fileIds: string[]; sizeBytes: number | null }>> {
  const byCode = new Map<string, { fileIds: string[]; sizeBytes: number | null }>();
  const dirId = realDirId(input.seasonDirId);
  if (!input.storage || !dirId || input.targetCodes.length === 0) {
    return byCode;
  }
  let videoFiles = getCachedLandedVideos(input.storage, dirId);
  if (videoFiles === undefined) {
    const scan = await readLandedVideos(input.storage, [dirId]);
    videoFiles = scan?.filesByDir[dirId] ?? [];
  } else if (videoFiles === null) {
    videoFiles = [];
  }
  videoFiles = videoFiles.filter((f) => f.sizeBytes > 0);
  if (videoFiles.length === 0) {
    return byCode;
  }
  const videoById = new Map(videoFiles.map((vf) => [vf.id, vf]));
  const claimedOwners = input.claimedOwnersByFileId ?? new Map<string, ReadonlySet<string>>();
  const byEp = new Map<string, { fileIds: string[]; sizeBytes: number }>();
  const claimed = new Set<string>(claimedOwners.keys());
  for (const vf of videoFiles) {
    const code = legacyInferSeasonFileEpisodeCode(vf.name, input.seasonNumber, vf.episodeCode);
    if (!code) continue;
    if (isFileClaimedByOtherEpisode(claimedOwners, vf.id, code)) continue;
    const cur = byEp.get(code) ?? { fileIds: [], sizeBytes: 0 };
    cur.fileIds.push(vf.id);
    cur.sizeBytes += vf.sizeBytes;
    byEp.set(code, cur);
    claimed.add(vf.id);
  }
  const unmappedTargetCodes: string[] = [];
  for (const code of input.targetCodes) {
    const hit = byEp.get(code);
    if (hit && hit.fileIds.length > 0) {
      byCode.set(code, { fileIds: hit.fileIds, sizeBytes: hit.sizeBytes });
      continue;
    }
    const livePersisted = (input.persistedFilesByCode?.get(code) ?? []).filter((id) => videoById.has(id));
    if (livePersisted.length > 0) {
      byCode.set(code, {
        fileIds: livePersisted,
        sizeBytes: livePersisted.reduce((sum, id) => sum + (videoById.get(id)?.sizeBytes ?? 0), 0),
      });
      continue;
    }
    unmappedTargetCodes.push(code);
  }
  if (unmappedTargetCodes.length === 1) {
    const unclaimed = videoFiles.filter(
      (vf) => !claimed.has(vf.id) && !vf.episodeCode && !episodeCodeFromFileName(vf.name ?? ""),
    );
    if (unclaimed.length === 1) {
      byCode.set(unmappedTargetCodes[0]!, {
        fileIds: [unclaimed[0]!.id],
        sizeBytes: claimedOwners.size === 0 ? unclaimed[0]!.sizeBytes : null,
      });
    }
  }
  return byCode;
}

async function resolvePrimaryDriveSeasonEpisodes(input: {
  repository: WorkflowRepository;
  accountId: string;
  primaryStorageId: string | null;
  seasonResult: BridgedV2Result["seasons"][number];
  touchedTargetDrives: BridgedV2Result["touchedTargetDrives"];
  storage?: StorageExecutor | undefined;
  seasonDirId?: string | undefined;
  getScans?: () => Promise<TouchedSeasonDriveScan[]>;
  /** See recordTouchedSeasonCopies. */
  priorObtained?: ReadonlySet<string>;
  bindings?: ReadonlyMap<string, VerifiedEpisodeBinding>;
  replacements?: ReadonlyMap<string, VerifiedSeasonReplacement>;
  notFoundEpisodes?: ReadonlySet<string>;
}): Promise<EpisodeState[]> {
  const touched = input.touchedTargetDrives ?? [];
  const known = new Set(touched.map((drive) => drive.storageId));
  const fallback = input.primaryStorageId ?? (known.size === 1 ? [...known][0]! : null);
  const prior = input.priorObtained ?? new Set<string>();
  const bindings = input.bindings;
  const replacements = input.replacements;
  const notFound = input.notFoundEpisodes ?? new Set<string>();

  if (touched.length === 0 || !input.primaryStorageId) {
    let baseEpisodes = input.seasonResult.episodes;
    const explicitPairs: Array<readonly [string, readonly string[]]> = [];
    const resolvedExplicitCodes = new Set<string>();
    if (bindings?.size) {
      baseEpisodes = baseEpisodes.map((episode) => {
        const binding = bindings.get(episode.episodeCode);
        if (!binding) return episode;
        resolvedExplicitCodes.add(episode.episodeCode);
        const { byDrive, unscopedVideoIds } = groupBindingFilesByDrive(binding, known, fallback);
        const primaryIds = fallback ? (byDrive.get(fallback)?.videoIds ?? []) : unscopedVideoIds;
        if (primaryIds.length === 0 && fallback && byDrive.size > 0) {
          return { ...episode, obtained: false, verifiedFileIds: [] };
        }
        if (primaryIds.length > 0) {
          explicitPairs.push([episode.episodeCode, primaryIds]);
        }
        return { ...episode, verifiedFileIds: primaryIds.length > 0 ? primaryIds : episode.verifiedFileIds };
      });
    }
    if (replacements?.size) {
      baseEpisodes = baseEpisodes.map((episode) => {
        if (resolvedExplicitCodes.has(episode.episodeCode)) return episode;
        const rep = replacements.get(episode.episodeCode);
        if (!rep) return episode;
        resolvedExplicitCodes.add(episode.episodeCode);
        const onPrimary = !input.primaryStorageId || !rep.storageId || rep.storageId === input.primaryStorageId;
        if (onPrimary && rep.fileIds.length > 0) {
          explicitPairs.push([episode.episodeCode, rep.fileIds]);
          return episode.obtained ? { ...episode, verifiedFileIds: [...rep.fileIds] } : episode;
        }
        return episode;
      });
    }
    const unresolvedObtained = baseEpisodes.filter(
      (ep) => ep.obtained && !resolvedExplicitCodes.has(ep.episodeCode),
    );
    if (unresolvedObtained.length === 0) {
      return baseEpisodes;
    }
    const [existingCopiesMap, existingState] = await Promise.all([
      loadExistingCopiesMap(input.repository, input.seasonResult.season.id),
      safeGetTrackedSeasonState(
        input.repository,
        input.seasonResult.season.id,
        input.accountId,
        input.primaryStorageId,
      ),
    ]);
    const persistedByCode = new Map<string, string[]>();
    for (const ep of existingState?.episodes ?? []) {
      if (ep.obtained && ep.verifiedFileIds.length > 0) {
        persistedByCode.set(ep.episodeCode, [...ep.verifiedFileIds]);
      }
    }
    if (input.primaryStorageId) {
      for (const row of existingCopiesMap.values()) {
        if (row.storageId === input.primaryStorageId && row.fileIds.length > 0) {
          const prev = persistedByCode.get(row.episodeCode);
          persistedByCode.set(
            row.episodeCode,
            prev ? [...new Set([...row.fileIds, ...prev])] : [...row.fileIds],
          );
        }
      }
    }
    for (const ep of baseEpisodes) {
      if (!resolvedExplicitCodes.has(ep.episodeCode) && ep.verifiedFileIds.length > 0) {
        const prev = persistedByCode.get(ep.episodeCode);
        persistedByCode.set(
          ep.episodeCode,
          prev ? [...new Set([...ep.verifiedFileIds, ...prev])] : [...ep.verifiedFileIds],
        );
      }
    }
    const { ownersByFileId: claimedOwners, explicitOwnersByFileId } = buildDriveFileOwnershipMap({
      persistedPairs: persistedByCode.entries(),
      explicitPairs,
    });
    const availablePersistedByCode = new Map<string, string[]>();
    for (const [code, fids] of persistedByCode) {
      const avail = fids.filter((fid) => !isFileClaimedByOtherEpisode(explicitOwnersByFileId, fid, code));
      if (avail.length > 0) availablePersistedByCode.set(code, avail);
    }
    baseEpisodes = baseEpisodes.map((ep) => {
      if (!ep.obtained || resolvedExplicitCodes.has(ep.episodeCode)) return ep;
      if (ep.verifiedFileIds.length > 0) {
        const filtered = ep.verifiedFileIds.filter(
          (fid) => !isFileClaimedByOtherEpisode(explicitOwnersByFileId, fid, ep.episodeCode),
        );
        return filtered.length === ep.verifiedFileIds.length ? ep : { ...ep, verifiedFileIds: filtered };
      }
      if (prior.has(ep.episodeCode) || notFound.has(ep.episodeCode)) {
        const kept = availablePersistedByCode.get(ep.episodeCode);
        return kept && kept.length > 0 ? { ...ep, verifiedFileIds: [...kept] } : ep;
      }
      return ep;
    });
    const unboundLandedCodes = baseEpisodes
      .filter(
        (ep) =>
          ep.obtained &&
          !prior.has(ep.episodeCode) &&
          !notFound.has(ep.episodeCode) &&
          !resolvedExplicitCodes.has(ep.episodeCode) &&
          ep.verifiedFileIds.length === 0,
      )
      .map((ep) => ep.episodeCode);
    if (unboundLandedCodes.length === 0) {
      return baseEpisodes;
    }
    if (!input.storage) {
      return baseEpisodes.map((ep) => {
        if (!ep.obtained || ep.verifiedFileIds.length > 0 || resolvedExplicitCodes.has(ep.episodeCode)) return ep;
        const kept = availablePersistedByCode.get(ep.episodeCode);
        return kept && kept.length > 0 ? { ...ep, verifiedFileIds: [...kept] } : ep;
      });
    }
    const inferred = await inferSingleDriveLegacySeasonFiles({
      storage: input.storage,
      seasonDirId: input.seasonDirId ?? input.seasonResult.season.storageDirectoryId,
      seasonNumber: input.seasonResult.season.seasonNumber,
      targetCodes: unboundLandedCodes,
      claimedOwnersByFileId: claimedOwners,
      persistedFilesByCode: availablePersistedByCode,
    });
    if (inferred.size === 0) return baseEpisodes;
    return baseEpisodes.map((ep) => {
      if (!ep.obtained || ep.verifiedFileIds.length > 0 || resolvedExplicitCodes.has(ep.episodeCode)) return ep;
      const hit = inferred.get(ep.episodeCode);
      return hit && hit.fileIds.length > 0 ? { ...ep, verifiedFileIds: hit.fileIds } : ep;
    });
  }

  const unboundLanded = input.seasonResult.episodes
    .filter(
      (ep) =>
        ep.obtained &&
        !prior.has(ep.episodeCode) &&
        !notFound.has(ep.episodeCode) &&
        !bindings?.has(ep.episodeCode) &&
        !replacements?.has(ep.episodeCode),
    )
    .map((ep) => ep.episodeCode);

  if (unboundLanded.length === 0 && (bindings?.size || replacements?.size)) {
    const [existingCopiesMap, existingState] = await Promise.all([
      loadExistingCopiesMap(input.repository, input.seasonResult.season.id),
      prior.size > 0 || touched.length > 1 || replacements?.size || notFound.size > 0
        ? safeGetTrackedSeasonState(
            input.repository,
            input.seasonResult.season.id,
            input.accountId,
            input.primaryStorageId,
          )
        : Promise.resolve(null),
    ]);
    const hadPriorOnPrimary = new Set<string>(
      (existingState?.episodes ?? []).filter((e) => e.obtained).map((e) => e.episodeCode),
    );
    const persistedByCode = new Map<string, string[]>(
      (existingState?.episodes ?? []).filter((e) => e.obtained).map((e) => [e.episodeCode, [...e.verifiedFileIds]]),
    );
    for (const row of existingCopiesMap.values()) {
      if (row.storageId === input.primaryStorageId && row.fileIds.length > 0) {
        hadPriorOnPrimary.add(row.episodeCode);
        const prev = persistedByCode.get(row.episodeCode);
        persistedByCode.set(
          row.episodeCode,
          prev && prev.length > 0 ? [...new Set([...row.fileIds, ...prev])] : [...row.fileIds],
        );
      }
    }
    const explicitPairs: Array<readonly [string, readonly string[]]> = [];
    if (bindings?.size) {
      for (const [code, binding] of bindings) {
        const { byDrive } = groupBindingFilesByDrive(binding, known, fallback);
        const primaryVideos = byDrive.get(input.primaryStorageId)?.videoIds ?? [];
        if (primaryVideos.length > 0) explicitPairs.push([code, primaryVideos]);
      }
    }
    if (replacements?.size) {
      for (const [code, rep] of replacements) {
        if (bindings?.has(code)) continue;
        if (rep.storageId === input.primaryStorageId && rep.fileIds.length > 0) {
          explicitPairs.push([code, rep.fileIds]);
        }
      }
    }
    const { explicitOwnersByFileId } = buildDriveFileOwnershipMap({
      persistedPairs: persistedByCode.entries(),
      explicitPairs,
    });
    const priorFilesFor = (code: string): string[] | undefined => {
      if (!hadPriorOnPrimary.has(code)) return undefined;
      return (persistedByCode.get(code) ?? []).filter(
        (fid) => !isFileClaimedByOtherEpisode(explicitOwnersByFileId, fid, code),
      );
    };
    const singlePrimaryTouch =
      touched.length === 1 && touched[0]!.storageId === input.primaryStorageId && !replacements?.size && !notFound.size;
    return input.seasonResult.episodes.map((episode) => {
      const binding = bindings?.get(episode.episodeCode);
      const rep = !binding ? replacements?.get(episode.episodeCode) : undefined;
      const priorFiles = priorFilesFor(episode.episodeCode);
      if (binding) {
        const { byDrive } = groupBindingFilesByDrive(binding, known, fallback);
        const primaryVideos = byDrive.get(input.primaryStorageId!)?.videoIds ?? [];
        if (primaryVideos.length > 0) {
          return { ...episode, obtained: true, verifiedFileIds: primaryVideos };
        }
        if (priorFiles !== undefined) {
          return { ...episode, obtained: true, verifiedFileIds: priorFiles };
        }
        return { ...episode, obtained: false, verifiedFileIds: [] };
      }
      if (rep) {
        if (rep.storageId === input.primaryStorageId && rep.fileIds.length > 0) {
          return { ...episode, obtained: true, verifiedFileIds: [...rep.fileIds] };
        }
        if (priorFiles !== undefined) {
          return { ...episode, obtained: true, verifiedFileIds: priorFiles };
        }
        return { ...episode, obtained: false, verifiedFileIds: [] };
      }
      if (!episode.obtained) return episode;
      if (priorFiles !== undefined) {
        return { ...episode, obtained: true, verifiedFileIds: priorFiles };
      }
      if (singlePrimaryTouch) {
        return episode;
      }
      return { ...episode, obtained: false, verifiedFileIds: [] };
    });
  }

  const scans = input.getScans
    ? await input.getScans()
    : await scanTouchedSeasonDrives(touched, input.seasonResult.season.seasonNumber);
  const nonEmptyScans = scans.filter((s) => s.videoFiles.length > 0);
  const primaryScan = scans.find((s) => s.drive.storageId === input.primaryStorageId);
  if (
    !bindings?.size &&
    !replacements?.size &&
    !notFound.size &&
    ((touched.length === 1 && primaryScan) ||
      (nonEmptyScans.length === 1 && nonEmptyScans[0]!.drive.storageId === input.primaryStorageId))
  ) {
    return input.seasonResult.episodes;
  }
  const [existingCopiesMap, existingState] = await Promise.all([
    loadExistingCopiesMap(input.repository, input.seasonResult.season.id),
    safeGetTrackedSeasonState(
      input.repository,
      input.seasonResult.season.id,
      input.accountId,
      input.primaryStorageId,
    ),
  ]);
  const hadPriorOnPrimary = new Set<string>(
    (existingState?.episodes ?? []).filter((e) => e.obtained).map((e) => e.episodeCode),
  );
  const persistedByCode = new Map<string, string[]>(
    (existingState?.episodes ?? []).filter((e) => e.obtained).map((e) => [e.episodeCode, [...e.verifiedFileIds]]),
  );
  for (const row of existingCopiesMap.values()) {
    if (row.storageId === input.primaryStorageId && row.fileIds.length > 0) {
      hadPriorOnPrimary.add(row.episodeCode);
      const prev = persistedByCode.get(row.episodeCode);
      persistedByCode.set(
        row.episodeCode,
        prev && prev.length > 0 ? [...new Set([...row.fileIds, ...prev])] : [...row.fileIds],
      );
    }
  }
  const explicitPairs: Array<readonly [string, readonly string[]]> = [];
  if (bindings?.size) {
    for (const [code, binding] of bindings) {
      const { byDrive } = groupBindingFilesByDrive(binding, known, fallback);
      const primaryVideos = byDrive.get(input.primaryStorageId)?.videoIds ?? [];
      if (primaryVideos.length > 0) explicitPairs.push([code, primaryVideos]);
    }
  }
  if (replacements?.size) {
    for (const [code, rep] of replacements) {
      if (bindings?.has(code)) continue;
      if (rep.storageId === input.primaryStorageId && rep.fileIds.length > 0) {
        explicitPairs.push([code, rep.fileIds]);
      }
    }
  }
  const { ownersByFileId: primaryOwnersByFileId, explicitOwnersByFileId } = buildDriveFileOwnershipMap({
    persistedPairs: persistedByCode.entries(),
    explicitPairs,
  });
  const priorFilesFor = (code: string): string[] | undefined => {
    if (!hadPriorOnPrimary.has(code)) return undefined;
    return (persistedByCode.get(code) ?? []).filter(
      (fid) => !isFileClaimedByOtherEpisode(explicitOwnersByFileId, fid, code),
    );
  };
  const byEp = new Map<string, string[]>();
  if (primaryScan) {
    for (const [code, info] of primaryScan.byEp) {
      if (prior.has(code) || notFound.has(code) || bindings?.has(code) || replacements?.has(code)) continue;
      const available = info.fileIds.filter((fid) => !isFileClaimedByOtherEpisode(primaryOwnersByFileId, fid, code));
      if (available.length > 0) byEp.set(code, available);
    }
  }
  const onPrimary = attributeLandedEpisodes(scans, unboundLanded, input.primaryStorageId).get(input.primaryStorageId);
  return input.seasonResult.episodes.map((ep) => {
    const binding = bindings?.get(ep.episodeCode);
    const rep = !binding ? replacements?.get(ep.episodeCode) : undefined;
    const priorFiles = priorFilesFor(ep.episodeCode);
    if (binding) {
      const { byDrive } = groupBindingFilesByDrive(binding, known, fallback);
      const primaryVideos = byDrive.get(input.primaryStorageId!)?.videoIds ?? [];
      if (primaryVideos.length > 0) {
        return { ...ep, obtained: true, verifiedFileIds: primaryVideos };
      }
      if (priorFiles !== undefined) {
        return { ...ep, obtained: true, verifiedFileIds: priorFiles };
      }
      return { ...ep, obtained: false, verifiedFileIds: [] };
    }
    if (rep) {
      if (rep.storageId === input.primaryStorageId && rep.fileIds.length > 0) {
        return { ...ep, obtained: true, verifiedFileIds: [...rep.fileIds] };
      }
      if (priorFiles !== undefined) {
        return { ...ep, obtained: true, verifiedFileIds: priorFiles };
      }
      return { ...ep, obtained: false, verifiedFileIds: [] };
    }
    const driveFiles = ep.obtained ? byEp.get(ep.episodeCode) : undefined;
    const hasDriveFiles = Boolean(driveFiles && driveFiles.length > 0);
    const obtainedOnPrimary = Boolean(onPrimary?.has(ep.episodeCode)) || priorFiles !== undefined;
    return {
      ...ep,
      obtained: obtainedOnPrimary,
      verifiedFileIds: hasDriveFiles ? driveFiles! : priorFiles ?? [],
    };
  });
}

function realDirId(dirId: string | undefined | null): string | undefined {
  return typeof dirId === "string" && dirId.trim().length > 0 && !dirId.startsWith("__multi_") ? dirId : undefined;
}

async function resolvePersistedSeason(input: {
  repository: WorkflowRepository;
  accountId: string;
  workflowRunId?: string;
  connectedStorageId: string | null | undefined;
  season: TrackedSeason;
  multiDrive: boolean;
  touched?: BridgedV2Result["touchedTargetDrives"];
  movie?: boolean;
  touchedDirId?: string | undefined;
  existingState?: Awaited<ReturnType<WorkflowRepository["getTrackedSeasonState"]>> | undefined;
  priorDirId?: string | undefined;
}): Promise<TrackedSeason> {
  const storageId =
    input.connectedStorageId ??
    (input.workflowRunId
      ? ((await input.repository.getWorkflowRunSnapshot(input.workflowRunId, input.accountId))?.connectedStorageId ?? null)
      : null);
  const touchedEntry = storageId ? input.touched?.find((d) => d.storageId === storageId) : undefined;
  const confirmed = input.multiDrive
    ? realDirId(input.touchedDirId ?? (input.movie ? touchedEntry?.directoryIds[0] : touchedEntry?.seasonDirectoryIds[input.season.seasonNumber]))
    : realDirId(input.season.storageDirectoryId);
  if (confirmed) {
    return confirmed === input.season.storageDirectoryId ? input.season : { ...input.season, storageDirectoryId: confirmed };
  }
  const state =
    input.existingState !== undefined
      ? input.existingState
      : storageId
        ? await input.repository.getTrackedSeasonState(input.season.id, { accountId: input.accountId, connectedStorageId: storageId })
        : ((await input.repository.listTrackedSeasonStates(input.accountId)).find((s) => s.season.id === input.season.id && s.connectedStorageId === null) ?? null);
  const kept = realDirId(state?.season.storageDirectoryId) ?? realDirId(input.priorDirId) ?? "";
  return kept === input.season.storageDirectoryId ? input.season : { ...input.season, storageDirectoryId: kept };
}

async function persistSecondarySeasonDriveSnapshot(input: {
  repository: WorkflowRepository;
  accountId: string;
  storageId: string;
  seasonDirId: string;
  title: MediaTitle;
  seasonResult: BridgedV2Result["seasons"][number];
  runId: string;
  recordedAt: string;
  existingDriveState: Awaited<ReturnType<WorkflowRepository["getTrackedSeasonState"]>>;
  driveCodes: ReadonlySet<string>;
  fileIdsByCode: ReadonlyMap<string, string[]>;
}): Promise<void> {
  const priorByCode = new Map(
    (input.existingDriveState?.episodes ?? []).filter((e) => e.obtained).map((e) => [e.episodeCode, e.verifiedFileIds]),
  );
  const driveEpisodes = input.seasonResult.episodes.map((ep) => {
    const inDriveSet = input.driveCodes.has(ep.episodeCode);
    const landedIds = inDriveSet ? input.fileIdsByCode.get(ep.episodeCode) : undefined;
    const priorFiles = priorByCode.get(ep.episodeCode);
    const isObtained = inDriveSet || priorFiles !== undefined;
    let verifiedFileIds: string[] = [];
    if (landedIds && landedIds.length > 0) {
      verifiedFileIds = landedIds;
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
  const resultCodes = new Set(input.seasonResult.episodes.map((ep) => ep.episodeCode));
  for (const held of input.existingDriveState?.episodes ?? []) {
    if (held.obtained && !resultCodes.has(held.episodeCode)) driveEpisodes.push(held);
  }
  const sideRunId = `${input.runId}_drv_${input.storageId.slice(-8)}`;
  await input.repository.saveWorkflowRunSnapshot({
    accountId: input.accountId,
    connectedStorageId: input.storageId,
    title: input.title,
    season: await resolvePersistedSeason({
      repository: input.repository, accountId: input.accountId, connectedStorageId: input.storageId,
      season: input.seasonResult.season, multiDrive: true, touchedDirId: input.seasonDirId, existingState: input.existingDriveState,
    }),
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

async function recordTouchedSeasonCopies(input: {
  repository: WorkflowRepository;
  accountId: string;
  primaryStorageId: string | null;
  title: MediaTitle;
  seasonResult: BridgedV2Result["seasons"][number];
  touchedTargetDrives: BridgedV2Result["touchedTargetDrives"];
  storage?: StorageExecutor | undefined;
  seasonDirId?: string | undefined;
  runId: string;
  recordedAt: string;
  getScans?: () => Promise<TouchedSeasonDriveScan[]>;
  /** Episodes the primary drive already held before this run. Their copies were
   *  recorded when they landed; this run carries no file ids for them, so it must not
   *  record them again, nor hand them to another drive. */
  priorObtained?: ReadonlySet<string>;
  bindings?: ReadonlyMap<string, VerifiedEpisodeBinding>;
  replacements?: ReadonlyMap<string, VerifiedSeasonReplacement>;
  notFoundEpisodes?: ReadonlySet<string>;
}): Promise<EpisodeCopy[]> {
  if (!input.repository.upsertEpisodeCopies) {
    return [];
  }
  const touched = input.touchedTargetDrives ?? [];
  const obtainedEpisodes = input.seasonResult.episodes.filter((ep) => ep.obtained);
  const obtainedCodeSet = new Set(obtainedEpisodes.map((ep) => ep.episodeCode));
  const boundCopies: EpisodeCopy[] = [];
  const replacedCopies: EpisodeCopy[] = [];
  const boundSecondaryFilesByDrive = new Map<string, Map<string, string[]>>();
  let existingCopiesPromise: Promise<Map<string, EpisodeCopy>> | undefined;
  const getExistingCopies = () => {
    existingCopiesPromise ??= loadExistingCopiesMap(input.repository, input.seasonResult.season.id);
    return existingCopiesPromise;
  };
  let lazyScansPromise: Promise<TouchedSeasonDriveScan[]> | undefined;
  const getLazyScans = () => {
    lazyScansPromise ??= input.getScans
      ? input.getScans()
      : scanTouchedSeasonDrives(touched, input.seasonResult.season.seasonNumber);
    return lazyScansPromise;
  };

  if (input.bindings?.size) {
    const existingByKey = await getExistingCopies();
    const known = new Set(touched.map((drive) => drive.storageId));
    const fallback = input.primaryStorageId ?? (known.size === 1 ? [...known][0]! : null);
    // Heal `prior` episodes too if the agent submitted verified bindings for them (§2.3 #3).
    const candidateCodes = new Set<string>([
      ...obtainedCodeSet,
      ...[...(input.priorObtained ?? [])].filter((code) => input.bindings!.has(code)),
    ]);
    for (const code of candidateCodes) {
      const binding = input.bindings.get(code);
      if (!binding) continue;
      const { byDrive } = groupBindingFilesByDrive(binding, known, fallback);
      for (const [storageId, group] of byDrive) {
        if (group.videoIds.length === 0) continue;
        const inferredQuality = resolveCopyQualityFromVideos(group.videoPaths.map((path) => ({ path })));
        const existing = existingByKey.get(episodeCopyLookupKey(storageId, code));
        boundCopies.push({
          trackedSeasonId: input.seasonResult.season.id,
          episodeCode: code,
          storageId,
          fileIds: group.videoIds,
          sizeBytes: group.sizeBytes,
          quality: resolveUpsertQuality(existing, group.videoIds, inferredQuality),
          runId: input.runId,
          recordedAt: input.recordedAt,
          subtitleFiles: group.subtitles,
          bindingSource: "agent",
        });
        if (storageId !== input.primaryStorageId) {
          let map = boundSecondaryFilesByDrive.get(storageId);
          if (!map) {
            map = new Map();
            boundSecondaryFilesByDrive.set(storageId, map);
          }
          map.set(code, group.videoIds);
        }
      }
    }
  }

  const boundCodes = new Set(input.bindings?.keys() ?? []);
  const replacedCodes = new Set<string>();
  if (input.replacements?.size) {
    const existingByKey = await getExistingCopies();
    let singleDirVideos: Array<{ id: string; name?: string; sizeBytes: number }> | undefined;
    let singleDirLoaded = false;
    const loadSingleDirVideos = async () => {
      if (singleDirLoaded) return singleDirVideos ?? [];
      singleDirLoaded = true;
      const dirId = realDirId(input.seasonDirId ?? input.seasonResult.season.storageDirectoryId);
      if (!input.storage || !dirId) {
        singleDirVideos = [];
        return singleDirVideos;
      }
      const cached = getCachedLandedVideos(input.storage, dirId);
      if (cached !== undefined) {
        singleDirVideos = (cached ?? []).filter((f) => f.sizeBytes > 0);
      } else {
        const scan = await readLandedVideos(input.storage, [dirId]);
        singleDirVideos = (scan?.filesByDir[dirId] ?? []).filter((f) => f.sizeBytes > 0);
      }
      return singleDirVideos;
    };
    for (const [code, rep] of input.replacements) {
      if (boundCodes.has(code)) continue;
      replacedCodes.add(code);
      if (!obtainedCodeSet.has(code) || rep.fileIds.length === 0) continue;
      const targetStorageId =
        touched.length === 0
          ? input.primaryStorageId
          : (rep.storageId ?? (touched.length === 1 ? touched[0]!.storageId : input.primaryStorageId));
      if (!targetStorageId) continue;
      const dirVideos =
        touched.length === 0
          ? await loadSingleDirVideos()
          : ((await getLazyScans()).find((s) => s.drive.storageId === targetStorageId)?.videoFiles ?? []);
      const videoById = new Map(dirVideos.map((vf) => [vf.id, vf]));
      const matched = rep.fileIds
        .map((id) => videoById.get(id))
        .filter((v): v is NonNullable<typeof v> => v !== undefined);
      const allMatched = matched.length === rep.fileIds.length && matched.every((v) => v.sizeBytes > 0);
      const summedBytes = matched.reduce((sum, v) => sum + v.sizeBytes, 0);
      const sizeBytes =
        (allMatched && summedBytes > 0 ? summedBytes : 0) ||
        (typeof rep.sizeBytes === "number" && rep.sizeBytes > 0 ? rep.sizeBytes : summedBytes || null);
      const inferredQuality = allMatched
        ? resolveCopyQualityFromVideos(matched.map((v) => ({ path: v.name })))
        : null;
      const existing = existingByKey.get(episodeCopyLookupKey(targetStorageId, code));
      replacedCopies.push({
        trackedSeasonId: input.seasonResult.season.id,
        episodeCode: code,
        storageId: targetStorageId,
        fileIds: [...rep.fileIds],
        sizeBytes,
        quality: resolveUpsertQuality(existing, rep.fileIds, inferredQuality),
        runId: input.runId,
        recordedAt: input.recordedAt,
        bindingSource: "legacy",
      });
      if (targetStorageId !== input.primaryStorageId) {
        let map = boundSecondaryFilesByDrive.get(targetStorageId);
        if (!map) {
          map = new Map();
          boundSecondaryFilesByDrive.set(targetStorageId, map);
        }
        map.set(code, [...rep.fileIds]);
      }
    }
  }

  const explicitUpserts = [...boundCopies, ...replacedCopies];
  if (explicitUpserts.length > 0) {
    await input.repository.upsertEpisodeCopies(explicitUpserts);
  }

  const notFound = input.notFoundEpisodes ?? new Set<string>();
  const unboundObtained = obtainedEpisodes.filter(
    (episode) =>
      !boundCodes.has(episode.episodeCode) &&
      !replacedCodes.has(episode.episodeCode) &&
      !notFound.has(episode.episodeCode),
  );
  const prior = input.priorObtained ?? new Set<string>();
  const landedThisRun = unboundObtained.filter((ep) => !prior.has(ep.episodeCode));
  const landedCodes = new Set(landedThisRun.map((ep) => ep.episodeCode));

  // All newly landed episodes were bound or replaced: persist any secondary drive snapshots without scanning!
  if (landedThisRun.length === 0) {
    for (const [storageId, fileMap] of boundSecondaryFilesByDrive) {
      const touchedDrive = touched.find((d) => d.storageId === storageId);
      const seasonDirId = touchedDrive?.seasonDirectoryIds[input.seasonResult.season.seasonNumber] ?? "";
      const existingDriveState = await input.repository.getTrackedSeasonState(
        input.seasonResult.season.id,
        { accountId: input.accountId, connectedStorageId: storageId },
      );
      await persistSecondarySeasonDriveSnapshot({
        repository: input.repository,
        accountId: input.accountId,
        storageId,
        seasonDirId,
        title: input.title,
        seasonResult: input.seasonResult,
        runId: input.runId,
        recordedAt: input.recordedAt,
        existingDriveState,
        driveCodes: new Set(fileMap.keys()),
        fileIdsByCode: fileMap,
      });
    }
    return explicitUpserts;
  }

  // If no multi-drive coordinator ran (or only the primary drive was touched),
  // record episode_copies against the primary drive when known — only for what
  // landed this run: an already-current patrol has nothing to record (issue #369).
  if (touched.length === 0) {
    if (!input.primaryStorageId || landedThisRun.length === 0) return explicitUpserts;
    const [existingByKey, existingPrimaryState] = await Promise.all([
      getExistingCopies(),
      safeGetTrackedSeasonState(
        input.repository,
        input.seasonResult.season.id,
        input.accountId,
        input.primaryStorageId,
      ),
    ]);
    const persistedByCode = new Map<string, string[]>();
    for (const ep of existingPrimaryState?.episodes ?? []) {
      if (ep.obtained && ep.verifiedFileIds.length > 0) {
        persistedByCode.set(ep.episodeCode, [...ep.verifiedFileIds]);
      }
    }
    for (const row of existingByKey.values()) {
      if (row.storageId === input.primaryStorageId && row.fileIds.length > 0) {
        const prev = persistedByCode.get(row.episodeCode);
        persistedByCode.set(
          row.episodeCode,
          prev ? [...new Set([...row.fileIds, ...prev])] : [...row.fileIds],
        );
      }
    }
    for (const ep of input.seasonResult.episodes) {
      if (prior.has(ep.episodeCode) && ep.verifiedFileIds.length > 0) {
        const prev = persistedByCode.get(ep.episodeCode);
        persistedByCode.set(
          ep.episodeCode,
          prev ? [...new Set([...ep.verifiedFileIds, ...prev])] : [...ep.verifiedFileIds],
        );
      }
    }
    const explicitPairs: Array<readonly [string, readonly string[]]> = explicitUpserts
      .filter((c) => c.storageId === input.primaryStorageId)
      .map((c) => [c.episodeCode, c.fileIds] as const);
    const { ownersByFileId: claimedOwners, explicitOwnersByFileId } = buildDriveFileOwnershipMap({
      persistedPairs: persistedByCode.entries(),
      explicitPairs,
    });
    const availablePersistedByCode = new Map<string, string[]>();
    for (const [code, fids] of persistedByCode) {
      const avail = fids.filter((fid) => !isFileClaimedByOtherEpisode(explicitOwnersByFileId, fid, code));
      if (avail.length > 0) availablePersistedByCode.set(code, avail);
    }
    const inferred = await inferSingleDriveLegacySeasonFiles({
      storage: input.storage,
      seasonDirId: input.seasonDirId ?? input.seasonResult.season.storageDirectoryId,
      seasonNumber: input.seasonResult.season.seasonNumber,
      targetCodes: landedThisRun.map((ep) => ep.episodeCode),
      claimedOwnersByFileId: claimedOwners,
      persistedFilesByCode: availablePersistedByCode,
    });
    const copies: EpisodeCopy[] = landedThisRun
      .map((ep) => {
        const hit = inferred.get(ep.episodeCode);
        const fallbackVerified = ep.verifiedFileIds.filter(
          (fid) => !isFileClaimedByOtherEpisode(claimedOwners, fid, ep.episodeCode),
        );
        const fileIds =
          hit && hit.fileIds.length > 0 ? hit.fileIds : fallbackVerified;
        const existing = existingByKey.get(episodeCopyLookupKey(input.primaryStorageId!, ep.episodeCode));
        const unchangedExisting = Boolean(existing && fileIds.length > 0 && sameFileIdSet(existing.fileIds, fileIds));
        return {
          trackedSeasonId: input.seasonResult.season.id,
          episodeCode: ep.episodeCode,
          storageId: input.primaryStorageId!,
          fileIds,
          sizeBytes: hit?.sizeBytes ?? (unchangedExisting ? existing!.sizeBytes : null),
          quality: resolveUpsertQuality(existing, fileIds, null),
          runId: input.runId,
          recordedAt: input.recordedAt,
          ...(unchangedExisting && existing?.subtitleFiles ? { subtitleFiles: existing.subtitleFiles } : {}),
          bindingSource: unchangedExisting ? (existing!.bindingSource ?? "legacy") : ("legacy" as const),
        };
      })
      .filter((c) => c.fileIds.length > 0);
    if (copies.length > 0) {
      await input.repository.upsertEpisodeCopies(copies);
    }
    return [...explicitUpserts, ...copies];
  }

  // Inspect each touched drive's season directory to attribute episodes and file sizes
  // to the exact storageId where they landed (C8 single source of truth).
  // An empty directory created during a read-only probe on another drive (0 videoFiles)
  // must not prevent single-drive attribution when only one drive actually holds files.
  const scans = await getLazyScans();
  // A read-only inspection also counts a drive as touched; its directory shows the
  // earlier episodes too, which were recorded when they landed — only this run's are
  // attributed.
  const attribution = attributeLandedEpisodes(scans, [...landedCodes], input.primaryStorageId);

  const copies: EpisodeCopy[] = [];
  const [existingByKey, existingPrimaryState] = await Promise.all([
    getExistingCopies(),
    input.primaryStorageId
      ? safeGetTrackedSeasonState(
          input.repository,
          input.seasonResult.season.id,
          input.accountId,
          input.primaryStorageId,
        )
      : Promise.resolve(null),
  ]);
  const verifiedByCode = new Map(
    unboundObtained.map((e) => [e.episodeCode, e.verifiedFileIds]),
  );
  const handledSecondaryDrives = new Set<string>();
  for (const scan of scans) {
    const { drive, seasonDirId, videoFiles, byEp } = scan;
    const videoById = new Map(videoFiles.map((vf) => [vf.id, vf]));
    const driveCodes = [...(attribution.get(drive.storageId) ?? [])];
    const boundForDrive = boundSecondaryFilesByDrive.get(drive.storageId);
    const totalSecondaryCodes = new Set<string>([
      ...driveCodes,
      ...(boundForDrive ? boundForDrive.keys() : []),
    ]);
    // What a secondary drive already held: kept in its snapshot below, and a reason
    // not to share its directory's bytes among this run's episodes.
    const existingDriveState =
      drive.storageId !== input.primaryStorageId && totalSecondaryCodes.size > 0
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
    const dirHoldsOnlyThisRun = !driveHeldBefore && (!boundForDrive || boundForDrive.size === 0);
    const perFileFallbackBytes =
      byEp.size === 0 && videoFiles.length > 0 && driveCodes.length > 0 && dirHoldsOnlyThisRun
        ? Math.round(videoFiles.reduce((sum, vf) => sum + vf.sizeBytes, 0) / driveCodes.length)
        : null;
    const persistedPairs: Array<readonly [string, readonly string[]]> = [];
    for (const row of existingByKey.values()) {
      if (row.storageId === drive.storageId && row.fileIds.length > 0) {
        persistedPairs.push([row.episodeCode, row.fileIds]);
      }
    }
    const stateForDrive = drive.storageId === input.primaryStorageId ? existingPrimaryState : existingDriveState;
    for (const ep of stateForDrive?.episodes ?? []) {
      if (ep.obtained && ep.verifiedFileIds.length > 0) {
        persistedPairs.push([ep.episodeCode, ep.verifiedFileIds]);
      }
    }
    if (drive.storageId === input.primaryStorageId) {
      for (const ep of input.seasonResult.episodes) {
        if (prior.has(ep.episodeCode) && ep.verifiedFileIds.length > 0) {
          persistedPairs.push([ep.episodeCode, ep.verifiedFileIds]);
        }
      }
    }
    const explicitPairs: Array<readonly [string, readonly string[]]> = [];
    if (boundForDrive) {
      for (const [code, ids] of boundForDrive) {
        if (ids.length > 0) explicitPairs.push([code, ids]);
      }
    }
    for (const c of explicitUpserts) {
      if (c.storageId === drive.storageId && c.fileIds.length > 0) {
        explicitPairs.push([c.episodeCode, c.fileIds]);
      }
    }
    const { ownersByFileId: ownersOnDrive } = buildDriveFileOwnershipMap({
      persistedPairs,
      explicitPairs,
    });
    const claimedOnDrive = new Set<string>(ownersOnDrive.keys());
    const availableInfoFor = (code: string) => {
      const rawInfo = byEp.get(code);
      if (!rawInfo) return undefined;
      const keptIndices: number[] = [];
      for (let idx = 0; idx < rawInfo.fileIds.length; idx += 1) {
        if (!isFileClaimedByOtherEpisode(ownersOnDrive, rawInfo.fileIds[idx]!, code)) {
          keptIndices.push(idx);
        }
      }
      if (keptIndices.length === 0) return undefined;
      const fileIds = keptIndices.map((idx) => rawInfo.fileIds[idx]!);
      const videoNames = keptIndices.map((idx) => rawInfo.videoNames[idx]);
      const sizeBytes = fileIds.reduce((sum, fid) => sum + (videoById.get(fid)?.sizeBytes ?? 0), 0);
      return { fileIds, videoNames, sizeBytes };
    };
    for (const info of byEp.values()) {
      for (const fid of info.fileIds) claimedOnDrive.add(fid);
    }
    const unmappedCodesOnDrive = driveCodes.filter(
      (c) => !(availableInfoFor(c)?.fileIds.length) && !(verifiedByCode.get(c)?.length),
    );
    const unclaimedOpaqueVideos = videoFiles.filter(
      (vf) => !claimedOnDrive.has(vf.id) && !vf.episodeCode && !episodeCodeFromFileName(vf.name ?? ""),
    );
    const singleUnclaimedPairId =
      unmappedCodesOnDrive.length === 1 && unclaimedOpaqueVideos.length === 1
        ? unclaimedOpaqueVideos[0]!.id
        : undefined;
    for (const code of driveCodes) {
      const info = availableInfoFor(code);
      const fallbackFileIds = (verifiedByCode.get(code) ?? []).filter(
        (fid) => !isFileClaimedByOtherEpisode(ownersOnDrive, fid, code),
      );
      const fileIds =
        info && info.fileIds.length > 0
          ? info.fileIds
          : fallbackFileIds.length > 0
            ? [...fallbackFileIds]
            : singleUnclaimedPairId && unmappedCodesOnDrive[0] === code
              ? [singleUnclaimedPairId]
              : [];
      if (fileIds.length === 0) continue;
      const inferredQuality =
        info && info.fileIds.length > 0
          ? resolveCopyQualityFromVideos(info.videoNames.map((name) => ({ path: name })))
          : fallbackFileIds.length > 0
            ? resolveCopyQualityFromVideos(fallbackFileIds.map((id) => ({ path: videoById.get(id)?.name })))
            : null;
      const existing = existingByKey.get(episodeCopyLookupKey(drive.storageId, code));
      copies.push({
        trackedSeasonId: input.seasonResult.season.id,
        episodeCode: code,
        storageId: drive.storageId,
        fileIds,
        sizeBytes: info ? info.sizeBytes : perFileFallbackBytes,
        quality: resolveUpsertQuality(existing, fileIds, inferredQuality),
        runId: input.runId,
        recordedAt: input.recordedAt,
        bindingSource: "legacy",
      });
    }

    // If episodes landed on a secondary drive (different from primaryStorageId),
    // also persist/update that drive's (tracked_season_id, connected_storage_id) bucket
    // so `episode_states` and `episode_copies` stay 100% consistent across all drives.
    if (drive.storageId !== input.primaryStorageId && totalSecondaryCodes.size > 0) {
      handledSecondaryDrives.add(drive.storageId);
      const fileIdsByCode = new Map<string, string[]>();
      for (const code of driveCodes) {
        const info = availableInfoFor(code);
        if (info && info.fileIds.length > 0) {
          fileIdsByCode.set(code, info.fileIds);
        } else if (singleUnclaimedPairId && unmappedCodesOnDrive[0] === code) {
          fileIdsByCode.set(code, [singleUnclaimedPairId]);
        }
      }
      if (boundForDrive) {
        for (const [code, ids] of boundForDrive) fileIdsByCode.set(code, ids);
      }
      await persistSecondarySeasonDriveSnapshot({
        repository: input.repository,
        accountId: input.accountId,
        storageId: drive.storageId,
        seasonDirId,
        title: input.title,
        seasonResult: input.seasonResult,
        runId: input.runId,
        recordedAt: input.recordedAt,
        existingDriveState,
        driveCodes: totalSecondaryCodes,
        fileIdsByCode,
      });
    }
  }
  for (const [storageId, fileMap] of boundSecondaryFilesByDrive) {
    if (handledSecondaryDrives.has(storageId)) continue;
    const touchedDrive = touched.find((d) => d.storageId === storageId);
    const seasonDirId = touchedDrive?.seasonDirectoryIds[input.seasonResult.season.seasonNumber] ?? "";
    const existingDriveState = await input.repository.getTrackedSeasonState(
      input.seasonResult.season.id,
      { accountId: input.accountId, connectedStorageId: storageId },
    );
    await persistSecondarySeasonDriveSnapshot({
      repository: input.repository,
      accountId: input.accountId,
      storageId,
      seasonDirId,
      title: input.title,
      seasonResult: input.seasonResult,
      runId: input.runId,
      recordedAt: input.recordedAt,
      existingDriveState,
      driveCodes: new Set(fileMap.keys()),
      fileIdsByCode: fileMap,
    });
  }
  // The primary can be given episodes without a scan of its own (no season dir was
  // touched there): record them in episode_copies only when real fileIds exist.
  const scanned = new Set(scans.map((scan) => scan.drive.storageId));
  for (const [storageId, codes] of attribution) {
    if (scanned.has(storageId)) continue;
    for (const code of codes) {
      const effectiveFileIds = (verifiedByCode.get(code) ?? []).filter(Boolean);
      if (effectiveFileIds.length === 0) continue;
      copies.push({
        trackedSeasonId: input.seasonResult.season.id,
        episodeCode: code,
        storageId,
        fileIds: effectiveFileIds,
        sizeBytes: null,
        quality: null,
        runId: input.runId,
        recordedAt: input.recordedAt,
        bindingSource: "legacy",
      });
    }
  }
  if (copies.length > 0) {
    await input.repository.upsertEpisodeCopies(copies);
  }
  return [...explicitUpserts, ...copies];
}

/** Episode codes that landed without any indexed file IDs (hidden in Virtual Emby). */
export function findUnindexedEpisodeCodes(
  copies: readonly EpisodeCopy[],
  expectedObtainedCodes?: Iterable<string>,
): string[] {
  const seen = new Set<string>(expectedObtainedCodes ?? []);
  const indexed = new Set<string>();
  for (const c of copies) {
    if (c.fileStatus === "missing_on_drive") continue;
    seen.add(c.episodeCode);
    if (c.fileIds.length > 0) indexed.add(c.episodeCode);
  }
  return [...seen].filter((code) => !indexed.has(code)).sort();
}

function appendMultiDriveBreakdownToNotifications(
  notifications: readonly NotificationEvent[],
  touchedTargetDrives: BridgedV2Result["touchedTargetDrives"],
  copies: readonly EpisodeCopy[],
  expectedObtainedCodes?: Iterable<string>,
): NotificationEvent[] {
  const touched = touchedTargetDrives ?? [];
  const unindexedEpisodes = findUnindexedEpisodeCodes(copies, expectedObtainedCodes);
  if (touched.length === 0 && unindexedEpisodes.length === 0) {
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
      ...(unindexedEpisodes.length > 0 ? { unindexedEpisodes } : {}),
    };
    const bodyChanged = Boolean(breakdownLine) || unindexedEpisodes.length > 0;
    return {
      ...n,
      report: nextReport,
      body: bodyChanged ? formatReportPushText(nextReport) : n.body,
    };
  });
}

async function persistSingleSeason(input: {
  kind: WorkflowKind;
  title: MediaTitle;
  bridged: BridgedV2Result;
  workflowRun: WorkflowRunMetadata;
  repository: WorkflowRepository;
  storage?: StorageExecutor;
  accountId?: string;
  connectedStorageId?: string | null;
  multiDrive?: boolean;
  priorDirectoryId?: string;
  /** See recordTouchedSeasonCopies. */
  priorObtained?: ReadonlySet<string>;
}): Promise<NotificationEvent[]> {
  const seasonResult = input.bridged.seasons[0]!;
  const accountId = input.accountId ?? DEFAULT_ACCOUNT_ID;
  const primarySeason = await resolvePersistedSeason({
    repository: input.repository, accountId, workflowRunId: input.workflowRun.id, connectedStorageId: input.connectedStorageId,
    season: seasonResult.season, multiDrive: Boolean(input.multiDrive), touched: input.bridged.touchedTargetDrives, priorDirId: input.priorDirectoryId,
  });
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
    storage: input.storage,
    seasonDirId: primarySeason.storageDirectoryId,
    getScans,
    ...(input.priorObtained ? { priorObtained: input.priorObtained } : {}),
    ...(input.bridged.episodeBindings ? { bindings: new Map(input.bridged.episodeBindings.map((binding) => [binding.code, binding])) } : {}),
  });
  const copies = await recordTouchedSeasonCopies({
    repository: input.repository,
    accountId,
    primaryStorageId,
    title: input.title,
    seasonResult,
    touchedTargetDrives: input.bridged.touchedTargetDrives,
    storage: input.storage,
    seasonDirId: primarySeason.storageDirectoryId,
    runId: input.workflowRun.id,
    recordedAt: input.workflowRun.finishedAt ?? input.workflowRun.startedAt,
    getScans,
    ...(input.priorObtained ? { priorObtained: input.priorObtained } : {}),
    ...(input.bridged.episodeBindings ? { bindings: new Map(input.bridged.episodeBindings.map((binding) => [binding.code, binding])) } : {}),
  });
  const expectedObtained =
    input.repository.upsertEpisodeCopies && primaryStorageId
      ? seasonResult.episodes
          .filter((ep) => ep.obtained && !input.priorObtained?.has(ep.episodeCode))
          .map((ep) => ep.episodeCode)
      : undefined;
  const notifications = appendMultiDriveBreakdownToNotifications(
    input.bridged.notifications,
    input.bridged.touchedTargetDrives,
    copies,
    expectedObtained,
  );
  await input.repository.saveWorkflowRunSnapshot({
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId !== undefined ? { connectedStorageId: input.connectedStorageId } : {}),
    title: input.title,
    season: primarySeason,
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
    notifications: withDriveIntent(notifications, input.workflowRun),
  });
  return notifications;
}

function withDriveIntent(notices: NotificationEvent[], run: WorkflowRunMetadata, targetSeasons?: number[]) {
  if (!run.pinned) return notices;
  return notices.map(n => !n.report ? n : ({ ...n, report: { ...n.report, intent: "explicit" as const,
    requestedAt: Date.parse(run.startedAt), ...(targetSeasons?.length && { targetSeasons }) } }));
}

function seasonIntent(season: TrackedSeason, episodes: EpisodeState[] | undefined, startedAt: string) {
  const dates = new Map<number, string>();
  const checked = new Map<number, string>();
  for (const ep of episodes ?? []) {
    if (!ep.airDate) continue;
    const n = episodePartsFromCode(ep.episodeCode).episodeNumber;
    if (n <= season.totalEpisodes) dates.set(n, ep.airDate);
    if (ep.airDateCheckedAt) checked.set(n, ep.airDateCheckedAt);
  }
  return {
    seasonNumber: season.seasonNumber,
    totalEpisodes: season.totalEpisodes,
    latestAiredEpisode: season.summaryAiredEpisode ?? season.latestAiredEpisode,
    ...(season.broadcastStatus && { broadcastStatus: season.broadcastStatus }),
    qualityPreference: season.qualityPreference,
    status: season.status,
    ...(checked.size && { checked }),
    ...(dates.size && { schedule: { today: todayInShanghai(new Date(startedAt)), dates } }),
  };
}

/** A repair reuses the normal search/transfer engine and lock, but updates
 * only the verified bindings. A failed search must not initialize (replace)
 * the existing season bucket or copy old ids out of a stale listing. */
export async function runCopyRepairAndPersist(input: TvV2Common, claimed: PersistedWorkflowRunSnapshot) {
  const { repository, title } = input;
  const { accountId, connectedStorageId, workflowRun } = claimed;
  const now = resolveNow(input);
  const plan = await copyRepairPlan({ repository, accountId, tmdbId: title.tmdbId, mediaType: title.type,
    ...workflowRun.repair, now });
  if (!plan || !repository.upsertEpisodeCopies) throw new Error("片库记录已变化，未开始补齐。");
  if (!plan.needed.size) {
    await repository.saveWorkflowRunSnapshot({ ...claimed, keepCurrentEpisodes: true, expectedRunning: workflowRun,
      workflowRun: { ...workflowRun, status: "succeeded", finishedAt: now(),
        auditEvents: [...workflowRun.auditEvents, { type: "copy_already_restored", message: "副本已恢复，未重复获取" }] } });
    return { status: "succeeded" as const };
  }
  const multi = (input.drives?.length ?? 0) > 1;
  const single = input.drives?.[0]?.storageId ?? connectedStorageId;
  const blocked = multi ? plan.blocked : new Set([...plan.blocked].filter(k => k.startsWith(single + "::"))
    .map(k => k.slice((single?.length ?? 0) + 2)));
  const common = {
    title, resourceProvider: input.resourceProvider, storage: input.storage, model: input.model, workflowRunId: workflowRun.id, now,
    ...passthrough(input, plan.seasons.map(s => s.season.seasonNumber)),
    ...rejectedLookupOption(input),
    repairBlocked: blocked, protectExisting: { episodes: "unknown" as const },
    // A manual request gets a fresh search. Permanent deaths and explicit
    // rejections remain binding. Leave the patrol's cooldown rows untouched.
    deadLinkStore: { listDeadLinkKeys: () => repository.listDeadLinkKeys({ permanentOnly: true }),
      recordDeadLink: repository.recordDeadLink.bind(repository) },
    onProgress: progressAndTraceSink({ repository, workflowRunId: workflowRun.id, accountId,
      neededHint: plan.needed.size, storage: input.storage }),
  };
  const result = title.type === "movie"
    ? await runMovieAcquisitionV2({ ...common, moviesParentDirectoryId: input.categoryParentId })
    : await runTvAcquisitionV2({ ...common, categoryParentId: input.categoryParentId, mode: "series",
        seasons: plan.seasons.map(s => seasonIntent(s.season, s.episodes, now())), priorObtained: [...plan.present] });
  const at = now();
  const touched = result.touchedTargetDrives ?? [];
  const known = new Set(touched.map(d => d.storageId));
  const copies: EpisodeCopy[] = [];
  for (const binding of result.episodeBindings ?? []) {
    const state = plan.seasons.find(s => s.season.seasonNumber === (binding.season ?? 1));
    if (!state || !plan.needed.has(binding.code)) continue;
    const { byDrive } = groupBindingFilesByDrive(binding, known, multi ? null : single);
    for (const [storageId, group] of byDrive) {
      if (!group.videoIds.length || group.videoIds.some(id => plan.blocked.has(storageId + "::" + id))) continue;
      const prior = plan.copies.find(c => c.trackedSeasonId === state.season.id && c.storageId === storageId &&
        (title.type === "movie" ? /^(?:S01E01|E01|MOVIE)$/.test(c.episodeCode) : c.episodeCode === binding.code));
      const code = title.type === "movie" ? prior?.episodeCode ?? "S01E01" : binding.code;
      const subtitles = new Map([...(prior?.subtitleFiles ?? []), ...group.subtitles].map(s => [s.fileId, s]));
      copies.push({ trackedSeasonId: state.season.id, episodeCode: code, storageId, fileIds: group.videoIds,
        quality: resolveCopyQualityFromVideos(group.videoPaths.map(path => ({ path }))), sizeBytes: group.sizeBytes,
        runId: workflowRun.id, recordedAt: at, verifiedAt: at, fileStatus: "present",
        bindingSource: "agent", subtitleFiles: [...subtitles.values()] });
    }
  }
  const delivered = new Set(copies.map(c => title.type === "movie" ? "MOVIE" : c.episodeCode));
  if ((result.status === "succeeded" && delivered.size !== plan.needed.size) ||
      (result.status === "partial" && !delivered.size)) throw new Error("未能核实新文件，原记录已保留。");

  // Preserve every other episode, its metadata, and the independent playback
  // and subtitle tables. Only create a drive row when a new binding landed.
  const results = "seasons" in result ? result.seasons : [result];
  for (const item of results) {
    const original = plan.seasons.find(s => s.season.seasonNumber === item.season.seasonNumber)!;
    const updates = copies.filter(c => c.trackedSeasonId === original.season.id);
    for (const storageId of new Set(updates.map(c => c.storageId))) {
      const previous = plan.scoped.find(s => s.connectedStorageId === storageId && s.season.id === original.season.id);
      const drive = touched.find(d => d.storageId === storageId);
      const dir = title.type === "movie" ? drive?.directoryIds[0] : drive?.seasonDirectoryIds[item.season.seasonNumber];
      const season = { ...(previous?.season ?? original.season), status: item.season.status,
        storageDirectoryId: dir || (!multi && item.season.storageDirectoryId) || previous?.season.storageDirectoryId || "" };
      const rows = new Map((previous?.episodes ?? []).map(ep => [ep.episodeCode, ep]));
      const onDrive = updates.filter(c => c.storageId === storageId);
      for (const ep of item.episodes) {
        const next = onDrive.find(c => title.type === "movie" || c.episodeCode === ep.episodeCode);
        const code = next?.episodeCode ?? ep.episodeCode;
        if (next || !rows.has(code)) rows.set(code, {
          ...(rows.get(code) ?? ep), episodeCode: code, trackedSeasonId: season.id, obtained: !!next, verifiedFileIds: next?.fileIds ?? [],
        });
      }
      await repository.saveWorkflowRunSnapshot({
        accountId, connectedStorageId: storageId, title, season, episodes: [...rows.values()],
        workflowRun: { id: workflowRun.id + "_s" + season.seasonNumber + "_drv_" + storageId.slice(-8), kind: workflowRun.kind,
          trackedSeasonId: season.id, startedAt: workflowRun.startedAt, finishedAt: at, status: "succeeded", auditEvents: [] },
        resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
        ...(previous && { requireTrackedSeason: true }),
      });
    }
  }
  if (copies.length) await repository.upsertEpisodeCopies(copies);
  const notifications = appendMultiDriveBreakdownToNotifications(result.notifications, touched, copies);
  await repository.saveWorkflowRunSnapshot({
    accountId, connectedStorageId, title, season: claimed.season, episodes: claimed.episodes,
    keepCurrentEpisodes: true, expectedRunning: workflowRun,
    workflowRun: { ...workflowRun, status: result.status, finishedAt: at, auditEvents: [...workflowRun.auditEvents, ...result.auditEvents,
      { type: "copy_repair_result", message: delivered.size ? "已核实本次新增文件" : "未找到可用的新版本",
        data: { ...(copies[0] && { storageId: copies[0].storageId }), count: delivered.size } }] },
    resourceSnapshots: result.resourceSnapshots, decisions: result.decisions, transferAttempts: result.transferAttempts, notifications,
  });
  return { status: result.status };
}

export async function runType2InitializationV2AndPersist(
  input: TvV2Common & { season: TrackedSeason; episodes?: EpisodeState[] },
): Promise<BridgedV2Result> {
  const now = resolveNow(input);
  const bridged = await runTvAcquisitionV2({
    title: input.title,
    mode: "type2",
    seasons: [seasonIntent(input.season, input.episodes, now())],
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
      accountId: input.accountId ?? DEFAULT_ACCOUNT_ID,
      neededHint: Math.min(input.season.latestAiredEpisode, input.season.totalEpisodes),
      storage: input.storage,
    }),
    ...passthrough(input, [input.season.seasonNumber]),
    ...(await protectExistingOption(input)),
    ...rejectedLookupOption(input),
    ...linkHistoryOption({ ...input, workflowRunId: input.workflowRun.id, now }),
  });

  const persistedNotifications = await persistSingleSeason({
    kind: "type2_init",
    title: input.title,
    bridged,
    // Stamp finishedAt AFTER the run — it (and the notification createdAt) must
    // be the real completion time, not the claim time.
    workflowRun: { ...input.workflowRun, finishedAt: now() },
    repository: input.repository,
    storage: input.storage,
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId != null ? { connectedStorageId: input.connectedStorageId } : {}),
    multiDrive: Boolean(input.drives?.length || bridged.touchedTargetDrives !== undefined),
    priorDirectoryId: input.season.storageDirectoryId,
  });
  return {
    ...bridged,
    notifications: persistedNotifications,
    notification: persistedNotifications[0] ?? bridged.notification,
  };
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
    /** The engine returned; a persistence failure must not replay its storage effects. */
    onBeforePersist?: () => void;
  },
): Promise<BridgedV2Result> {
  const now = resolveNow(input);
  const localObtained = new Set(input.episodes.filter((episode) => episode.obtained).map((episode) => episode.episodeCode));
  const obtainedAnywhere = new Set([...localObtained, ...(input.crossDriveObtained ?? [])]);
  const bridged = await runTvAcquisitionV2({
    title: input.title,
    mode: "type3",
    seasons: [seasonIntent(input.season, input.episodes, input.workflowRun.startedAt)],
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
      accountId: input.accountId ?? DEFAULT_ACCOUNT_ID,
      neededHint: input.episodes.filter((episode) => episode.airStatus === "aired" && !obtainedAnywhere.has(episode.episodeCode)).length,
      storage: input.storage,
    }),
    ...passthrough(input, [input.season.seasonNumber]),
    ...(await protectExistingOption(input)),
    ...rejectedLookupOption(input),
    ...linkHistoryOption({ ...input, workflowRunId: input.workflowRun.id, now }),
  });

  input.onBeforePersist?.();
  const notice = bridged.notifications[0];
  if (notice?.kind === "already_current") {
    // The reservation serializes patrols. Compare the latest persisted receipt
    // for this account and season, across drives and process restarts.
    const [previous] = await input.repository.listNotifications({
      accountId: input.accountId ?? DEFAULT_ACCOUNT_ID, trackedSeasonId: bridged.seasons[0]!.season.id, limit: 1,
    });
    if (previous?.kind === notice.kind && previous.trigger === notice.trigger && previous.body === notice.body) {
      bridged.notifications = [];
    }
  }
  const elsewhereOnly = new Set([...obtainedAnywhere].filter((code) => !localObtained.has(code)));
  const persistedNotifications = await persistSingleSeason({
    kind: "type3_monitor",
    title: input.title,
    bridged: {
      ...bridged,
      seasons: bridged.seasons.map((seasonResult) => keepDriveLocalRecords(seasonResult, input.episodes, elsewhereOnly)),
    },
    workflowRun: { ...input.workflowRun, finishedAt: now() },
    repository: input.repository,
    storage: input.storage,
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId != null ? { connectedStorageId: input.connectedStorageId } : {}),
    multiDrive: Boolean(input.drives?.length || bridged.touchedTargetDrives !== undefined),
    priorDirectoryId: input.season.storageDirectoryId,
    priorObtained: localObtained,
  });
  return {
    ...bridged,
    notifications: persistedNotifications,
    notification: persistedNotifications[0] ?? bridged.notification,
  };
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
  for (const row of seasonResult.episodes) {
    const mine = local.get(row.episodeCode);
    const episode = mine ? { ...row, airDate: mine.airDate, title: mine.title } : row;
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
    seasons: input.seasons.map(season => ({ ...season, qualityPreference: quality })),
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
      accountId: input.accountId ?? DEFAULT_ACCOUNT_ID,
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
  const multiDrive = Boolean(input.drives?.length || bridged.touchedTargetDrives !== undefined);
  const primaryStorageId =
    input.connectedStorageId ?? bridged.touchedTargetDrives?.[0]?.storageId ?? null;
  // One record per season under `${runId}_s${n}`, mirroring the old series
  // persistence: resource evidence + notifications ride on the first season
  // only (title-level), not duplicated across N season records.
  const allCopies: EpisodeCopy[] = [];
  const preparedSeasons: Array<{
    primarySeason: TrackedSeason;
    seasonRunId: string;
    primaryEpisodes: EpisodeState[];
  }> = [];
  for (const seasonResult of bridged.seasons) {
    const seasonRunId = `${input.workflowRun.id}_s${seasonResult.season.seasonNumber}`;
    const primarySeason = await resolvePersistedSeason({
      repository: input.repository, accountId, workflowRunId: seasonRunId, connectedStorageId: input.connectedStorageId,
      season: seasonResult.season, multiDrive, touched: bridged.touchedTargetDrives,
    });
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
      storage: input.storage,
      seasonDirId: primarySeason.storageDirectoryId,
      getScans,
      ...(bridged.episodeBindings ? { bindings: new Map(bridged.episodeBindings.filter((binding) => binding.season === seasonResult.season.seasonNumber).map((binding) => [binding.code, binding])) } : {}),
    });
    const copies = await recordTouchedSeasonCopies({
      repository: input.repository,
      accountId,
      primaryStorageId,
      title: input.title,
      seasonResult,
      touchedTargetDrives: bridged.touchedTargetDrives,
      storage: input.storage,
      seasonDirId: primarySeason.storageDirectoryId,
      runId: seasonRunId,
      recordedAt: finishedAt,
      getScans,
      ...(bridged.episodeBindings ? { bindings: new Map(bridged.episodeBindings.filter((binding) => binding.season === seasonResult.season.seasonNumber).map((binding) => [binding.code, binding])) } : {}),
    });
    allCopies.push(...copies);
    preparedSeasons.push({ primarySeason, seasonRunId, primaryEpisodes });
  }
  const expectedSeriesObtained =
    input.repository.upsertEpisodeCopies && primaryStorageId
      ? bridged.seasons.flatMap((sr) => sr.episodes.filter((ep) => ep.obtained).map((ep) => ep.episodeCode))
      : undefined;
  const enrichedNotifications = appendMultiDriveBreakdownToNotifications(
    bridged.notifications,
    bridged.touchedTargetDrives,
    allCopies,
    expectedSeriesObtained,
  );
  for (const [index, { primarySeason, seasonRunId, primaryEpisodes }] of preparedSeasons.entries()) {
    await input.repository.saveWorkflowRunSnapshot({
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.connectedStorageId !== undefined ? { connectedStorageId: input.connectedStorageId } : {}),
      title: input.title,
      season: primarySeason,
      workflowRun: {
        id: seasonRunId,
        kind: "type1_package_init",
        status: bridged.status,
        trackedSeasonId: primarySeason.id,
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
          ? withDriveIntent(enrichedNotifications, input.workflowRun, input.seasons.map(s => s.seasonNumber)).map((notification) => ({
              ...notification,
              id: notification.id.replace(input.workflowRun.id, seasonRunId),
              workflowRunId: seasonRunId,
            }))
          : [],
    });
  }
  return {
    ...bridged,
    notifications: enrichedNotifications,
    notification: enrichedNotifications[0] ?? bridged.notification,
  };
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
  const evaluatedAt = now();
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
    seasons: input.seasons.map(({ season, episodes }) => seasonIntent(season, episodes, evaluatedAt)),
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
      accountId: input.accountId ?? DEFAULT_ACCOUNT_ID,
      neededHint: Math.max(1, (input.userRequest.episodeFiles ? 0 : missing) + input.userRequest.requestedEpisodes.length),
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
  const multiDrive = Boolean(input.drives?.length || bridged.touchedTargetDrives !== undefined);
  const priorDirBySeason = new Map(input.seasons.map(({ season }) => [season.seasonNumber, season.storageDirectoryId]));
  const primarySeasonOf = (seasonResult: BridgedV2Result["seasons"][number], runId: string) =>
    resolvePersistedSeason({
      repository: input.repository, accountId, workflowRunId: runId, connectedStorageId: input.connectedStorageId,
      season: seasonResult.season, multiDrive, touched: bridged.touchedTargetDrives, priorDirId: priorDirBySeason.get(seasonResult.season.seasonNumber),
    });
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
  // The bridge rebuilds episode rows from obtained codes. An exact request cannot
  // drop a previous playback binding or rewrite metadata when nothing landed.
  const original = new Map(input.seasons.flatMap(s => s.episodes.map(e => [e.episodeCode, e] as const)));
  const keepUntouched = (episodes: EpisodeState[]) => input.userRequest.episodeFiles
    ? episodes.map(e => replaced.has(e.episodeCode) ? e : original.get(e.episodeCode) ?? e)
    : episodes;
  const heldBefore = (seasonNumber: number): ReadonlySet<string> =>
    new Set(
      (input.seasons.find((entry) => entry.season.seasonNumber === seasonNumber)?.episodes ?? [])
        .filter((episode) => episode.obtained && !replaced.has(episode.episodeCode))
        .map((episode) => episode.episodeCode),
    );
  const allKnownTvDriveIds = new Set<string>([
    ...(bridged.touchedTargetDrives ?? []).map((d) => d.storageId),
    ...(input.drives ?? []).map((d) => d.storageId),
    ...(input.connectedStorageId ? [input.connectedStorageId] : []),
  ]);
  const replacementsForSeason = (seasonNumber: number): ReadonlyMap<string, VerifiedSeasonReplacement> => {
    const map = new Map<string, VerifiedSeasonReplacement>();
    for (const r of bridged.replacement?.results ?? []) {
      if (r.outcome !== "replaced") continue;
      let sn: number;
      try {
        sn = episodePartsFromCode(r.episode).seasonNumber;
      } catch {
        continue;
      }
      if (sn !== seasonNumber) continue;
      const storageId = multiDrive
        ? (r.driveId && allKnownTvDriveIds.has(r.driveId)
            ? r.driveId
            : (bridged.touchedTargetDrives?.length === 1 ? bridged.touchedTargetDrives[0]!.storageId : primaryStorageId))
        : primaryStorageId;
      const rawFileIds = [
        ...new Set(
          (r.fileIds ?? [])
            .map((fid) => splitSandboxFileId(fid, allKnownTvDriveIds, storageId).rawId)
            .filter(Boolean),
        ),
      ];
      map.set(r.episode, {
        episode: r.episode,
        fileIds: rawFileIds,
        ...(typeof r.sizeBytes === "number" ? { sizeBytes: r.sizeBytes } : {}),
        storageId,
      });
    }
    return map;
  };
  const notFoundForSeason = (seasonNumber: number): ReadonlySet<string> => {
    const set = new Set<string>();
    for (const r of bridged.replacement?.results ?? []) {
      if (r.outcome !== "not_found") continue;
      let sn: number;
      try {
        sn = episodePartsFromCode(r.episode).seasonNumber;
      } catch {
        continue;
      }
      if (sn === seasonNumber) set.add(r.episode);
    }
    return set;
  };
  const bindingsForSeason = (seasonNumber: number) =>
    bridged.episodeBindings
      ? new Map(
          bridged.episodeBindings
            .filter((binding) => binding.season === seasonNumber)
            .map((binding) => [binding.code, binding]),
        )
      : undefined;
  const allReplaceCopies: EpisodeCopy[] = [];
  for (const seasonResult of bridged.seasons) {
    if (seasonResult === lock) continue;
    const runId = `${input.workflowRun.id}_s${seasonResult.season.seasonNumber}`;
    const getScans = createLazySeasonScans(
      bridged.touchedTargetDrives,
      seasonResult.season.seasonNumber,
    );
    const seasonBindings = bindingsForSeason(seasonResult.season.seasonNumber);
    const seasonReplacements = replacementsForSeason(seasonResult.season.seasonNumber);
    const seasonNotFound = notFoundForSeason(seasonResult.season.seasonNumber);
    const primarySeason = await primarySeasonOf(seasonResult, runId);
    const primaryEpisodes = await resolvePrimaryDriveSeasonEpisodes({
      repository: input.repository,
      accountId,
      primaryStorageId,
      seasonResult,
      touchedTargetDrives: bridged.touchedTargetDrives,
      storage: input.storage,
      seasonDirId: primarySeason.storageDirectoryId,
      getScans,
      priorObtained: heldBefore(seasonResult.season.seasonNumber),
      replacements: seasonReplacements,
      notFoundEpisodes: seasonNotFound,
      ...(seasonBindings ? { bindings: seasonBindings } : {}),
    });
    await input.repository.saveWorkflowRunSnapshot({
      ...owner,
      title: input.title,
      season: primarySeason,
      workflowRun: {
        id: runId,
        kind: "replace_request",
        status: bridged.status,
        trackedSeasonId: seasonResult.season.id,
        startedAt: input.workflowRun.startedAt,
        finishedAt,
        auditEvents: [],
      },
      episodes: keepUntouched(primaryEpisodes),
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
      storage: input.storage,
      seasonDirId: primarySeason.storageDirectoryId,
      runId,
      recordedAt: finishedAt,
      getScans,
      priorObtained: heldBefore(seasonResult.season.seasonNumber),
      replacements: seasonReplacements,
      notFoundEpisodes: seasonNotFound,
      ...(seasonBindings ? { bindings: seasonBindings } : {}),
    });
    allReplaceCopies.push(...copies);
  }
  const getLockScans = createLazySeasonScans(
    bridged.touchedTargetDrives,
    lock.season.seasonNumber,
  );
  const lockBindings = bindingsForSeason(lock.season.seasonNumber);
  const lockReplacements = replacementsForSeason(lock.season.seasonNumber);
  const lockNotFound = notFoundForSeason(lock.season.seasonNumber);
  const lockPrimarySeason = await primarySeasonOf(lock, input.workflowRun.id);
  const lockPrimaryEpisodes = await resolvePrimaryDriveSeasonEpisodes({
    repository: input.repository,
    accountId,
    primaryStorageId,
    seasonResult: lock,
    touchedTargetDrives: bridged.touchedTargetDrives,
    storage: input.storage,
    seasonDirId: lockPrimarySeason.storageDirectoryId,
    getScans: getLockScans,
    priorObtained: heldBefore(lock.season.seasonNumber),
    replacements: lockReplacements,
    notFoundEpisodes: lockNotFound,
    ...(lockBindings ? { bindings: lockBindings } : {}),
  });
  const lockCopies = await recordTouchedSeasonCopies({
    repository: input.repository,
    accountId,
    primaryStorageId,
    title: input.title,
    seasonResult: lock,
    touchedTargetDrives: bridged.touchedTargetDrives,
    storage: input.storage,
    seasonDirId: lockPrimarySeason.storageDirectoryId,
    runId: input.workflowRun.id,
    recordedAt: finishedAt,
    getScans: getLockScans,
    priorObtained: heldBefore(lock.season.seasonNumber),
    replacements: lockReplacements,
    notFoundEpisodes: lockNotFound,
    ...(lockBindings ? { bindings: lockBindings } : {}),
  });
  allReplaceCopies.push(...lockCopies);
  const replacedResults = (bridged.replacement?.results ?? []).filter((r) => r.outcome === "replaced");
  const distinctNewDrives = [...new Set(replacedResults.map((r) => r.driveLabel?.trim()).filter((v): v is string => Boolean(v)))];
  const singleReplacedSize = replacedResults.length === 1 && typeof replacedResults[0]?.sizeBytes === "number" && replacedResults[0].sizeBytes > 0
    ? replacedResults[0].sizeBytes
    : undefined;
  const enrichedReplaceNotifications = appendMultiDriveBreakdownToNotifications(
    stampNotifications(bridged.notifications, input.notice),
    bridged.touchedTargetDrives,
    allReplaceCopies,
  ).map((n) => {
    if (!n.report?.replaceContext) return n;
    const isReplaced = n.report.status === "replaced" || n.report.status === "partial";
    return {
      ...n,
      report: {
        ...n.report,
        replaceContext: {
          ...n.report.replaceContext,
          ...(isReplaced && distinctNewDrives.length === 1 ? { newDriveLabel: distinctNewDrives[0]! } : {}),
          ...(isReplaced && singleReplacedSize !== undefined ? { newSizeBytes: singleReplacedSize } : {}),
        },
      },
    };
  });
  const held = await saveRunRecord(
    { ...input, now },
    bridged.status,
    enrichedReplaceNotifications,
    (run, notifications) => ({
      ...owner,
      title: input.title,
      season: lockPrimarySeason,
      workflowRun: {
        ...run,
        id: input.workflowRun.id,
        kind: "replace_request",
        trackedSeasonId: lock.season.id,
        startedAt: input.workflowRun.startedAt,
        auditEvents: [...input.lockAuditEvents, ...bridged.auditEvents],
      },
      episodes: keepUntouched(lockPrimaryEpisodes),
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
  const evaluatedAt = now();
  const priorObtained = input.seasons.flatMap((entry) =>
    entry.episodes.filter((episode) => episode.obtained).map((episode) => episode.episodeCode),
  );
  const bridged = await runTvAcquisitionV2({
    title: input.title,
    mode: "type3",
    seasons: input.seasons.map(({ season, episodes }) => seasonIntent(season, episodes, evaluatedAt)),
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
  const recoveryBindingsForSeason = (seasonNumber: number) =>
    bridged.episodeBindings
      ? new Map(
          bridged.episodeBindings
            .filter((binding) => binding.season === seasonNumber)
            .map((binding) => [binding.code, binding]),
        )
      : undefined;
  for (const seasonResult of bridged.seasons) {
    if (seasonResult === lock) continue;
    const runId = `${input.workflowRun.id}_s${seasonResult.season.seasonNumber}`;
    const seasonBindings = recoveryBindingsForSeason(seasonResult.season.seasonNumber);
    const primaryEpisodes = await resolvePrimaryDriveSeasonEpisodes({
      repository: input.repository,
      accountId,
      primaryStorageId,
      seasonResult,
      touchedTargetDrives: bridged.touchedTargetDrives,
      storage: input.storage,
      seasonDirId: seasonResult.season.storageDirectoryId,
      priorObtained: heldBefore(seasonResult.season.seasonNumber),
      ...(seasonBindings ? { bindings: seasonBindings } : {}),
    });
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
      episodes: primaryEpisodes,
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
      storage: input.storage,
      seasonDirId: seasonResult.season.storageDirectoryId,
      runId,
      recordedAt: finishedAt,
      priorObtained: heldBefore(seasonResult.season.seasonNumber),
      ...(seasonBindings ? { bindings: seasonBindings } : {}),
    });
  }
  const lockRecoveryBindings = recoveryBindingsForSeason(lock.season.seasonNumber);
  const lockRecoveryEpisodes = await resolvePrimaryDriveSeasonEpisodes({
    repository: input.repository,
    accountId,
    primaryStorageId,
    seasonResult: lock,
    touchedTargetDrives: bridged.touchedTargetDrives,
    storage: input.storage,
    seasonDirId: lock.season.storageDirectoryId,
    priorObtained: heldBefore(lock.season.seasonNumber),
    ...(lockRecoveryBindings ? { bindings: lockRecoveryBindings } : {}),
  });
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
    episodes: lockRecoveryEpisodes,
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
    storage: input.storage,
    seasonDirId: lock.season.storageDirectoryId,
    runId: input.workflowRun.id,
    recordedAt: finishedAt,
    priorObtained: heldBefore(lock.season.seasonNumber),
    ...(lockRecoveryBindings ? { bindings: lockRecoveryBindings } : {}),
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
  finishLockRun: (
    transformNotifications?: (notifications: NotificationEvent[]) => Promise<NotificationEvent[]> | NotificationEvent[],
  ) => Promise<void>;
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
  const terminal = async (
    transformNotifications?: (notifications: NotificationEvent[]) => Promise<NotificationEvent[]> | NotificationEvent[],
  ) => {
    const finalNotifications = transformNotifications ? await transformNotifications(notifications) : notifications;
    await input.repository.saveWorkflowRunSnapshot(record({ status, finishedAt: input.now() }, finalNotifications));
  };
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
  mediaContext?: VerifiedMediaContext;
  metadataProvider?: MetadataProvider;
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
  /** Multi-source subtitle config (assrt.net + SubDL). */
  subtitleConfig?: SubtitleProviderConfig;
  /** Optional local subtitle storage directory override (defaults to MEDIA_TRACK_DATA_DIR/subtitles). */
  subtitlesRootDir?: string;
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
  /** The engine returned; a persistence failure must not replay its storage effects. */
  onBeforePersist?: () => void;
  /** Replace runs: see HeldLockRun. */
  holdLockOpen?: boolean;
  /** See TvV2Common.now — finishedAt is stamped post-run from this clock. */
  now?: () => string;
}): Promise<MovieAcquisitionV2Result & Partial<HeldLockRun>> {
  const now = resolveNow(input);
  const result = await runMovieAcquisitionV2({
    title: input.title,
    resourceProvider: input.resourceProvider,
    ...(input.mediaContext ? { mediaContext: input.mediaContext } : {}),
    ...(input.metadataProvider ? { metadataProvider: input.metadataProvider } : {}),
    storage: input.storage,
    model: input.model,
    workflowRunId: input.workflowRun.id,
    moviesParentDirectoryId: input.categoryParentId,
    now,
    deadLinkStore: input.repository,
    onProgress: progressAndTraceSink({
      repository: input.repository,
      workflowRunId: input.workflowRun.id,
      accountId: input.accountId ?? DEFAULT_ACCOUNT_ID,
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
    ...(input.subtitleConfig === undefined ? {} : { subtitleConfig: input.subtitleConfig }),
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

  input.onBeforePersist?.();
  const accountId = input.accountId ?? DEFAULT_ACCOUNT_ID;
  const effectiveStorageId =
    input.connectedStorageId ?? result.touchedTargetDrives?.[0]?.storageId ?? null;
  const touchedMovieDrives = result.touchedTargetDrives ?? [];
  const movieBinding = result.episodeBindings?.find((b) => b.code === "MOVIE");
  const knownMovieDriveIds = new Set(touchedMovieDrives.map((d) => d.storageId));
  const boundMovieGroups = movieBinding
    ? groupBindingFilesByDrive(movieBinding, knownMovieDriveIds, effectiveStorageId)
    : null;
  const hasBoundMovieVideos = Boolean(
    boundMovieGroups &&
      ([...boundMovieGroups.byDrive.values()].some((g) => g.videoIds.length > 0) ||
        boundMovieGroups.unscopedVideoIds.length > 0),
  );

  const movieDriveScans = hasBoundMovieVideos
    ? touchedMovieDrives.map((drive) => {
        const group = boundMovieGroups!.byDrive.get(drive.storageId);
        return {
          drive,
          movieDirId: drive.directoryIds[0],
          scanOk: true,
          videoFiles: (group?.videoIds ?? []).map((id) => ({ id, sizeBytes: 0 })) as Array<{
            id: string;
            name?: string;
            sizeBytes: number;
          }>,
        };
      })
    : await Promise.all(
        touchedMovieDrives.map(async (drive) => {
          const movieDirId = drive.directoryIds[0];
          if (!movieDirId) {
            return {
              drive,
              movieDirId: undefined,
              scanOk: false,
              videoFiles: [] as Array<{ id: string; name?: string; sizeBytes: number }>,
            };
          }
          try {
            const cached = getCachedLandedVideos(drive.executor, movieDirId);
            const raw =
              cached !== undefined ? (cached ?? []) : await drive.executor.listVideoFiles(movieDirId);
            const videoFiles = raw.filter((f) => f.sizeBytes > 0);
            return { drive, movieDirId, scanOk: cached !== null, videoFiles };
          } catch {
            return {
              drive,
              movieDirId,
              scanOk: false,
              videoFiles: [] as Array<{ id: string; name?: string; sizeBytes: number }>,
            };
          }
        }),
      );
  const isReplaceRun = Boolean(input.userRequest || result.replacement);
  const multiDriveMovie = Boolean(input.drives?.length || result.touchedTargetDrives !== undefined);
  const replacedMovieResult = (result.replacement?.results ?? []).find(
    (r) => r.outcome === "replaced" && r.episode === "MOVIE",
  );
  const replacedMovieDriveIds = multiDriveMovie
    ? new Set(
        (result.replacement?.results ?? [])
          .filter((r) => r.outcome === "replaced" && r.driveId)
          .map((r) => r.driveId!),
      )
    : new Set<string>();
  const allKnownMovieDriveIds = new Set([
    ...knownMovieDriveIds,
    ...(input.drives ?? []).map((d) => d.storageId),
    ...(input.connectedStorageId ? [input.connectedStorageId] : []),
    ...(replacedMovieResult?.driveId ? [replacedMovieResult.driveId] : []),
  ]);
  const replacedMovieRawFileIds = [
    ...new Set(
      (replacedMovieResult?.fileIds ?? [])
        .map((fid) => splitSandboxFileId(fid, allKnownMovieDriveIds, replacedMovieResult?.driveId ?? effectiveStorageId).rawId)
        .filter(Boolean),
    ),
  ];
  let activeMovieScans: Array<(typeof movieDriveScans)[number] & { allVideosMatched?: boolean }> =
    movieDriveScans;
  if (replacedMovieDriveIds.size > 0) {
    activeMovieScans = movieDriveScans.filter((s) => replacedMovieDriveIds.has(s.drive.storageId));
  } else if (isReplaceRun && !replacedMovieResult) {
    activeMovieScans = [];
  } else {
    const nonEmpty = movieDriveScans.filter((s) => s.videoFiles.length > 0);
    activeMovieScans = nonEmpty.length > 0 ? nonEmpty : movieDriveScans.slice(0, 1);
  }
  if (isReplaceRun && !hasBoundMovieVideos) {
    // Restrict multi-drive unbound replacement scans to reportReplacement.fileIds so
    // protected old copies in the same movie directory are never included in replacement copies.
    activeMovieScans =
      replacedMovieRawFileIds.length > 0
        ? activeMovieScans.map((scan) => {
            const scannedById = new Map(scan.videoFiles.map((f) => [f.id, f]));
            return {
              ...scan,
              allVideosMatched: replacedMovieRawFileIds.every((id) => (scannedById.get(id)?.sizeBytes ?? 0) > 0),
              videoFiles: replacedMovieRawFileIds.map((id) => scannedById.get(id) ?? { id, sizeBytes: 0 }),
            };
          })
        : [];
  }
  let movieDrive = activeMovieScans[0]?.drive;
  if (!movieDrive && !isReplaceRun && replacedMovieDriveIds.size === 0) {
    movieDrive = touchedMovieDrives[0];
  }
  const primaryScan = input.connectedStorageId
    ? movieDriveScans.find((s) => s.drive.storageId === input.connectedStorageId)
    : undefined;
  const singleDriveGotNewMovie =
    touchedMovieDrives.length === 0 &&
    (isReplaceRun ? Boolean(replacedMovieResult) : result.episodes.some((ep) => ep.obtained));
  const primaryGotNewMovie =
    input.connectedStorageId !== null &&
    input.connectedStorageId !== undefined &&
    (singleDriveGotNewMovie ||
      activeMovieScans.some((s) => s.drive.storageId === input.connectedStorageId && s.videoFiles.length > 0) ||
      (!isReplaceRun && !hasBoundMovieVideos && touchedMovieDrives.length === 1 && movieDrive?.storageId === input.connectedStorageId) ||
      (hasBoundMovieVideos && (boundMovieGroups!.byDrive.get(input.connectedStorageId)?.videoIds.length ?? 0) > 0));
  // Whole-directory backfill is restricted strictly to initial acquisition (!isReplaceRun);
  // on replace runs the movie directory also holds the protected old copy.
  let singleDriveMovieVideos: Array<{ id: string; name?: string; sizeBytes: number }> | undefined =
    !isReplaceRun ? result.landedVideoFiles : undefined;
  if (
    !isReplaceRun &&
    !hasBoundMovieVideos &&
    touchedMovieDrives.length === 0 &&
    singleDriveMovieVideos === undefined &&
    result.season.storageDirectoryId
  ) {
    const cached = getCachedLandedVideos(input.storage, result.season.storageDirectoryId);
    if (cached !== undefined) {
      singleDriveMovieVideos = cached ?? undefined;
    } else if (result.episodes.some((ep) => ep.obtained)) {
      const scan = await readLandedVideos(input.storage, [result.season.storageDirectoryId]);
      singleDriveMovieVideos = scan?.filesByDir[result.season.storageDirectoryId];
    }
  }
  let singleDriveReplacedScan:
    | {
        videoFiles: Array<{ id: string; name?: string; sizeBytes: number }>;
        allVideosMatched: boolean;
      }
    | undefined;
  if (
    isReplaceRun &&
    !hasBoundMovieVideos &&
    touchedMovieDrives.length === 0 &&
    replacedMovieRawFileIds.length > 0
  ) {
    let dirVideos: Array<{ id: string; name?: string; sizeBytes: number }> | undefined;
    if (result.season.storageDirectoryId) {
      const cached = getCachedLandedVideos(input.storage, result.season.storageDirectoryId);
      if (cached !== undefined) {
        dirVideos = cached ?? undefined;
      } else {
        const scan = await readLandedVideos(input.storage, [result.season.storageDirectoryId]);
        dirVideos = scan?.filesByDir[result.season.storageDirectoryId];
      }
    }
    const scannedById = new Map((dirVideos ?? []).map((f) => [f.id, f]));
    singleDriveReplacedScan = {
      videoFiles: replacedMovieRawFileIds.map((id) => scannedById.get(id) ?? { id, sizeBytes: 0 }),
      allVideosMatched: replacedMovieRawFileIds.every((id) => (scannedById.get(id)?.sizeBytes ?? 0) > 0),
    };
  }
  let primaryMovieEpisodes = result.episodes;
  if (hasBoundMovieVideos) {
    const primaryBoundIds = effectiveStorageId
      ? (boundMovieGroups!.byDrive.get(input.connectedStorageId ?? effectiveStorageId)?.videoIds ?? [])
      : boundMovieGroups!.unscopedVideoIds;
    if (primaryBoundIds.length > 0) {
      primaryMovieEpisodes = result.episodes.map((ep) =>
        ep.obtained ? { ...ep, verifiedFileIds: primaryBoundIds } : ep,
      );
    }
  } else if (isReplaceRun) {
    if (
      replacedMovieRawFileIds.length > 0 &&
      (!multiDriveMovie ||
        (input.connectedStorageId != null && replacedMovieDriveIds.has(input.connectedStorageId)))
    ) {
      primaryMovieEpisodes = result.episodes.map((ep) =>
        ep.obtained ? { ...ep, verifiedFileIds: [...replacedMovieRawFileIds] } : ep,
      );
    }
  } else if (touchedMovieDrives.length === 0 && singleDriveMovieVideos && singleDriveMovieVideos.length > 0) {
    const singleIds = singleDriveMovieVideos.map((f) => f.id);
    primaryMovieEpisodes = result.episodes.map((ep) =>
      ep.obtained && ep.verifiedFileIds.length === 0 ? { ...ep, verifiedFileIds: singleIds } : ep,
    );
  }
  if (
    input.connectedStorageId &&
    !primaryGotNewMovie &&
    (movieDrive || replacedMovieDriveIds.size > 0 || isReplaceRun || hasBoundMovieVideos)
  ) {
    const existingPrimary = await input.repository.getTrackedSeasonState(result.season.id, {
      accountId,
      connectedStorageId: input.connectedStorageId,
    });
    const priorByCode = new Map(
      (existingPrimary?.episodes ?? []).filter((e) => e.obtained).map((e) => [e.episodeCode, e.verifiedFileIds]),
    );
    const primaryDiskFiles =
      !isReplaceRun && primaryScan && primaryScan.scanOk ? primaryScan.videoFiles.map((f) => f.id) : undefined;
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
  } else if (!input.connectedStorageId && isReplaceRun && !replacedMovieResult) {
    const existingPrimary = await input.repository.getTrackedSeasonState(
      result.season.id,
      input.connectedStorageId === null ? { accountId, connectedStorageId: null } : accountId,
    );
    if (existingPrimary) {
      const priorByCode = new Map(
        existingPrimary.episodes.filter((e) => e.obtained).map((e) => [e.episodeCode, e.verifiedFileIds]),
      );
      primaryMovieEpisodes = result.episodes.map((ep) => ({
        ...ep,
        verifiedFileIds: priorByCode.get(ep.episodeCode) ?? ep.verifiedFileIds,
      }));
    }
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
    const nextReplaceContext = n.report.replaceContext
      ? {
          ...n.report.replaceContext,
          ...(n.report.status === "replaced" && movieDriveLabels[0] ? { newDriveLabel: movieDriveLabels[0] } : {}),
          ...(n.report.status === "replaced" && "totalBytes" in nextSize && nextSize.totalBytes
            ? { newSizeBytes: nextSize.totalBytes }
            : {}),
        }
      : undefined;
    const nextReport = {
      ...n.report,
      lines: nextLines,
      ...nextSize,
      ...(movieDriveLabels.length > 0 ? { driveLabels: [...new Set(movieDriveLabels)] } : {}),
      ...(nextReplaceContext ? { replaceContext: nextReplaceContext } : {}),
    };
    return {
      ...n,
      report: nextReport,
      body: n.report.status === "replaced" ? formatReportPushText(nextReport) : n.body,
    };
  });
  const movieSeasonOf = (storageId: string | null | undefined, multi: boolean, runId?: string, dirId?: string) =>
    resolvePersistedSeason({
      repository: input.repository, accountId, ...(runId ? { workflowRunId: runId } : {}), connectedStorageId: storageId,
      season: result.season, multiDrive: multi, touched: touchedMovieDrives, movie: true, touchedDirId: dirId,
    });
  const primaryMovieSeason = await movieSeasonOf(input.connectedStorageId, multiDriveMovie, input.workflowRun.id);
  const persistSecondaryMovieAndCopies = async (): Promise<EpisodeCopy[]> => {
    if (!input.repository.upsertEpisodeCopies || !effectiveStorageId) return [];
    if (obtainedMovie.length === 0) return [];
    if (isReplaceRun && replacedMovieDriveIds.size === 0 && !replacedMovieResult) return [];
    const finishedAt = now();
    const secondarySeason = (storageId: string, dirId?: string) => movieSeasonOf(storageId, true, undefined, dirId);
    if (hasBoundMovieVideos && boundMovieGroups) {
      const existingByKey = await loadExistingCopiesMap(input.repository, result.season.id);
      const copiesToUpsert: EpisodeCopy[] = [];
      const secondaryWrites: Array<Promise<void>> = [];
      for (const [storageId, group] of boundMovieGroups.byDrive) {
        if (group.videoIds.length === 0) continue;
        if (replacedMovieDriveIds.size > 0 && !replacedMovieDriveIds.has(storageId)) continue;
        const touchedDrive = touchedMovieDrives.find((d) => d.storageId === storageId);
        const movieDirId = touchedDrive?.directoryIds[0];
        if (input.connectedStorageId && storageId !== input.connectedStorageId) {
          const sideRunId = `${input.workflowRun.id}_drv_${storageId.slice(-8)}`;
          const season = await secondarySeason(storageId, movieDirId);
          secondaryWrites.push(
            input.repository.saveWorkflowRunSnapshot({
              accountId,
              connectedStorageId: storageId,
              title: input.title,
              season,
              workflowRun: {
                id: sideRunId,
                kind: input.userRequest ? "replace_request" : "movie_init",
                status: "succeeded",
                trackedSeasonId: result.season.id,
                startedAt: finishedAt,
                finishedAt,
                auditEvents: [],
              },
              episodes: result.episodes.map((ep) =>
                ep.obtained ? { ...ep, verifiedFileIds: group.videoIds } : ep,
              ),
              resourceSnapshots: [],
              decisions: [],
              transferAttempts: [],
              notifications: [],
            }),
          );
        }
        const inferredQuality = resolveCopyQualityFromVideos(group.videoPaths.map((path) => ({ path })));
        for (const ep of obtainedMovie) {
          const existing = existingByKey.get(episodeCopyLookupKey(storageId, ep.episodeCode));
          copiesToUpsert.push({
            trackedSeasonId: result.season.id,
            episodeCode: ep.episodeCode,
            storageId,
            fileIds: group.videoIds,
            sizeBytes: group.sizeBytes,
            quality: resolveUpsertQuality(existing, group.videoIds, inferredQuality),
            runId: input.workflowRun.id,
            recordedAt: finishedAt,
            subtitleFiles: group.subtitles,
            bindingSource: "agent",
          });
        }
      }
      await Promise.all(secondaryWrites);
      if (copiesToUpsert.length > 0) {
        await input.repository.upsertEpisodeCopies(copiesToUpsert);
      }
      return copiesToUpsert;
    }
    let targetScans = activeMovieScans;
    if (targetScans.length === 0 && !isReplaceRun && movieDrive) {
      targetScans = [
        {
          drive: movieDrive,
          movieDirId: movieDrive.directoryIds[0],
          scanOk: false,
          videoFiles: [] as Array<{ id: string; name?: string; sizeBytes: number }>,
        },
      ];
    }
    if (targetScans.length === 0 && touchedMovieDrives.length === 0) {
      const singleVideos = isReplaceRun ? singleDriveReplacedScan?.videoFiles : singleDriveMovieVideos;
      if (singleVideos !== undefined) {
        targetScans = [
          {
            drive: {
              storageId: effectiveStorageId,
              provider: input.storageProvider ?? "",
              label: "",
              executor: input.storage,
              directoryIds: result.season.storageDirectoryId ? [result.season.storageDirectoryId] : [],
              seasonDirectoryIds: {},
            },
            movieDirId: result.season.storageDirectoryId || undefined,
            scanOk: true,
            ...(singleDriveReplacedScan ? { allVideosMatched: singleDriveReplacedScan.allVideosMatched } : {}),
            videoFiles: singleVideos,
          },
        ];
      }
    }
    if (targetScans.length === 0) {
      const fallbackStorageId = (multiDriveMovie ? replacedMovieResult?.driveId : undefined) ?? effectiveStorageId;
      const fallbackVideoIds = isReplaceRun ? replacedMovieRawFileIds : [];
      if (input.connectedStorageId && fallbackStorageId !== input.connectedStorageId) {
        const sideRunId = `${input.workflowRun.id}_drv_${fallbackStorageId.slice(-8)}`;
        await input.repository.saveWorkflowRunSnapshot({
          accountId,
          connectedStorageId: fallbackStorageId,
          title: input.title,
          season: await secondarySeason(fallbackStorageId),
          workflowRun: {
            id: sideRunId,
            kind: input.userRequest ? "replace_request" : "movie_init",
            status: "succeeded",
            trackedSeasonId: result.season.id,
            startedAt: finishedAt,
            finishedAt,
            auditEvents: [],
          },
          episodes:
            fallbackVideoIds.length > 0
              ? result.episodes.map((ep) =>
                  ep.obtained ? { ...ep, verifiedFileIds: [...fallbackVideoIds] } : ep,
                )
              : result.episodes,
          resourceSnapshots: [],
          decisions: [],
          transferAttempts: [],
          notifications: [],
        });
      }
      const fallbackCopies: EpisodeCopy[] = obtainedMovie
        .map((ep) => {
          const primaryEp =
            !input.connectedStorageId || fallbackStorageId === input.connectedStorageId
              ? primaryMovieEpisodes.find((item) => item.episodeCode === ep.episodeCode)
              : undefined;
          const fids =
            fallbackVideoIds.length > 0
              ? [...fallbackVideoIds]
              : !isReplaceRun
                ? [...(primaryEp?.verifiedFileIds ?? ep.verifiedFileIds)]
                : [];
          return { ep, fids };
        })
        .filter(({ fids }) => fids.length > 0)
        .map(({ ep, fids }) => ({
          trackedSeasonId: result.season.id,
          episodeCode: ep.episodeCode,
          storageId: fallbackStorageId,
          fileIds: fids,
          sizeBytes: replacedMovieResult?.sizeBytes ?? null,
          quality: null,
          runId: input.workflowRun.id,
          recordedAt: finishedAt,
          bindingSource: "legacy" as const,
        }));
      if (fallbackCopies.length > 0) {
        await input.repository.upsertEpisodeCopies(fallbackCopies);
      }
      return fallbackCopies;
    }
    const existingByKey = await loadExistingCopiesMap(input.repository, result.season.id);
    const copiesToUpsert: EpisodeCopy[] = [];
    const secondaryWrites: Array<Promise<void>> = [];
    for (const scan of targetScans) {
      const { drive, movieDirId, videoFiles, allVideosMatched } = scan;
      const fileIds = videoFiles.map((f) => f.id);
      const inferredQuality =
        fileIds.length > 0 ? resolveCopyQualityFromVideos(videoFiles.map((f) => ({ path: f.name }))) : null;
      const summedVideoBytes = videoFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
      const isReplacedTargetDrive =
        replacedMovieDriveIds.has(drive.storageId) || (!multiDriveMovie && Boolean(replacedMovieResult));
      const sizeBytes =
        (allVideosMatched !== false && summedVideoBytes > 0 ? summedVideoBytes : 0) ||
        (isReplacedTargetDrive && typeof replacedMovieResult?.sizeBytes === "number" && replacedMovieResult.sizeBytes > 0
          ? replacedMovieResult.sizeBytes
          : summedVideoBytes || null);
      if (input.connectedStorageId && drive.storageId !== input.connectedStorageId) {
        const sideRunId = `${input.workflowRun.id}_drv_${drive.storageId.slice(-8)}`;
        const season = await secondarySeason(drive.storageId, movieDirId);
        secondaryWrites.push(
          input.repository.saveWorkflowRunSnapshot({
            accountId,
            connectedStorageId: drive.storageId,
            title: input.title,
            season,
            workflowRun: {
              id: sideRunId,
              kind: input.userRequest ? "replace_request" : "movie_init",
              status: "succeeded",
              trackedSeasonId: result.season.id,
              startedAt: finishedAt,
              finishedAt,
              auditEvents: [],
            },
            episodes:
              fileIds.length > 0
                ? result.episodes.map((ep) => (ep.obtained ? { ...ep, verifiedFileIds: fileIds } : ep))
                : result.episodes,
            resourceSnapshots: [],
            decisions: [],
            transferAttempts: [],
            notifications: [],
          }),
        );
      }
      for (const ep of obtainedMovie) {
        const primaryEp =
          !input.connectedStorageId || drive.storageId === input.connectedStorageId
            ? primaryMovieEpisodes.find((item) => item.episodeCode === ep.episodeCode)
            : undefined;
        const effectiveFileIds =
          fileIds.length > 0
            ? fileIds
            : !isReplaceRun
              ? [...(primaryEp?.verifiedFileIds ?? ep.verifiedFileIds)]
              : [];
        if (effectiveFileIds.length === 0) continue;
        const existing = existingByKey.get(episodeCopyLookupKey(drive.storageId, ep.episodeCode));
        copiesToUpsert.push({
          trackedSeasonId: result.season.id,
          episodeCode: ep.episodeCode,
          storageId: drive.storageId,
          fileIds: effectiveFileIds,
          sizeBytes,
          quality: resolveUpsertQuality(existing, effectiveFileIds, inferredQuality),
          runId: input.workflowRun.id,
          recordedAt: finishedAt,
          bindingSource: "legacy",
        });
      }
    }
    await Promise.all(secondaryWrites);
    if (copiesToUpsert.length > 0) {
      await input.repository.upsertEpisodeCopies(copiesToUpsert);
    }
    return copiesToUpsert;
  };
  const persistedMovieCopies = await persistSecondaryMovieAndCopies();
  const expectedMovieObtained =
    input.repository.upsertEpisodeCopies &&
    effectiveStorageId &&
    (!isReplaceRun || replacedMovieDriveIds.size > 0 || Boolean(replacedMovieResult))
      ? obtainedMovie.map((ep) => ep.episodeCode)
      : undefined;
  const unindexedMovieCodes = findUnindexedEpisodeCodes(persistedMovieCopies, expectedMovieObtained);
  const finalMovieNotifications =
    unindexedMovieCodes.length > 0
      ? movieNotifications.map((n) => {
          if (!n.report) return n;
          const nextReport = { ...n.report, unindexedEpisodes: unindexedMovieCodes };
          return { ...n, report: nextReport, body: formatReportPushText(nextReport) };
        })
      : movieNotifications;
  const held = await saveRunRecord({ ...input, now }, result.status, finalMovieNotifications, (run, notifications) => ({
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.connectedStorageId !== undefined ? { connectedStorageId: input.connectedStorageId } : {}),
    title: input.title,
    season: primaryMovieSeason,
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
    notifications: withDriveIntent(notifications, input.workflowRun),
  }));
  return { ...result, ...held };
}
