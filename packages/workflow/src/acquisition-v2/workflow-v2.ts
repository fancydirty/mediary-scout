import type { AgentMemoryStore } from "../agent-memory.js";
import type { LanguageModel } from "ai";
import type { AcquisitionDriveContext, MetadataProvider, ResourceProvider, StorageExecutor } from "../ports.js";
import type { VerifiedMediaContext } from "../connector-protocol.js";
import type { AuditEvent, VerifiedFile } from "../domain.js";
import {
  bindRecoveryDirectories,
  ensureSeasonAcquisitionDirectories,
  stagingCleanupUnverifiedAuditEvent,
  stagingKeptAuditEvent,
  stagingLeakAuditEvent,
  withStagingCleanup,
  type StagingCleanupUnverified,
  type StagingKeptUnmoved,
  type StagingLeak,
  type StagingRecoveryDirectories,
  type AcquisitionDirectories,
} from "./directory-lifecycle.js";
import type { DeadLinkStore } from "./dead-links.js";
import { clearCachedLandedVideos, readLandedVideos, summarizeLandedSize } from "./landed-size.js";
import type { AgentToolEvent } from "./activity.js";
import { runAcquisitionV2, type AcquisitionV2Outcome, type RunAcquisitionV2Request, type RunAcquisitionV2Result } from "./orchestrator.js";
import type { JevJudge } from "../jev-judge.js";
import type { LocalSubtitleLandingPort } from "../local-subtitles.js";
import type { SubtitleProviderConfig } from "../multi-subtitle-provider.js";
import { syncSeasonNeed, type SeasonSyncInput } from "./sync-need.js";
import type { SearchProfile } from "./search-profile.js";

/**
 * Phase 7c — the outer workflow orchestration (TV/anime). It is the same
 * resource-sync shape for every situation (init / ongoing / patrol): ensure the
 * directory tree (verify-or-create), sync the need (应有 vs 实有 → cross-season
 * missing), run the strong agent over the sandbox if anything is missing, then
 * reconcile by re-reading storage. Returns facts; persistence/notification is the
 * caller's (runner's) job. No live side effects beyond the injected executor.
 */
export type V2WorkflowSeason = SeasonSyncInput;

export interface RunAcquisitionV2WorkflowRequest {
  provider: ResourceProvider;
  executor: StorageExecutor;
  model: LanguageModel;
  workflowRunId: string;
  title: { name: string; originalTitle?: string; year: number; aliases: string[]; tmdbId: number };
  mediaContext?: VerifiedMediaContext;
  mediaType?: "tv" | "anime";
  metadataProvider?: MetadataProvider;
  /** Library category parent (Movies/TV/Anime), chosen by title.type upstream. */
  categoryParentId: string;
  seasons: V2WorkflowSeason[];
  qualityPreference: string;
  /** 实有 = the DB obtained marks for this title (the agent's prior markObtained).
   *  Empty for a first acquisition; the type-3 patrol passes the DB's obtained
   *  episode codes so the need = aired − 实有 (NOT a 115 scan). */
  priorObtained?: string[];
  searchBudget?: number;
  maxSteps?: number;
  preferredLanguage?: string;
  /** TMDB origin_country of the title — when it includes CN the TV/anime prompt skips
   *  the 中文 subtitle floor (国产剧/动漫 natively Chinese-spoken). */
  originCountries?: string[];
  searchHints?: string;
  qualityGuidance?: string;
  selectionPreference?: string;
  /** The task's fine-grained search profile — enables the anime taboo-keyword
   *  validator (warnings only, never blocking). 病2b。 */
  searchProfile?: SearchProfile;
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
  /** A replace_request run (see orchestrator.userRequest). Its episodes join the
   *  agent's need, and the run goes ahead even when nothing is missing. */
  userRequest?: RunAcquisitionV2Request["userRequest"];
  /** See orchestrator.protectExisting. */
  protectExisting?: RunAcquisitionV2Request["protectExisting"];
  /** See orchestrator.rejectedLookup. */
  rejectedLookup?: RunAcquisitionV2Request["rejectedLookup"];
  /** See orchestrator.linkHistory. */
  linkHistory?: RunAcquisitionV2Request["linkHistory"];
  /** Leftover staging. The orphan dir is the staging handle; season dirs are resolved
   *  under `showDirectoryId`. The agent runs even when the DB already says complete. */
  stagingRecovery?: StagingRecoveryDirectories;
  /** Web-reference tools (alternate titles, fan-season ↔ TMDB episode mapping). */
  titleResearch?: { web: { llmBaseURL?: string; llmApiKey?: string; timeoutMs?: number; limit?: number } };
  /** Ordered active drives for this account in unified multi-drive mode. */
  drives?: AcquisitionDriveContext[];
  onProgress?: (event: AgentToolEvent) => void;
}

export interface RunAcquisitionV2WorkflowResult {
  directories: AcquisitionDirectories;
  /** The missing set computed before the agent ran. */
  missingBefore: string[];
  outcome: AcquisitionV2Outcome;
  episodeBindings?: import("../episode-binding.js").VerifiedEpisodeBinding[];
  agentText: string;
  /** Re-synced from real storage after the agent: what is still missing / obtained. */
  stillMissing: string[];
  obtained: string[];
  providerAhead: string[];
  /** Real landed video files across the season dirs (best-effort, post-run); fuels
   *  the notification's true per-episode size. Absent when the read failed/empty. */
  landedFileCount?: number;
  landedBytes?: number;
  landedVideosByDir?: Record<string, VerifiedFile[]>;
  /** Real size of ONLY the newly obtained files in this run (subset of landed). */
  newlyLandedFileCount?: number;
  newlyLandedBytes?: number;
  auditEvents: AuditEvent[];
  /** Drives on which season target directories were materialized during this run. */
  touchedTargetDrives?: RunAcquisitionV2Result["touchedTargetDrives"];
  /** Present only on a replace_request run (see orchestrator). */
  replacement?: RunAcquisitionV2Result["replacement"];
}

const EMPTY_OUTCOME: AcquisitionV2Outcome = { resourceSnapshots: [], decisions: [], transferAttempts: [] };

async function resolveAcquisitionDirectories(
  request: RunAcquisitionV2WorkflowRequest,
  multiDrive: boolean,
): Promise<AcquisitionDirectories> {
  if (request.stagingRecovery) {
    return bindRecoveryDirectories({
      ...request.stagingRecovery,
      executor: request.executor,
      seasons: request.seasons.map((season) => season.seasonNumber),
    });
  }
  if (multiDrive) {
    return {
      showDirectoryId: "",
      seasonDirectoryIds: Object.fromEntries(request.seasons.map((s) => [s.seasonNumber, ""])),
      stagingDirectoryId: "",
    };
  }
  return ensureSeasonAcquisitionDirectories({
    executor: request.executor,
    categoryParentId: request.categoryParentId,
    showName: request.title.name,
    year: request.title.year,
    tmdbId: request.title.tmdbId,
    seasons: request.seasons.map((season) => season.seasonNumber),
    workflowRunId: request.workflowRunId,
  });
}

export async function runAcquisitionV2Workflow(
  request: RunAcquisitionV2WorkflowRequest,
): Promise<RunAcquisitionV2WorkflowResult> {
  const multiDrive = Boolean(!request.stagingRecovery && request.drives && request.drives.length > 0);
  clearCachedLandedVideos(request.executor);
  for (const drive of request.drives ?? []) {
    clearCachedLandedVideos(drive.storage);
  }
  const directories = await resolveAcquisitionDirectories(request, multiDrive);

  // Harness-level leak guard: whatever the agent does (covers, fails, or
  // reportNoCoverage), the run's staging dir is discarded when this returns or
  // throws — the 斗破苍穹 335-file leak fix. The agent keeps its own discardStaging
  // (and normally calls it); this is the deterministic backstop.
  // The cleanup reads the show dir back afterwards: a delete the provider quietly
  // ignored (123 file/trash + string FileId, 2026-09-20) must surface as a
  // `staging_leaked` audit event instead of vanishing behind {removed:true}.
  const leaks: StagingLeak[] = [];
  const unverified: StagingCleanupUnverified[] = [];
  const kept: StagingKeptUnmoved[] = [];
  // Assigned inside runAcquisitionV2 the moment the sandbox exists, so a throw
  // from the agent loop still lets this finally see files whose move failed.
  const unmovedStaging: { read: (() => string[]) | null } = { read: null };
  const terminalCleanup: { read: (() => boolean) | null } = { read: null };
  const runBody = async (): Promise<RunAcquisitionV2WorkflowResult> => {
  const seasonsForSync = request.seasons;
  const priorObtained = request.priorObtained ?? [];

  // 7b — sync the need from the DB marks (应有 − 实有). No 115 scan, no parser.
  const before = syncSeasonNeed({ seasons: seasonsForSync, obtained: priorObtained });
  // A user request runs the agent even on a complete library: the episodes to
  // replace are obtained (the old file is there), so they are never "missing".
  // A leftover may be the only copy of an episode the DB already calls obtained.
  if (before.missing.length === 0 && !request.userRequest && !request.stagingRecovery) {
    // Already current — no agent run, no side effects (the type-3 no-op path).
    return {
      directories,
      missingBefore: [],
      outcome: EMPTY_OUTCOME,
      agentText: "",
      stillMissing: [],
      obtained: before.obtained,
      providerAhead: before.providerAhead,
      auditEvents: [],
    };
  }

  // Run the strong TV/anime agent over the sandbox.
  const v2 = await runAcquisitionV2({
    provider: request.provider,
    ...(request.mediaContext ? { mediaContext: request.mediaContext } : {}),
    ...(request.mediaType ? { mediaType: request.mediaType } : {}),
    ...(request.metadataProvider ? { metadataProvider: request.metadataProvider } : {}),
    executor: request.executor,
    model: request.model,
    workflowRunId: request.workflowRunId,
    target: {
      kind: "tv",
      title: request.title.name,
      ...(request.title.originalTitle ? { originalTitle: request.title.originalTitle } : {}),
      aliases: request.title.aliases,
      year: request.title.year,
      seasons: request.seasons.map((season) => season.seasonNumber),
      // Only the truly missing ones: episodes to replace join the need inside the
      // orchestrator and are described separately in the USER REQUESTS block.
      missingEpisodes: before.missing,
      qualityPreference: request.qualityPreference,
      ...(request.title.tmdbId ? { tmdbId: request.title.tmdbId } : {}),
    },
    stagingDirectoryId: directories.stagingDirectoryId,
    targetSeasonDirectoryIds: directories.seasonDirectoryIds,
    ...(request.searchBudget === undefined ? {} : { searchBudget: request.searchBudget }),
    ...(request.maxSteps === undefined ? {} : { maxSteps: request.maxSteps }),
    ...(request.preferredLanguage === undefined ? {} : { preferredLanguage: request.preferredLanguage }),
    ...(request.originCountries === undefined ? {} : { originCountries: request.originCountries }),
    ...(request.searchHints === undefined ? {} : { searchHints: request.searchHints }),
    ...(request.qualityGuidance === undefined ? {} : { qualityGuidance: request.qualityGuidance }),
    ...(request.selectionPreference === undefined ? {} : { selectionPreference: request.selectionPreference }),
    ...(request.searchProfile === undefined ? {} : { searchProfile: request.searchProfile }),
    ...(request.storageProvider === undefined ? {} : { storageProvider: request.storageProvider }),
    ...(request.assrtToken === undefined ? {} : { assrtToken: request.assrtToken }),
    ...(request.subtitleConfig === undefined ? {} : { subtitleConfig: request.subtitleConfig }),
    ...(request.localSubtitlePort === undefined ? {} : { localSubtitlePort: request.localSubtitlePort }),
    ...(request.jevJudge === undefined ? {} : { jevJudge: request.jevJudge }),
    ...(request.deadLinkStore ? { deadLinkStore: request.deadLinkStore } : {}),
    ...(request.repairBlocked && { repairBlocked: request.repairBlocked }),
    ...(request.memory ? { memory: request.memory } : {}),
    ...(request.userRequest ? { userRequest: request.userRequest } : {}),
    ...(request.stagingRecovery
      ? { stagingRecovery: true as const, protectExisting: { episodes: "unknown" as const } }
      : request.protectExisting
        ? { protectExisting: request.protectExisting }
        : {}),
    ...(request.rejectedLookup ? { rejectedLookup: request.rejectedLookup } : {}),
    ...(request.linkHistory ? { linkHistory: request.linkHistory } : {}),
    ...(request.titleResearch === undefined ? {} : { titleResearch: request.titleResearch }),
    ...(request.drives === undefined ? {} : { drives: request.drives }),
    ...(request.onProgress ? { onProgress: request.onProgress } : {}),
    unmovedStaging,
    ...(request.stagingRecovery ? { terminalCleanup } : {}),
  });

  // Reconcile from the AGENT'S coverage (its markObtained), NOT a 115 re-scan:
  // 实有 after = prior DB marks ∪ what the agent marked this run (§1.13/§7b).
  // An episode the user asked to replace is in priorObtained, so it stays obtained
  // whether or not the replacement landed. The agent's side carries such an episode
  // only once it was reported replaced (sandbox finish): one declared file-less and
  // reported not_found never becomes obtained on a bare mark.
  const after = syncSeasonNeed({
    seasons: seasonsForSync,
    obtained: [...priorObtained, ...v2.coverage.obtained],
  });

  // Best-effort real landed size for the notification (true per-episode bytes,
  // not a claimed quality). Reads AFTER the acquisition succeeded; on the heavy
  // run where the 115 call budget is spent this returns undefined rather than
  // throwing, so the size is simply omitted — never failing a good run.
  // A replace run skips it (like the movie path): its season dirs hold the old
  // AND the new copies, and the replace notification drops the size anyway.
  if (multiDrive && v2.touchedTargetDrives && v2.touchedTargetDrives.length > 0) {
    const firstTouched = v2.touchedTargetDrives[0]!;
    if (firstTouched.showDirectoryId) {
      directories.showDirectoryId = firstTouched.showDirectoryId;
    }
    for (const touched of v2.touchedTargetDrives) {
      for (const [seasonNum, dirId] of Object.entries(touched.seasonDirectoryIds)) {
        const sn = Number(seasonNum);
        if (!directories.seasonDirectoryIds[sn] && dirId) {
          directories.seasonDirectoryIds[sn] = dirId;
        }
      }
    }
  }

  let landed: { fileCount: number; totalBytes: number; newlyFileCount?: number; newlyBytes?: number } | undefined;
  let landedVideosByDir: Record<string, VerifiedFile[]> | undefined;
  if (!request.userRequest) {
    const afterMissingSet = new Set(after.missing);
    const newlyObtainedCodes = before.missing.filter((code) => !afterMissingSet.has(code));
    const newlyObtainedSet = new Set(newlyObtainedCodes);
    const newlyFileIds = v2.outcome.transferAttempts.flatMap((attempt) => attempt.materializedFileIds);
    const newlyMatch =
      newlyObtainedCodes.length > 0 || newlyFileIds.length > 0
        ? { episodeCodes: newlyObtainedCodes, fileIds: newlyFileIds }
        : undefined;
    const boundCodeSet = new Set(v2.coverage.bindings.map((b) => b.code));
    const allObtainedBound =
      v2.coverage.obtained.length > 0 && v2.coverage.obtained.every((code) => boundCodeSet.has(code));
    if (allObtainedBound) {
      const uniqueVideos = new Map<string, number>();
      const newlyVideos = new Map<string, number>();
      for (const b of v2.coverage.bindings) {
        const isNewly = newlyObtainedSet.has(b.code);
        for (const f of b.files) {
          if (f.role === "video") {
            uniqueVideos.set(f.fileId, f.sizeBytes);
            if (isNewly) newlyVideos.set(f.fileId, f.sizeBytes);
          }
        }
      }
      if (uniqueVideos.size > 0) {
        let totalBytes = 0;
        for (const sz of uniqueVideos.values()) totalBytes += sz;
        let newlyBytes = 0;
        for (const sz of newlyVideos.values()) newlyBytes += sz;
        landed = {
          fileCount: uniqueVideos.size,
          totalBytes,
          ...(newlyVideos.size > 0 && newlyBytes > 0 ? { newlyFileCount: newlyVideos.size, newlyBytes } : {}),
        };
      }
    } else if (!multiDrive) {
      const scan = await readLandedVideos(request.executor, Object.values(directories.seasonDirectoryIds));
      if (scan) {
        landedVideosByDir = scan.filesByDir;
        landed = summarizeLandedSize(scan, newlyMatch);
      }
    } else if (v2.touchedTargetDrives && v2.touchedTargetDrives.length > 0) {
      const parts = await Promise.all(
        v2.touchedTargetDrives.map((touched) => readLandedVideos(touched.executor, touched.directoryIds)),
      );
      let totalFiles = 0;
      let totalBytes = 0;
      let newlyFiles = 0;
      let newlyBytes = 0;
      const mergedByDir: Record<string, VerifiedFile[]> = {};
      for (const part of parts) {
        if (part) {
          totalFiles += part.fileCount;
          totalBytes += part.totalBytes;
          Object.assign(mergedByDir, part.filesByDir);
          const partSummary = summarizeLandedSize(part, newlyMatch);
          if (partSummary?.newlyFileCount && partSummary.newlyBytes) {
            newlyFiles += partSummary.newlyFileCount;
            newlyBytes += partSummary.newlyBytes;
          }
        }
      }
      landedVideosByDir = mergedByDir;
      if (totalFiles > 0) {
        landed = {
          fileCount: totalFiles,
          totalBytes,
          ...(newlyFiles > 0 && newlyBytes > 0 ? { newlyFileCount: newlyFiles, newlyBytes } : {}),
        };
      }
    }
  }

  return {
    directories,
    missingBefore: before.missing,
    outcome: v2.outcome,
    episodeBindings: v2.coverage.bindings,
    agentText: v2.text,
    stillMissing: after.missing,
    obtained: after.obtained,
    providerAhead: after.providerAhead,
    auditEvents: v2.auditEvents,
    ...(v2.touchedTargetDrives ? { touchedTargetDrives: v2.touchedTargetDrives } : {}),
    ...(landed
      ? {
          landedFileCount: landed.fileCount,
          landedBytes: landed.totalBytes,
          ...(landed.newlyFileCount && landed.newlyBytes
            ? { newlyLandedFileCount: landed.newlyFileCount, newlyLandedBytes: landed.newlyBytes }
            : {}),
        }
      : {}),
    ...(landedVideosByDir ? { landedVideosByDir } : {}),
    ...(v2.replacement ? { replacement: v2.replacement } : {}),
  };
  };

  // In multi-drive mode, MultiDriveStorageV2 runs its own per-drive staging cleanup
  // inside runAcquisitionV2's finally block.
  const result = multiDrive
    ? await runBody()
    : await withStagingCleanup(
        {
          executor: request.executor,
          stagingDirectoryId: directories.stagingDirectoryId,
          parentDirectoryId: directories.showDirectoryId,
          onLeak: (leak) => leaks.push(leak),
          onCleanupUnverified: (event) => unverified.push(event),
          keep: () => {
            const fileCount = unmovedStaging.read?.().length ?? 0;
            return fileCount > 0 ? { fileCount } : null;
          },
          // The adopted leftover can be the only copy. A throw must not delete it,
          // and a normal exit deletes it only after discardStaging. finish does not.
          ...(request.stagingRecovery
            ? { preserveOnThrow: true, discardOnNormalReturn: () => terminalCleanup.read?.() ?? false }
            : {}),
          onKept: (event) => kept.push(event),
        },
        runBody,
      );
  const stagingEvents = [
    ...leaks.map((leak) => stagingLeakAuditEvent(leak)),
    ...unverified.map((event) => stagingCleanupUnverifiedAuditEvent(event)),
    ...kept.map((event) => stagingKeptAuditEvent(event)),
  ];
  if (stagingEvents.length === 0) {
    return result;
  }
  return {
    ...result,
    auditEvents: [...result.auditEvents, ...stagingEvents],
  };
}
