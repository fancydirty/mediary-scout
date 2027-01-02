import type { AgentMemoryStore } from "./agent-memory.js";
import type { LanguageModel } from "ai";
import {
  createEpisodeStates,
  movieAnchorSeason,
  type AgentDecision,
  type AuditEvent,
  type EpisodeState,
  type MediaTitle,
  type MovieWorkflowResult,
  type NotificationEvent,
  type ResourceSnapshot,
  type TrackedSeason,
  type TransferAttempt,
  type VerifiedFile,
  type WorkflowStatus,
} from "./domain.js";
import { buildMovieReport, buildReplacementReport, emptyRunOutcome, formatReportPushText } from "./notification-report.js";
import { classifyTransferBlock } from "./acquisition-v2/transfer-block.js";
import { classifySearchSourceFault } from "./acquisition-v2/search-source-fault.js";
import type { AcquisitionDriveContext, MetadataProvider, ResourceProvider, StorageExecutor } from "./ports.js";
import type { VerifiedMediaContext } from "./connector-protocol.js";
import type { DeadLinkStore } from "./acquisition-v2/dead-links.js";
import { clearCachedLandedVideos, readLandedVideos, type LandedSize } from "./acquisition-v2/landed-size.js";
import type { AgentToolEvent } from "./acquisition-v2/activity.js";
import { runAcquisitionV2, type RunAcquisitionV2Request, type RunAcquisitionV2Result } from "./acquisition-v2/orchestrator.js";
import type { JevJudge } from "./jev-judge.js";
import type { LocalSubtitleLandingPort } from "./local-subtitles.js";
import type { SubtitleProviderConfig } from "./multi-subtitle-provider.js";
import { getQualityGuidance, getSearchRecipe } from "./acquisition-v2/search-profile.js";
import { cleanSelectionPreferenceForPrompt, appliedSelectionPreference } from "./selection-preference.js";
import { ensureMediaLibraryDirectory } from "./media-library-folder.js";

function defaultNowIso(): string {
  return new Date().toISOString();
}

/**
 * Phase 7d — movie acquisition on the V2 engine. Same effect as the old
 * runMovieAcquisition (verify-or-create Movies/Title (Year), agent confirms the
 * one film and transfers it, mark, clean staging) but the semantic loop is the
 * strong movie task agent inside the sandbox. Produces the existing
 * MovieWorkflowResult so runner/web/UI are unchanged.
 */
export interface RunMovieAcquisitionV2Request {
  title: MediaTitle;
  resourceProvider: ResourceProvider;
  mediaContext?: VerifiedMediaContext;
  metadataProvider?: MetadataProvider;
  storage: StorageExecutor;
  model: LanguageModel;
  workflowRunId: string;
  moviesParentDirectoryId: string;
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
  /** Local persistent-volume subtitle landing port (shared across all 6 drives). */
  localSubtitlePort?: LocalSubtitleLandingPort;
  /** Optional Jev candidate prefilter (see orchestrator.jevJudge). */
  jevJudge?: JevJudge;
  deadLinkStore?: DeadLinkStore;
  repairBlocked?: ReadonlySet<string>;
  /** Agent memory (see orchestrator.memory). */
  memory?: { store: AgentMemoryStore; accountId: string; drive?: string };
  /** A replace_request run (see orchestrator.userRequest; requestedEpisodes ["MOVIE"]). */
  userRequest?: RunAcquisitionV2Request["userRequest"];
  /** Replace runs: the film was obtained before the run (its old file is there), so
   *  it stays obtained whether or not a replacement landed. Default false. */
  priorObtained?: boolean;
  /** See orchestrator.protectExisting (episodes ["MOVIE"] when the film has a kept replacement). */
  protectExisting?: RunAcquisitionV2Request["protectExisting"];
  /** See orchestrator.rejectedLookup. */
  rejectedLookup?: RunAcquisitionV2Request["rejectedLookup"];
  /** See orchestrator.linkHistory. */
  linkHistory?: RunAcquisitionV2Request["linkHistory"];
  /** Web-reference tools (alternate titles for a film). */
  titleResearch?: RunAcquisitionV2Request["titleResearch"];
  /** Ordered active drives for this account in unified multi-drive mode. */
  drives?: AcquisitionDriveContext[];
  onProgress?: (event: AgentToolEvent) => void;
  now?: () => string;
}

/** The movie result plus the replace outcome of a replace_request run. */
export type MovieAcquisitionV2Result = MovieWorkflowResult & {
  episodeBindings?: import("./episode-binding.js").VerifiedEpisodeBinding[];
  replacement?: RunAcquisitionV2Result["replacement"];
  touchedTargetDrives?: RunAcquisitionV2Result["touchedTargetDrives"];
  landedVideoFiles?: VerifiedFile[];
};

export async function runMovieAcquisitionV2(
  request: RunMovieAcquisitionV2Request,
): Promise<MovieAcquisitionV2Result> {
  const now = request.now ?? defaultNowIso;
  const multiDrive = Boolean(request.drives && request.drives.length > 0);
  clearCachedLandedVideos(request.storage);
  for (const drive of request.drives ?? []) {
    clearCachedLandedVideos(drive.storage);
  }

  // verify-or-create Movies/Title (Year) {tmdb-N} (legacy Title (Year) reused).
  // For a movie this dir IS the staging, the flatten target, and the final
  // location — there is NO separate staging (§5): transfer lands here, the
  // wrapper is flattened in place, mark. So stagingDirectoryId ===
  // targetMovieDirectoryId === the movie dir.
  // In multi-drive mode, MultiDriveStorageV2 creates the movie directory lazily
  // on whichever drive actually receives the transfer.
  const movieDirectoryId = multiDrive
    ? ""
    : await ensureMediaLibraryDirectory({
        executor: request.storage,
        parentId: request.moviesParentDirectoryId,
        title: request.title.title,
        year: request.title.year ?? "—",
        tmdbId: request.title.tmdbId,
      });

  const cleanSelectionPref = cleanSelectionPreferenceForPrompt(request.selectionPreference);
  const movieQualityGuidance = getQualityGuidance("movie", request.qualityPreference);

  const v2 = await runAcquisitionV2({
    provider: request.resourceProvider,
    ...(request.mediaContext ? { mediaContext: request.mediaContext } : {}),
    ...(request.metadataProvider ? { metadataProvider: request.metadataProvider } : {}),
    executor: request.storage,
    model: request.model,
    workflowRunId: request.workflowRunId,
    target: {
      kind: "movie",
      title: request.title.title,
      ...(request.title.originalTitle ? { originalTitle: request.title.originalTitle } : {}),
      aliases: request.title.aliases,
      year: request.title.year ?? 0,
      qualityPreference: "4K",
      tmdbId: request.title.tmdbId,
    },
    stagingDirectoryId: movieDirectoryId,
    targetMovieDirectoryId: movieDirectoryId,
    searchHints: getSearchRecipe("movie"), // movie search is origin-independent
    searchProfile: "movie",
    ...(cleanSelectionPref === "" ? {} : { selectionPreference: cleanSelectionPref }),
    ...(movieQualityGuidance === "" ? {} : { qualityGuidance: movieQualityGuidance }),
    ...(request.searchBudget === undefined ? {} : { searchBudget: request.searchBudget }),
    ...(request.maxSteps === undefined ? {} : { maxSteps: request.maxSteps }),
    ...(request.preferredLanguage === undefined ? {} : { preferredLanguage: request.preferredLanguage }),
    // 国产片(CN origin)→ 电影 prompt 跳过中文字幕 floor(原生中文对白,无中字可寻)。
    ...(request.title.originCountries === undefined ? {} : { originCountries: request.title.originCountries }),
    ...(request.storageProvider === undefined ? {} : { storageProvider: request.storageProvider }),
    ...(request.assrtToken === undefined ? {} : { assrtToken: request.assrtToken }),
    ...(request.subtitleConfig === undefined ? {} : { subtitleConfig: request.subtitleConfig }),
    ...(request.localSubtitlePort === undefined ? {} : { localSubtitlePort: request.localSubtitlePort }),
    ...(request.jevJudge === undefined ? {} : { jevJudge: request.jevJudge }),
    ...(request.deadLinkStore ? { deadLinkStore: request.deadLinkStore } : {}),
    ...(request.repairBlocked && { repairBlocked: request.repairBlocked }),
    ...(request.memory ? { memory: request.memory } : {}),
    ...(request.userRequest ? { userRequest: request.userRequest } : {}),
    ...(request.protectExisting ? { protectExisting: request.protectExisting } : {}),
    ...(request.rejectedLookup ? { rejectedLookup: request.rejectedLookup } : {}),
    ...(request.linkHistory ? { linkHistory: request.linkHistory } : {}),
    ...(request.titleResearch === undefined ? {} : { titleResearch: request.titleResearch }),
    ...(request.drives === undefined ? {} : { drives: request.drives }),
    ...(request.onProgress ? { onProgress: request.onProgress } : {}),
  });

  // Truth = the AGENT'S coverage (its markObtained), NOT a mechanical file scan
  // (§1.13/§7b). The agent looked at the real files and declared coverage; the
  // workflow records that, it does not re-derive obtained by counting files.
  // A replace run never un-obtains the film: the old file stays in the directory
  // whether or not a replacement landed (spec §4.5). One that was never obtained
  // is obtained only by what landed now.
  let obtained = v2.coverage.coverageMet || (request.userRequest !== undefined && request.priorObtained === true);

  // Real landed volume for the push (best-effort; never fails the run). The
  // movie dir IS the staging+final location, so its video file(s) are the film.
  // Not on a replace run: the dir holds the old AND the new film (double count).
  // Also acts as a workflow-level hard guard against 0-video fake `obtained` (#381 / #342-B).
  const firstTouchedMovieDrive = v2.touchedTargetDrives?.[0];
  const resolvedMovieDirectoryId =
    firstTouchedMovieDrive?.directoryIds[0] ?? movieDirectoryId;
  let landed: { fileCount: number; totalBytes: number } | undefined;
  let landedVideoFiles: VerifiedFile[] | undefined;
  if (obtained && !request.userRequest) {
    const movieBinding = v2.coverage.bindings.find((b) => b.code === "MOVIE");
    const boundVideos = movieBinding?.files.filter((f) => f.role === "video") ?? [];
    if (boundVideos.length > 0) {
      landed = {
        fileCount: boundVideos.length,
        totalBytes: boundVideos.reduce((sum, f) => sum + f.sizeBytes, 0),
      };
    } else if (v2.touchedTargetDrives && v2.touchedTargetDrives.length > 0) {
      const scans = await Promise.all(
        v2.touchedTargetDrives.map((drive) => readLandedVideos(drive.executor, drive.directoryIds)),
      );
      let totalFiles = 0;
      let totalBytes = 0;
      for (const scan of scans) {
        if (scan && scan.fileCount > 0) {
          totalFiles += scan.fileCount;
          totalBytes += scan.totalBytes;
        }
      }
      if (totalFiles > 0) {
        landed = { fileCount: totalFiles, totalBytes };
        if (v2.touchedTargetDrives.length === 1 && scans[0]) {
          landedVideoFiles = Object.values(scans[0].filesByDir).flat();
        }
      } else if (scans.every((scan) => scan !== undefined && scan.fileCount === 0)) {
        obtained = false;
      }
    } else if (!multiDrive) {
      const scan = await readLandedVideos(request.storage, [movieDirectoryId]);
      if (scan) {
        if (scan.fileCount === 0) {
          obtained = false;
        } else {
          landed = { fileCount: scan.fileCount, totalBytes: scan.totalBytes };
          landedVideoFiles = Object.values(scan.filesByDir).flat();
        }
      }
    } else {
      obtained = false;
    }
  }

  const result = buildResult({
    request,
    movieDirectoryId: resolvedMovieDirectoryId,
    obtained,
    status: obtained ? "succeeded" : "no_coverage",
    kind: obtained ? "movie_init" : "no_coverage",
    snapshots: v2.outcome.resourceSnapshots,
    attempts: v2.outcome.transferAttempts,
    decisions: v2.outcome.decisions,
    auditEvents: v2.auditEvents,
    // 中文字幕软兜底: the agent landed a raw match with no confirmed 中字 → flag it.
    subtitleFallback: obtained && v2.coverage.subtitleFallback,
    ...(landed ? { landed } : {}),
    ...(v2.replacement ? { replacementResults: v2.replacement.results } : {}),
    now,
  });
  return {
    ...result,
    episodeBindings: v2.coverage.bindings,
    ...(v2.replacement ? { replacement: v2.replacement } : {}),
    ...(v2.touchedTargetDrives ? { touchedTargetDrives: v2.touchedTargetDrives } : {}),
    ...(landedVideoFiles ? { landedVideoFiles } : {}),
  };
}

function buildResult(input: {
  request: RunMovieAcquisitionV2Request;
  movieDirectoryId: string;
  obtained: boolean;
  status: WorkflowStatus;
  kind: string;
  snapshots: ResourceSnapshot[];
  attempts: TransferAttempt[];
  decisions: AgentDecision[];
  auditEvents: AuditEvent[];
  /** Landed via the 中文字幕 last-resort fallback (no confirmed 中字) → notification flag. */
  subtitleFallback?: boolean;
  landed?: LandedSize;
  /** A replace_request run: the notification reports the replacement, not "入库". */
  replacementResults?: Array<{ episode: string; outcome: "replaced" | "not_found" }>;
  now: () => string;
}): MovieWorkflowResult {
  const season: TrackedSeason = movieAnchorSeason({
    titleId: input.request.title.id,
    qualityPreference: "4K",
    storageDirectoryId: input.movieDirectoryId,
  });
  const episodes: EpisodeState[] = createEpisodeStates({
    trackedSeasonId: season.id,
    seasonNumber: 1,
    totalEpisodes: 1,
    latestAiredEpisode: 1,
  }).map((episode) => ({ ...episode, obtained: input.obtained }));

  const t = input.request.title;
  const onDemandOnly = input.request.resourceProvider.web?.only === true;
  const sourceFault = classifySearchSourceFault(input.auditEvents);
  const transferBlock = classifyTransferBlock(input.attempts);
  const status = sourceFault?.webSearchIncomplete || (input.status === "no_coverage" && transferBlock?.driveBlocked)
    ? "failed" : input.status;
  const selectionPreference = appliedSelectionPreference(input.auditEvents);
  const meta = {
    posterPath: t.posterPath ?? null,
    tmdbId: t.tmdbId,
    mediaType: t.type,
    year: t.year,
    ...(selectionPreference ? { selectionPreference } : {}),
  };
  if (input.request.userRequest) {
    const report = buildReplacementReport({
      titleName: t.title,
      movie: true,
      onDemandOnly,
      results: input.replacementResults ?? [],
      transferBlockReason: transferBlock?.reason ?? null,
      searchSourceFaultReason: sourceFault?.reason ?? null,
      meta,
    });
    const notification: NotificationEvent = {
      id: `notification_${input.request.workflowRunId}`,
      workflowRunId: input.request.workflowRunId,
      kind:
        report.status === "failed"
          ? "transfer_failed"
          : report.status === "no_coverage"
            ? "no_coverage"
            : report.status === "partial"
              ? "partial"
              : report.status === "airing"
                ? "episodes_restored"
                : "replacement_done",
      title: t.title,
      body: formatReportPushText(report),
      createdAt: input.now(),
      trigger: "user",
      report,
    };
    return {
      // A kept old copy stays obtained even when this replacement failed.
      status: report.status === "failed" && transferBlock ? "failed" : status,
      title: t,
      season,
      episodes,
      resourceSnapshots: input.snapshots,
      transferAttempts: input.attempts,
      decisions: input.decisions,
      notification,
      notifications: [notification],
      auditEvents: input.auditEvents,
    };
  }
  const baseReport = buildMovieReport(
    t.title,
    meta,
    input.landed,
    input.subtitleFallback ?? false,
  );
  // 别甩锅: nothing landed could mean truly no resource (no_coverage), the account
  // was systemically blocked (115 云下载配额不足/登录过期), OR the search source
  // itself was down all run (源挂了 6 天却报「暂未找到资源」的那个真实案例) — say which.
  // 电影与剧集共用 emptyRunOutcome,所以这两条必须同时接,否则电影仍在撒谎。
  const report = input.obtained
    ? baseReport
    : {
        ...baseReport,
        ...emptyRunOutcome(
          transferBlock?.reason ?? null,
          sourceFault?.reason ?? null,
          onDemandOnly,
        ),
      };
  const notification: NotificationEvent = {
    id: `notification_${input.request.workflowRunId}`,
    workflowRunId: input.request.workflowRunId,
    // A systemic transfer block → report.status "failed" → distinct kind so the
    // leading icon + daily-digest don't count it as 暂无资源.
    kind: report.status === "failed" ? "transfer_failed" : input.kind,
    title: input.request.title.title,
    body: formatReportPushText(report),
    createdAt: input.now(),
    trigger: "user",
    report,
  };

  return {
    status,
    title: input.request.title,
    season,
    episodes,
    resourceSnapshots: input.snapshots,
    transferAttempts: input.attempts,
    decisions: input.decisions,
    notification,
    notifications: [notification],
    auditEvents: input.auditEvents,
  };
}
