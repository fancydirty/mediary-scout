import type { LanguageModel } from "ai";
import { runKeyedPool } from "./keyed-pool.js";
import type {
  AcquisitionSeasonScope,
  EpisodeState,
  MediaTitle,
  MediaType,
  NotificationEvent,
  NotificationReport,
  SeasonBroadcastStatus,
  TrackedSeason,
  WorkflowStatus,
} from "./domain.js";
import type { AcquisitionDriveContext, MetadataProvider, ResourceProvider, StorageExecutor } from "./ports.js";
import type { PersistedWorkflowRunSnapshot, QueueClaimOptions, TrackedSeasonState, WorkflowRepository } from "./repository.js";
import {
  AUTO_REQUEUE_BACKOFF_MS,
  AUTO_REQUEUE_MAX,
  claimNextQueuedRun,
  failWorkflowRun,
  isSameRunningReservation,
  requeueWorkflowRunForRetry,
  WorkflowRunReservationLostError,
} from "./repository.js";
import { isTransientAcquisitionError } from "./acquisition-v2/transient-error.js";
import type { JevJudge } from "./jev-judge.js";
import { stagingFailureAuditEvents } from "./acquisition-v2/directory-lifecycle.js";
import { hasTransferAttemptedOnThrow } from "./acquisition-v2/orchestrator.js";
import {
  describeAgentRunError,
  isLlmAuthError,
  isLlmHttpStatusError,
  isLlmModelGoneError,
  isLlmQuotaError,
  isLlmRateLimitError,
  isLlmServerError,
  summarizeErrorForNotification,
} from "./agent-error.js";
import { isFreeLlmPreset } from "./agent-model.js";
import type { TitleResearchOptions } from "./acquisition-v2/title-research.js";
import type { SubtitleProviderConfig } from "./multi-subtitle-provider.js";
import { formatReportPushText } from "./notification-report.js";
import { episodePartsFromCode, isMovieUnreleased } from "./domain.js";
import { airDateParts, broadcastMetadataStatus, isEpisodeAired, todayInShanghai } from "./episode-airing.js";
import {
  runMovieAcquisitionV2AndPersist,
  runCopyRepairAndPersist,
  runSeriesInitializationV2AndPersist,
  runType2InitializationV2AndPersist,
  runType3MonitoringV2AndPersist,
} from "./runner-v2.js";
import { airedThrough, normalizeRealEpisodeTitle, syncSeasonAgainstMetadata } from "./season-sync.js";
import { isTmdbEnrichmentFresh, isTmdbSeriesStatusEnded } from "./tmdb-enrichment.js";
import { isBrandStorageAuthError } from "./storage-auth-error.js";
import { userMessageDrive, type UserMessageScope } from "./user-requests.js";
// Circular with replace-request.ts (it uses this module's claim helpers); both sides
// only call the other's functions at run time, never at module evaluation.
import { queueReplaceRequest, type ReplacementAcquisitionGuard } from "./replace-request.js";

async function maybeFreezeOnBrandAuthError(input: {
  connectedStorageId: string | null | undefined;
  error: unknown;
  onAuthErrorFreeze?: (storageId: string, reason: string) => Promise<void>;
}): Promise<void> {
  const { connectedStorageId, error, onAuthErrorFreeze } = input;
  if (!onAuthErrorFreeze || !connectedStorageId || !isBrandStorageAuthError(error)) {
    return;
  }
  const reason = error instanceof Error ? error.message : String(error);
  try {
    await onAuthErrorFreeze(connectedStorageId, reason);
  } catch (freezeError) {
    console.error(
      `[media-track] onAuthErrorFreeze failed for ${connectedStorageId}: ${String(freezeError)}`,
    );
  }
}

/**
 * Pick the 115 landing parent for a title. Anime lands under its own parent
 * (when configured) so the 动漫 library shelf is a physically separate tree,
 * never intermixed with TV shows; everything else uses the default parent.
 */
export function storageParentForTitle(
  title: { type: MediaType },
  storageParentDirectoryId: string | undefined,
  animeStorageParentDirectoryId: string | undefined,
): string | undefined {
  if (title.type === "anime" && animeStorageParentDirectoryId !== undefined) {
    return animeStorageParentDirectoryId;
  }
  return storageParentDirectoryId;
}

/**
 * Merge the per-account worker context (resolved from the run's owner) over the
 * globally-passed deps.
 *
 * Resolver-authoritative when a resolver is present — the account's OWN answer
 * wins even when empty, so one account can never inherit another's choice:
 * `jevJudge`, `titleResearch`, `selectionPreference`.
 * Otherwise the resolved value wins, else the base falls through (storage,
 * resource provider, model, language, quality, brand, assrt token, memory flag,
 * landing CIDs, drives). No resolver → base unchanged.
 */
export async function resolveWorkerDeps(
  resolve: ResolveAccountWorkerContext | undefined,
  accountId: string,
  connectedStorageId: string | null,
  base: AccountWorkerContext & {
    storage: StorageExecutor;
    resourceProvider: ResourceProvider;
    model: LanguageModel;
  },
): Promise<{
  storage: StorageExecutor;
  resourceProvider: ResourceProvider;
  metadataProvider: MetadataProvider | undefined;
  model: LanguageModel;
  llmConfig: { baseURL?: string; modelId?: string } | undefined;
  preferredLanguage: string | undefined;
  qualityPreference: "high" | "medium" | undefined;
  selectionPreference: string | undefined;
  storageProvider: string | undefined;
  assrtToken: string | undefined;
  subtitleConfig: SubtitleProviderConfig | undefined;
  jevJudge: JevJudge | undefined;
  agentMemory: boolean | undefined;
  titleResearch: TitleResearchOptions | undefined;
  storageParentDirectoryId: string | undefined;
  animeStorageParentDirectoryId: string | undefined;
  moviesParentDirectoryId: string | undefined;
  drives: AcquisitionDriveContext[] | undefined;
}> {
  const ctx = resolve ? await resolve(accountId, connectedStorageId) : {};
  return {
    storage: ctx.storage ?? base.storage,
    resourceProvider: ctx.resourceProvider ?? base.resourceProvider,
    metadataProvider: resolve ? ctx.metadataProvider : base.metadataProvider,
    model: ctx.model ?? base.model,
    // The failure-copy config must describe the model THIS run actually uses.
    // The resolver's model wins only when it discloses its config; a resolver
    // that overrides the model without llmConfig yields undefined → the worker
    // falls back to the AGNOSTIC copy (never guess a config it cannot see).
    llmConfig: ctx.model !== undefined ? ctx.llmConfig : base.llmConfig,
    preferredLanguage: ctx.preferredLanguage ?? base.preferredLanguage,
    qualityPreference: ctx.qualityPreference ?? base.qualityPreference,
    // Per-account: with a resolver, its answer is authoritative so an account that
    // cleared its selection preference does not inherit acct_default's text.
    selectionPreference: resolve ? ctx.selectionPreference : base.selectionPreference,
    storageProvider: ctx.storageProvider ?? base.storageProvider,
    assrtToken: resolve ? ctx.assrtToken : base.assrtToken,
    subtitleConfig: resolve ? ctx.subtitleConfig : base.subtitleConfig,
    // Jev is per-account opt-in: with a resolver, its answer is authoritative even
    // when it has no judge — an account that never configured (or switched off) the
    // prefilter must not inherit a judge that happens to ride in the base deps.
    jevJudge: resolve ? ctx.jevJudge : base.jevJudge,
    agentMemory: ctx.agentMemory ?? base.agentMemory,
    // Web search follows the account's LLM endpoint (DeepSeek's own engine when
    // that is what they configured). With a resolver its answer is authoritative
    // — an account without one must not inherit another account's config.
    titleResearch: resolve ? ctx.titleResearch : base.titleResearch,
    storageParentDirectoryId:
      ctx.storageParentDirectoryId ?? base.storageParentDirectoryId,
    animeStorageParentDirectoryId:
      ctx.animeStorageParentDirectoryId ?? base.animeStorageParentDirectoryId,
    moviesParentDirectoryId:
      ctx.moviesParentDirectoryId ?? base.moviesParentDirectoryId,
    drives: ctx.drives ?? base.drives,
  };
}

/**
 * Refresh a tracked season's aired/total counts from TMDB. Returning null (or
 * throwing) falls back to the stored season and cached episode dates.
 */
export type SeasonMetadataSync = (input: {
  tmdbId: number;
  seasonNumber: number;
  accountId?: string;
}) => Promise<{ latestAiredEpisode: number; totalEpisodes: number; summaryAiredEpisode?: number; broadcastStatus?: SeasonBroadcastStatus;
  airDates?: ReadonlyMap<number, string>; episodeTitles?: ReadonlyMap<number, string> } | null>;

/**
 * §7: per-account worker context. After a run is claimed, the worker resolves the
 * RUN's account credentials (115 cookie via storage, landing CIDs) so a multi-user
 * acquisition transfers to the right person's 网盘. Every field is optional — the
 * resolver overrides only what is per-account (storage + CIDs); model/provider/
 * language fall through to the globally-passed values. No resolver → the function
 * uses its input deps unchanged (single-user / tests).
 */
/** Asked right before a run is claimed or reserved as running. False = start nothing
 *  now (the web process is about to be replaced by an update); queued runs stay
 *  queued. Absent = always allowed. */
export type MayStartRun = () => boolean;

export interface AccountWorkerContext {
  storage?: StorageExecutor;
  resourceProvider?: ResourceProvider;
  metadataProvider?: MetadataProvider;
  model?: LanguageModel;
  /** The config (baseURL/modelId only, never the key) that built `model`.
   *  Used for free-preset failure copy, not retry eligibility. */
  llmConfig?: { baseURL?: string; modelId?: string };
  preferredLanguage?: string;
  qualityPreference?: "high" | "medium";
  selectionPreference?: string;
  /** The run's drive brand ("pan115" | "quark") — selects brand-specific skill. */
  storageProvider?: string;
  /** assrt token (Settings → 字幕来源). Undefined = 字幕流程不触发。 */
  assrtToken?: string;
  /** Multi-source subtitle config (connectors / assrt / SubDL). */
  subtitleConfig?: SubtitleProviderConfig;
  /** Optional Jev candidate prefilter, resolved per account from Settings. */
  jevJudge?: JevJudge;
  /** Agent memory on/off, resolved per account from Settings (absent = on). */
  agentMemory?: boolean;
  /** Web-reference tools, resolved from the account's LLM endpoint. */
  titleResearch?: TitleResearchOptions;
  storageParentDirectoryId?: string;
  animeStorageParentDirectoryId?: string;
  moviesParentDirectoryId?: string;
  /** Ordered active drives for this account in unified multi-drive mode. */
  drives?: AcquisitionDriveContext[];
}

export type ResolveAccountWorkerContext = (
  accountId: string,
  connectedStorageId?: string | null,
) => Promise<AccountWorkerContext>;

export type QueuedType2WorkerResult =
  | {
      status: "idle";
    }
  | {
      status: "ran";
      workflowRunId: string;
      workflowStatus: WorkflowStatus;
    }
  | {
      status: "failed";
      workflowRunId: string;
      errorMessage: string;
    };

function explicitDrive(claimed: PersistedWorkflowRunSnapshot) {
  return !!claimed.connectedStorageId && claimed.workflowRun.auditEvents.some(e => e.data?.pinnedStorageId === claimed.connectedStorageId);
}

function failureReport(
  claimed: PersistedWorkflowRunSnapshot,
  status: "failed" | "retrying",
  lines: string[],
): NotificationReport {
  return {
    titleName: claimed.title.title,
    ...(explicitDrive(claimed) && { intent: "explicit", requestedAt: Date.parse(claimed.workflowRun.startedAt) }),
    ...(claimed.workflowRun.kind === "replace_request" && { intent: "replace", requestedAt: Date.parse(claimed.workflowRun.startedAt) }),
    // A replace_request covers every tracked season of the work and is only recorded
    // on its lowest one (the lock): naming that season would label an S02 request
    // 「第 1 季」. Title-level, like its success report (buildReplacementReport).
    seasonLabel:
      claimed.title.type !== "movie" && claimed.workflowRun.kind !== "replace_request" && claimed.season.seasonNumber
        ? `第 ${claimed.season.seasonNumber} 季`
        : null,
    status,
    lines,
    newlyObtained: [],
    realMissing: [],
    posterPath: claimed.title.posterPath ?? null,
    tmdbId: claimed.title.tmdbId,
    mediaType: claimed.title.type,
    year: claimed.title.year,
  };
}

/** 免费档（isFreeLlmPreset）下 LLM 调用类失败的首行文案。逐字固定（含全角
 *  标点）—— 改动要走设计复核。只在「当前生效配置 == 出厂免费预设 且错误能
 *  明确识别为 LLM 调用失败（限流/鉴权/5xx）」时替换 agnostic 的「获取失败」
 *  首行；自带模型的用户永远看到 agnostic 文案（不点名任何厂商）。 */
export const FREE_LLM_POOL_FAILURE_LINE =
  "AI 模型调用失败：Kilo 公共免费池暂时不可用（限速或服务波动）。可稍后重试；主机用户可在 设置 → 影伴与模型 → 模型中心 换成自己的服务，成员请联系影院主机。";

/** 免费档下「模型下架」（model not found 类）的首行文案。模型没了重试也不会
 *  好，所以它不是 transient（不退避重排）、直接终止并指引用户换模型。 */
export const FREE_LLM_MODEL_GONE_LINE =
  "内置免费模型已失效（Kilo 池变动）。主机用户请到 设置 → 影伴与模型 → 模型中心 换一个模型或换成自己的服务，成员请联系影院主机。";

/**
 * 首行失败标题：免费档 + 可明确识别的 LLM 调用失败 → 点名 Kilo 的可操作文案；
 *  其余一切（自带模型、非 LLM 错误、识别不了的）→ 现有 agnostic 文案。口径
 *  保守：分类器（isLlm*Error）都带非-LLM 上游（网盘品牌/connector/Prowlarr）短路，
 *  网盘错/搜索源错绝不冒充「Kilo 挂了」。auth(401/403) 也归入「池不可用」：
 *  免费预设不带 key，从 Kilo 回 401/403 只能是池侧访问策略变了，agnostic 的
 *  「检查 API Key」指引对没配过 key 的免费档用户是误导。
 */
function failureHeadline(input: {
  error: unknown;
  llmConfig: { baseURL?: string; modelId?: string } | undefined;
}): string | null {
  if (!isFreeLlmPreset(input.llmConfig ?? {})) {
    return null;
  }
  if (isLlmModelGoneError(input.error)) {
    return FREE_LLM_MODEL_GONE_LINE;
  }
  if (
    isLlmQuotaError(input.error) ||
    isLlmRateLimitError(input.error) ||
    isLlmAuthError(input.error) ||
    isLlmServerError(input.error)
  ) {
    return FREE_LLM_POOL_FAILURE_LINE;
  }
  return null;
}

function isTransientForRun(error: unknown): boolean {
  // The HTTP shape check includes rate-limit/server phrases and status codes,
  // excluding drive/search errors anywhere in the cause chain. Auth/model-gone
  // checks belong to the free-preset headline above, not retry eligibility.
  return isTransientAcquisitionError(error, 0, { httpStatusClassified: isLlmHttpStatusError(error) });
}

/**
 * Single failure path for every interactive queued acquisition (type2/series/
 * movie). A TRANSIENT error (network/TLS/socket — see isTransientAcquisitionError)
 * under the retry cap → back to `queued` with backoff (the worker re-claims it
 * after nextAttemptAt) plus a `retrying` notification. Otherwise → terminal
 * `failed` plus a `failed` notification — no longer the old silent `notifications:[]`.
 */
export async function handleWorkflowRunFailure(input: {
  claimed: PersistedWorkflowRunSnapshot;
  error: unknown;
  repository: Pick<WorkflowRepository, "saveWorkflowRunSnapshot">;
  now: () => string;
  /** Freeze the run's connected drive on brand *AuthError (cookie/token dead). */
  onAuthErrorFreeze?: (storageId: string, reason: string) => Promise<void>;
  /** Trigger stamped on the failure/retry notification. Default "user" (individual push).
   *  A patrol-origin replace run passes "scheduled" so its failure joins the daily digest,
   *  matching the success path (stampReplaceNotification). */
  notificationTrigger?: "user" | "scheduled";
  /** Optional causal context stamped on replace_request failure notifications. */
  replaceContext?: NotificationReport["replaceContext"];
  /** The effective config of the model THIS run used. Absent → agnostic failure copy. */
  llmConfig?: { baseURL?: string; modelId?: string };
}): Promise<{ status: "auto_requeued" | "failed"; workflowRunId: string; errorMessage: string }> {
  const { claimed, error, repository } = input;
  const nowIso = input.now();
  const errorMessage = describeAgentRunError(error);
  const priorCount = claimed.workflowRun.autoRequeueCount ?? 0;
  const transient = isTransientForRun(error);
  const willRetry = transient && priorCount < AUTO_REQUEUE_MAX;

  // A staging dir that survived the harness cleanup on this failed body rides on
  // the error (attachStagingLeaks). This handler is the ONLY persist path for a
  // failed/requeued run, so the leak is recorded here or nowhere (Copilot #260 r1).
  const leakEvents = stagingFailureAuditEvents(error);
  const claimedRun =
    leakEvents.length === 0
      ? claimed.workflowRun
      : { ...claimed.workflowRun, auditEvents: [...claimed.workflowRun.auditEvents, ...leakEvents] };

  let report: NotificationReport;
  let workflowRun;
  if (willRetry) {
    workflowRun = requeueWorkflowRunForRetry(claimedRun, errorMessage, nowIso);
    const minutes = Math.round((AUTO_REQUEUE_BACKOFF_MS[priorCount] ?? 0) / 60_000);
    // 把真实报因摘要带进「重试中」通知——以前一律「网络波动」把根因藏了,
    // 用户和我们都得翻日志才知道发生了什么(issue #196)。摘要已脱敏+截断,
    // 不会把 cookie/token 泄进推送渠道;原始错误仍在日志/auditEvents 里。
    report = failureReport(claimed, "retrying", [
      `网络波动 · 第 ${priorCount + 1} 次自动重试,约 ${minutes} 分钟后`,
      `原因:${summarizeErrorForNotification(errorMessage)}`,
    ]);
  } else {
    workflowRun = failWorkflowRun(claimedRun, errorMessage, nowIso);
    // 免费档 + 可明确识别的 LLM 调用失败 → 首行换成点名 Kilo 的指引；其余
    // （含重试耗尽的网络中断）保持 agnostic 现状。
    const headline = failureHeadline({ error, llmConfig: input.llmConfig });
    const retryCause = isLlmHttpStatusError(error) ? "AI 模型调用失败" : "网络中断";
    report = failureReport(claimed, "failed", [
      headline ?? (transient ? `${retryCause},已自动重试 ${priorCount} 次仍失败` : "获取失败"),
      // Pushed verbatim by formatReportPushText, so the same redaction as the retry
      // line; the raw message stays in the run row (failWorkflowRun) for forensics.
      summarizeErrorForNotification(errorMessage),
    ]);
  }
  const finalReport = input.replaceContext
    ? { ...report, replaceContext: input.replaceContext }
    : report;
  const notification: NotificationEvent = {
    id: `notification_${claimed.workflowRun.id}_${willRetry ? `retry${priorCount + 1}` : "failed"}`,
    workflowRunId: claimed.workflowRun.id,
    kind: claimed.workflowRun.kind,
    title: claimed.title.title,
    body: formatReportPushText(finalReport),
    createdAt: nowIso,
    trigger: input.notificationTrigger ?? "user",
    report: finalReport,
  };
  // One stdout line per failure (console.log — stdout, beside the worker's other
  // lines). Without it the only trace is the run row, which a user retry/cancel
  // deletes — the 《出入平安》 timeout cause (2026-09-24) had to be dug out of dead
  // Postgres heap tuples. Same redaction as the push line.
  // Emitted BEFORE persistence: if the save below rejects, this line is the only record.
  console.log(
    `[workflow] run ${claimed.workflowRun.id} ${claimed.workflowRun.kind} ${willRetry ? "auto_requeued" : "failed"}` +
      ` (storage ${claimed.connectedStorageId ?? "-"}): ${summarizeErrorForNotification(errorMessage)}`,
  );
  // saveWorkflowRunSnapshot DELETES the season's episode bucket then re-inserts
  // only what we pass. The two branches need OPPOSITE handling:
  //  - auto-requeue: the run is going BACK to queued (still in flight) → preserve
  //    the claimed snapshot's children, else a TV/series run loses its reserved
  //    episode bucket mid-retry (Copilot review #1).
  //  - terminal failure: a failed Type 2 init intentionally clears its initial
  //    episode state so a fresh, never-acquired season doesn't linger as tracked
  //    (see worker.test "clears initial episode state when the agent model dies").
  //    A replace_request is the exception: it runs on a library that already has
  //    files, and a failed replace must leave that library exactly as it was.
  // A staging recovery runs on a library that already has files, and its failure
  // is not the user's problem: write no notification, and do not touch the
  // episode bucket. The claimed copy is from queue time on InMemory, and a user
  // run is allowed to mark episodes while this recovery sits queued.
  const silent = claimed.workflowRun.kind === "staging_recovery";
  const isRepair = Boolean(claimed.workflowRun.repair);
  const keepEpisodes = willRetry || claimed.workflowRun.kind === "replace_request";
  try {
    await repository.saveWorkflowRunSnapshot({
      accountId: claimed.accountId,
      connectedStorageId: claimed.connectedStorageId,
      title: claimed.title,
      season: claimed.season,
      workflowRun,
      episodes: keepEpisodes ? claimed.episodes : [],
      resourceSnapshots: willRetry ? claimed.resourceSnapshots : [],
      decisions: willRetry ? claimed.decisions : [],
      transferAttempts: willRetry ? claimed.transferAttempts : [],
      notifications: silent ? [] : [notification],
      ...(isRepair ? { expectedRunning: claimed.workflowRun } : {}),
      ...(silent || isRepair ? { keepCurrentEpisodes: true } : {}),
    });
  } catch (saveError) {
    if (isRepair && saveError instanceof WorkflowRunReservationLostError) {
      return {
        status: willRetry ? "auto_requeued" : "failed",
        workflowRunId: claimed.workflowRun.id,
        errorMessage,
      };
    }
    throw saveError;
  }
  // Brand auth (dead cookie/token) — freeze the drive so the queue refuses more
  // work until re-bound. LLM Unauthorized is NOT a brand AuthError; only the
  // five *AuthError classes trigger this. Failures in the freeze hook are log-only.
  await maybeFreezeOnBrandAuthError({
    connectedStorageId: claimed.connectedStorageId,
    error,
    ...(input.onAuthErrorFreeze === undefined ? {} : { onAuthErrorFreeze: input.onAuthErrorFreeze }),
  });
  return {
    status: willRetry ? "auto_requeued" : "failed",
    workflowRunId: claimed.workflowRun.id,
    errorMessage,
  };
}

export async function runQueuedType2Workflow(input: {
  repository: WorkflowRepository;
  resourceProvider: ResourceProvider;
  storage: StorageExecutor;
  model: LanguageModel;
  /** Config that built `model` (failure-copy only — see AccountWorkerContext.llmConfig). */
  llmConfig?: { baseURL?: string; modelId?: string };
  preferredLanguage?: string;
  qualityPreference?: "high" | "medium";
  selectionPreference?: string;
  /** Web-reference tools for the agent (see TitleResearchOptions). */
  titleResearch?: TitleResearchOptions;
  now?: () => string;
  storageParentDirectoryId?: string;
  /** Separate landing parent for anime (see runQueuedSeriesInitialization). */
  animeStorageParentDirectoryId?: string;
  /** §7: resolve the claimed run's per-account 115 creds + landing CIDs. */
  resolveAccountContext?: ResolveAccountWorkerContext;
  onAuthErrorFreeze?: (storageId: string, reason: string) => Promise<void>;
  mayStartRun?: MayStartRun;
  /** The worker's drive filter and claim callback when queued runs go side by side. */
  claim?: QueueClaimOptions;
}): Promise<QueuedType2WorkerResult> {
  const now = input.now ?? (() => new Date().toISOString());
  if (input.mayStartRun && !input.mayStartRun()) {
    return { status: "idle" };
  }
  const claimed = await claimNextQueuedRun(input.repository, "type2_init", now(), input.claim);
  if (!claimed) {
    return { status: "idle" };
  }
  // The config of the model this run ENDED UP using (per-account resolver may
  // override the base) — captured for the failure handler's free-tier copy.
  let resolvedLlmConfig: { baseURL?: string; modelId?: string } | undefined;
  // Inside the try: a throw here (drive gone, settings cleared, a DB blip) must end the
  // claimed run through the failure handler, not leave it "running".
  try {
    const deps = await resolveWorkerDeps(
      input.resolveAccountContext,
      claimed.accountId,
      claimed.connectedStorageId,
      input,
    );
    resolvedLlmConfig = deps.llmConfig;
    const result = await runType2InitializationV2AndPersist({
      title: claimed.title,
      season: claimed.season,
      episodes: claimed.episodes,
      categoryParentId: requireCategoryParent(
        storageParentForTitle(
          claimed.title,
          deps.storageParentDirectoryId,
          deps.animeStorageParentDirectoryId,
        ),
      ),
      resourceProvider: deps.resourceProvider,
      ...(deps.metadataProvider ? { metadataProvider: deps.metadataProvider } : {}),
      storage: deps.storage,
      model: deps.model,
      repository: input.repository,
      accountId: claimed.accountId,
      connectedStorageId: claimed.connectedStorageId,
      ...(deps.preferredLanguage === undefined
        ? {}
        : { preferredLanguage: deps.preferredLanguage }),
      ...(deps.qualityPreference === undefined
        ? {}
        : { qualityPreference: deps.qualityPreference }),
      ...(deps.selectionPreference === undefined
        ? {}
        : { selectionPreference: deps.selectionPreference }),
      ...(deps.storageProvider === undefined
        ? {}
        : { storageProvider: deps.storageProvider }),
      ...(deps.assrtToken === undefined
        ? {}
        : { assrtToken: deps.assrtToken }),
      ...(deps.subtitleConfig === undefined
        ? {}
        : { subtitleConfig: deps.subtitleConfig }),
      ...(deps.jevJudge === undefined
        ? {}
        : { jevJudge: deps.jevJudge }),
      ...(deps.agentMemory === undefined
        ? {}
        : { agentMemory: deps.agentMemory }),
        // Web-reference tools, same per-account resolution as memory.
        ...(deps.titleResearch === undefined
          ? {}
          : { titleResearch: deps.titleResearch }),
      ...(deps.drives === undefined ? {} : { drives: deps.drives }),
      // finishedAt is stamped post-run inside the persist step (see runner-v2),
      // so it reflects actual completion, not the claim time.
      workflowRun: {
        id: claimed.workflowRun.id,
        ...(explicitDrive(claimed) && { pinned: true }),
        startedAt: claimed.workflowRun.startedAt,
        finishedAt: null,
      },
      now,
    });

    return {
      status: "ran",
      workflowRunId: claimed.workflowRun.id,
      workflowStatus: result.status,
    };
  } catch (error) {
    const handled = await handleWorkflowRunFailure({
      claimed,
      error,
      repository: input.repository,
      now,
      ...(resolvedLlmConfig === undefined ? {} : { llmConfig: resolvedLlmConfig }),
      ...(input.onAuthErrorFreeze === undefined
        ? {}
        : { onAuthErrorFreeze: input.onAuthErrorFreeze }),
    });
    return handled.status === "auto_requeued"
      ? { status: "ran", workflowRunId: handled.workflowRunId, workflowStatus: "queued" }
      : { status: "failed", workflowRunId: handled.workflowRunId, errorMessage: handled.errorMessage };
  }
}

export type ScheduledType3Outcome =
  | {
      trackedSeasonId: string;
      status: "skipped_active";
    }
  | {
      /** Untracked after the sweep read it: nothing was written, nothing ran. */
      trackedSeasonId: string;
      status: "skipped_untracked";
    }
  | {
      trackedSeasonId: string;
      status: "ran";
      workflowRunId: string;
      workflowStatus: WorkflowStatus;
    }
  | {
      trackedSeasonId: string;
      status: "failed";
      workflowRunId: string;
      errorMessage: string;
    };

/**
 * Unattended Type 3 sweep: one reservation-guarded monitoring run per active
 * tracked season. One season's failure never blocks the rest, and a failed
 * run preserves the season's episode state (unlike a failed Type 2 init,
 * which clears it).
 */
export async function runScheduledType3Monitoring(input: {
  repository: WorkflowRepository;
  resourceProvider: ResourceProvider;
  storage: StorageExecutor;
  model: LanguageModel;
  /** Config that built `model` (used only for free-preset failure copy). */
  llmConfig?: { baseURL?: string; modelId?: string };
  preferredLanguage?: string;
  qualityPreference?: "high" | "medium";
  selectionPreference?: string;
  /** Web-reference tools for the agent (see TitleResearchOptions). */
  titleResearch?: TitleResearchOptions;
  storageParentDirectoryId: string;
  /** Separate landing parent for anime, so anime patrol verify-or-creates under
   *  its own tree (see runQueuedSeriesInitialization). */
  animeStorageParentDirectoryId?: string;
  /** Movies category parent. When set, the sweep also patrols tracked-but-
   *  unobtained films, dispatching the MOVIE agent (by title.type) — 已上映无源
   *  films get retried until covered. Unset → movies are left alone. */
  moviesParentDirectoryId?: string;
  now?: () => string;
  createWorkflowRunId?: () => string;
  staleActiveRunTimeoutMs?: number;
  /** Override the timer for in-patrol backoff (e.g. deterministic tests). */
  patrolRetryDelay?: (delayMs: number) => Promise<void>;
  syncSeasonMetadata?: SeasonMetadataSync;
  /** §7: resolve each patrolled season's per-account 115 creds + landing CIDs.
   *  The sweep is cross-account; each show runs under its owner's credentials. */
  resolveAccountContext?: ResolveAccountWorkerContext;
  onAuthErrorFreeze?: (storageId: string, reason: string) => Promise<void>;
  /** How many shows the sweep works on at once (default 1 = one after another).
   *  Never two on the same drive — see runKeyedPool. */
  maxConcurrentRuns?: number;
  /** The drive an account's unbound shows land on (its default drive). Used only
   *  to keep those shows off the same drive as its bound ones when running in
   *  parallel; null when the account has no drive. */
  resolveDriveId?: (accountId: string) => Promise<string | null>;
  /** Checked before reservations and again after retry backoff. False stops new work. */
  mayStartRun?: MayStartRun;
  /** Configuration gate for both ordinary and replacement patrol reservations. */
  checkAcquisition?: ReplacementAcquisitionGuard;
  /** Optional per-title pause predicate (e.g. user paused auto-chase in Spaces).
   *  Paused shows stay in the library & Emby untouched, and simply skip daily patrol. */
  isPatrolPaused?: (input: {
    accountId: string;
    tmdbId: number;
    mediaType: MediaType;
    /** Refresh the pause list just before reopening a legacy completed row. */
    recheck?: boolean;
  }) => Promise<boolean> | boolean;
}): Promise<ScheduledType3Outcome[]> {
  const now = input.now ?? (() => new Date().toISOString());
  // Cross-account: patrol EVERY user's tracked shows, each under its owner's creds.
  const trackedStates = await input.repository.listAllTrackedSeasonStates();

  // Works with a user message or an unfinished replacement run as ONE replace_request
  // (it covers every season and includes the gaps), so this sweep skips their seasons.
  // Queued, not run here: the queue worker claims it right after the sweep.
  const workKey = (w: UserMessageScope) => JSON.stringify([w.accountId, w.drive, w.titleKey]);
  const requestWorks = [
    ...(await input.repository.listWorksWithPendingMessages({ urgentOnly: false })),
    ...(await input.repository.listWorksWithPendingReplacements()),
  ];
  const requestKeys = new Set(requestWorks.map(workKey));

  // The drive a show runs on: its bound drive, else its account's default drive (null:
  // no drive at all → the process-wide fallback executor). One lookup per account.
  const defaultDrives = new Map<string, Promise<string | null>>();
  const defaultDriveOf = (accountId: string) => {
    let drive = defaultDrives.get(accountId);
    if (!drive) {
      drive = input.resolveDriveId ? input.resolveDriveId(accountId) : Promise.resolve(null);
      defaultDrives.set(accountId, drive);
    }
    return drive;
  };
  // A frozen drive's login is dead: every call on it fails until the drive is re-bound.
  // Its shows and requests wait untouched (no run, no call to the drive) and are
  // patrolled again once the drive is active.
  const frozenDrives = new Set<string>();
  for (const accountId of new Set([...trackedStates, ...requestWorks].map((item) => item.accountId))) {
    for (const storage of await input.repository.listConnectedStorages(accountId)) {
      if (storage.status === "frozen") frozenDrives.add(storage.id);
    }
  }
  const skippedOnFrozen = new Map<string, number>();
  const onFrozenDrive = async (accountId: string, connectedStorageId: string | null) => {
    const drive = connectedStorageId ?? (await defaultDriveOf(accountId));
    if (drive === null || !frozenDrives.has(drive)) return false;
    skippedOnFrozen.set(drive, (skippedOnFrozen.get(drive) ?? 0) + 1);
    return true;
  };

  for (const key of requestKeys) {
    const [accountId, drive, titleKey] = JSON.parse(key) as [string, string, string];
    // Still in requestKeys, so the ordinary patrol leaves the work alone too.
    if (await onFrozenDrive(accountId, drive === "" ? null : drive)) continue;
    try {
      await queueReplaceRequest({
        repository: input.repository, work: { accountId, drive, titleKey }, now, origin: "patrol",
        ...(input.checkAcquisition ? { checkAcquisition: input.checkAcquisition } : {}),
      });
    } catch (error) {
      // One work's queueing failure must not abort the whole sweep; the next sweep retries it.
      console.error(`[user-message] patrol could not queue a replace request for ${titleKey}: ${String(error)}`);
    }
  }
  // Also skip a title whose replace run or leftover recovery is already active.
  // Patrols run outside the queue drain, so either would move files in the same
  // directories at the same time. This filter is only the cheap path; a run queued
  // after it is caught by the patrol reservation (blockIfTitleHasActiveKinds).
  // The janitor will not queue a recovery while any run of the title is active,
  // so the exclusion holds both ways.
  const busyKeys = new Set((await input.repository.listWorksWithProcessingMessages()).map(workKey));
  for (const accountId of new Set(trackedStates.map((s) => s.accountId))) {
    for (const run of await input.repository.listActiveWorkflowRuns({ accountId, connectedStorageId: null })) {
      if (run.workflowRun.kind !== "replace_request" && run.workflowRun.kind !== "staging_recovery") continue;
      busyKeys.add(workKey({ accountId, drive: userMessageDrive(run.connectedStorageId), titleKey: run.title.id }));
    }
  }
  const patrolStatesBySeasonKey = new Map<string, (typeof trackedStates)[number]>();
  let skippedPaused = 0;
  for (const s of trackedStates) {
    const work = { accountId: s.accountId, drive: userMessageDrive(s.connectedStorageId), titleKey: s.title.id };
    const key = workKey(work);
    if (requestKeys.has(key) || busyKeys.has(key)) continue;
    if (await onFrozenDrive(s.accountId, s.connectedStorageId)) continue;
    try {
      if (input.checkAcquisition && !(await input.checkAcquisition(work)).allowed) continue;
    } catch (error) {
      console.error(`[patrol] discovery check failed for ${work.accountId}/${work.drive}: ${String(error)}`);
      continue;
    }
    if (
      input.isPatrolPaused &&
      (await input.isPatrolPaused({
        accountId: s.accountId,
        tmdbId: s.title.tmdbId,
        mediaType: s.title.type,
      }))
    ) {
      skippedPaused += 1;
      continue;
    }
    // One patrol per season across the account's drives, on a row the patrol will act
    // on (patrolTrackedState skips a completed or empty TV row), then on the drive that
    // holds the most of it (ties: listAllTrackedSeasonStates' order, stable by drive) —
    // not on whichever row the database happened to return first (issue #369).
    const seasonKey = `${s.accountId}::${s.season.id}`;
    const picked = patrolStatesBySeasonKey.get(seasonKey);
    if (!picked || patrolRank(s) > patrolRank(picked)) {
      patrolStatesBySeasonKey.set(seasonKey, s);
    }
  }
  const patrolStates = [...patrolStatesBySeasonKey.values()];
  const probes = input.syncSeasonMetadata && (!input.mayStartRun || input.mayStartRun())
    ? await completedSeasonProbes(input.repository, trackedStates, patrolStates, now)
    : new Set<TrackedSeasonState>();
  for (const [drive, count] of skippedOnFrozen) {
    console.log(`[patrol] drive ${drive} is frozen (login expired): skipped ${count} item(s) until it is re-bound`);
  }
  if (skippedPaused > 0) {
    console.log(`[patrol] skipped ${skippedPaused} tracked season(s) with paused auto-chase`);
  }

  // One drive at a time, several drives side by side (see runKeyedPool). The key
  // is the drive the run will actually land on: a state with no bound drive runs
  // on its account's default drive, so it must share that drive's key, not get
  // one of its own.
  const concurrency = input.maxConcurrentRuns ?? 1;
  const driveKeys =
    concurrency > 1
      ? await Promise.all(
          patrolStates.map(async (state) => {
            const drive = state.connectedStorageId ?? (await defaultDriveOf(state.accountId));
            // No drive at all → the process-wide fallback executor (env cookie / fake),
            // which every such account shares: one key for all of them.
            return drive ?? "no-connected-drive";
          }),
        )
      : [];
  const keyByState = new Map(patrolStates.map((state, index) => [state, driveKeys[index] ?? ""]));
  // A throw from one state's setup (drive client, DB reservation) is an infra
  // failure: it aborts the sweep as the serial loop did, so the caller can release
  // today's claimed slots and retry. Failures inside a run are outcomes, not throws.
  const perState = await runKeyedPool(
    patrolStates,
    { concurrency, keyOf: (state) => keyByState.get(state)! },
    (state) => patrolTrackedState({ input, state, now, probe: probes.has(state) }),
  );
  return perState.filter((outcome): outcome is ScheduledType3Outcome => outcome !== null);
}

type ScheduledType3Input = Parameters<typeof runScheduledType3Monitoring>[0];

/** Older versions stored no evidence of a finale. Rotate through only the
 * highest tracked season per title, after the normal eligibility gates and
 * drive selection. One local CAS per account limits repeated slots/restarts.
 * The interval controls request volume only, never the decision to stop. */
async function completedSeasonProbes(repository: WorkflowRepository, all: TrackedSeasonState[],
  eligible: TrackedSeasonState[], now: () => string): Promise<Set<TrackedSeasonState>> {
  const latest = new Map<string, number>();
  const key = (row: TrackedSeasonState) => `${row.accountId}:${row.title.tmdbId}`;
  for (const row of all) {
    if (row.title.type !== "movie") latest.set(key(row), Math.max(latest.get(key(row)) ?? 0, row.season.seasonNumber));
  }
  const byAccount = new Map<string, TrackedSeasonState[]>();
  for (const row of eligible) {
    const { season, title, accountId } = row;
    if (title.type === "movie" || season.status !== "completed" || season.broadcastStatus === "ended" ||
        season.latestAiredSource !== "metadata" || !row.episodes.length || season.seasonNumber <= 0 ||
        season.seasonNumber !== latest.get(key(row))) continue;
    const list = byAccount.get(accountId) ?? [];
    list.push(row);
    byAccount.set(accountId, list);
  }
  const selected = new Set<TrackedSeasonState>();
  const setting = "patrol_completed_season_probe";
  for (const [account, rows] of byAccount) {
    const at = new Date(now());
    const today = todayInShanghai(at);
    const previous = await repository.getAccountSetting(account, setting);
    const [day, cursor] = previous?.split(":") ?? [];
    if (day === today) continue;
    rows.sort((a, b) => a.title.tmdbId - b.title.tmdbId);
    const start = rows.findIndex(row => row.title.tmdbId > Number(cursor ?? 0));
    // Once a pass finishes, leave a week between passes even for tiny libraries.
    if (start < 0 && day && Date.parse(today) - Date.parse(day) < 7 * 86_400_000) continue;
    const offset = Math.max(0, start);
    const batch = rows.slice(offset, offset + 6);
    const next = `${today}:${batch.at(-1)!.title.tmdbId}`;
    if (!await repository.compareAndSetAccountSetting(account, setting, previous, next)) continue;
    for (const row of batch) {
      const cached = await repository.getTmdbEnrichment?.({
        tmdbKind: "tv", tmdbId: row.title.tmdbId, seasonNumber: 0,
      }).catch(() => null);
      const data = cached && isTmdbEnrichmentFresh(cached, at.getTime()) ? cached.titleData : undefined;
      const n = row.season.seasonNumber;
      const last = data?.lastEpisodeToAir;
      const grew = data?.seasonSummaries?.some(s => s.seasonNumber === n && s.totalEpisodes > row.season.totalEpisodes) ||
        (last?.seasonNumber === n && last.episodeNumber > row.season.totalEpisodes);
      // Cached summaries omit next_episode_to_air. A later season may have
      // been announced while this one is still releasing episodes.
      if (!grew && isTmdbSeriesStatusEnded(data?.status)) continue;
      selected.add(row);
    }
  }
  return selected;
}

const PATROL_RETRY_BACKOFF = [
  { baseMs: 5_000, jitterMs: 7_000 },
  { baseMs: 15_000, jitterMs: 10_000 },
] as const;
const PATROL_RESERVATION_LOST = Symbol("patrol reservation lost");

async function runPatrolWithRetry<T>(
  runOnce: (onBeforePersist: () => void) => Promise<T>,
  { repository, mayStartRun, patrolRetryDelay = (ms) => new Promise(resolve => setTimeout(resolve, ms)) }:
    Pick<ScheduledType3Input, "repository" | "mayStartRun" | "patrolRetryDelay">,
  reservation: PersistedWorkflowRunSnapshot,
  now: () => string,
): Promise<T | typeof PATROL_RESERVATION_LOST> {
  // Keep the same reservation. Never replay a body that may have written files.
  for (let attempt = 0; ; attempt++) {
    let engineFinished = false;
    try {
      return await runOnce(() => { engineFinished = true; });
    } catch (error) {
      const backoff = PATROL_RETRY_BACKOFF[attempt];
      if (!backoff || engineFinished || !isTransientForRun(error) ||
          stagingFailureAuditEvents(error).length > 0 || hasTransferAttemptedOnThrow(error)) {
        throw error;
      }
      await patrolRetryDelay(backoff.baseMs + Math.floor(Math.random() * backoff.jitterMs));
      // Another worker can reclaim an expired reservation during the wait. In
      // that case neither replay nor persist a failure over the new owner's work.
      const current = await repository.getWorkflowRunSnapshot(reservation.workflowRun.id, {
        accountId: reservation.accountId, connectedStorageId: reservation.connectedStorageId,
      });
      if (!current || !isSameRunningReservation(current.workflowRun, reservation.workflowRun)) return PATROL_RESERVATION_LOST;
      if (mayStartRun && !mayStartRun()) throw error;
      // Renew liveness under the reservation fence. A reclaimer may have won
      // between the read above and this write; never replay in that case.
      const at = now();
      const progress = current.workflowRun.progress;
      const updatedAt = progress && progress.updatedAt > at ? progress.updatedAt : at;
      try {
        await repository.saveWorkflowRunSnapshot({
          ...current,
          expectedRunning: reservation.workflowRun,
          keepCurrentEpisodes: true,
          workflowRun: { ...current.workflowRun, progress: {
            activity: "重试中", phase: "search", percent: 0, ...progress, updatedAt,
          } },
        });
      } catch (cause) {
        if (cause instanceof WorkflowRunReservationLostError) return PATROL_RESERVATION_LOST;
        throw cause;
      }
      if (mayStartRun && !mayStartRun()) throw error;
    }
  }
}

async function persistPatrolFailure(
  input: Pick<ScheduledType3Input, "repository" | "onAuthErrorFreeze">,
  reservation: PersistedWorkflowRunSnapshot,
  error: unknown,
  llmConfig: AccountWorkerContext["llmConfig"],
  now: () => string,
): Promise<ScheduledType3Outcome> {
  const { workflowRun: expectedRunning, title, season, episodes, accountId, connectedStorageId } = reservation;
  const errorMessage = failureHeadline({ error, llmConfig }) ?? describeAgentRunError(error);
  const workflowRun = failWorkflowRun({
    ...expectedRunning, auditEvents: [...expectedRunning.auditEvents, ...stagingFailureAuditEvents(error)],
  }, errorMessage, now());
  try {
    await input.repository.saveWorkflowRunSnapshot({
      accountId, connectedStorageId, title, season, episodes, workflowRun,
      expectedRunning, keepCurrentEpisodes: true,
      resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
    });
  } catch (cause) {
    if (cause instanceof WorkflowRunReservationLostError) return { trackedSeasonId: season.id, status: "skipped_active" };
    throw cause;
  }
  console.log(
    `[workflow] run ${workflowRun.id} ${workflowRun.kind} failed` +
      ` (storage ${connectedStorageId ?? "-"}): ${summarizeErrorForNotification(error instanceof Error ? error.message : String(error))}`,
  );
  await maybeFreezeOnBrandAuthError({
    connectedStorageId, error,
    ...(input.onAuthErrorFreeze === undefined ? {} : { onAuthErrorFreeze: input.onAuthErrorFreeze }),
  });
  return { trackedSeasonId: season.id, status: "failed", workflowRunId: workflowRun.id, errorMessage };
}

/** Which of a season's per-drive rows the patrol runs on: first one it acts on, then
 *  the one holding the most episodes. Higher wins. */
function patrolRank(state: {
  title: { type: string };
  season: { status: string };
  episodes: readonly EpisodeState[];
}): number {
  const actionable =
    state.title.type === "movie" || (state.season.status === "active" && state.episodes.length > 0);
  return (actionable ? 1_000_000 : 0) + state.episodes.filter((episode) => episode.obtained).length;
}

/** One tracked state's patrol; null when there is nothing to do for it. */
async function patrolTrackedState(args: {
  input: ScheduledType3Input;
  state: TrackedSeasonState;
  probe: boolean;
  now: () => string;
}): Promise<ScheduledType3Outcome | null> {
  const { input, state, now } = args;
  {
    const deps = await resolveWorkerDeps(
      input.resolveAccountContext,
      state.accountId,
      state.connectedStorageId,
      input,
    );
    // Patrol dispatches by title.type: a film needs the MOVIE agent, not the
    // TV/anime agent (different semantics). (未上映/reserved films aren't tracked
    // yet; the air-time gate lands with that product state.)
    if (state.title.type === "movie") {
      return (await patrolMovie({ input, deps, state, now })) ?? null;
    }

    if ((!args.probe && state.season.status !== "active") || state.episodes.length === 0) {
      return null;
    }

    // sync_all equivalent: refresh aired/total from TMDB so episodes that aired
    // after tracking began surface as real gaps this sweep can acquire.
    let season = state.season;
    let episodes = state.episodes;
    let live: Awaited<ReturnType<SeasonMetadataSync>> = null;
    if (input.syncSeasonMetadata) {
      try {
        live = await input.syncSeasonMetadata({
          tmdbId: state.title.tmdbId,
          seasonNumber: state.season.seasonNumber,
          accountId: state.accountId,
        });
      } catch (error) {
        console.warn(
          `[patrol] metadata sync failed tmdbId=${state.title.tmdbId} season=${state.season.seasonNumber}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const probePaused = () => input.isPatrolPaused?.({
      accountId: state.accountId, tmdbId: state.title.tmdbId, mediaType: state.title.type, recheck: true,
    });
    // A probe is metadata-only unless TMDB shows a continuation or a larger
    // schedule. Reopen before reservation so even a failed acquisition retries.
    if (args.probe) {
      if (!live) return null;
      if (live.broadcastStatus !== "ongoing" && live.totalEpisodes <= season.totalEpisodes) {
        if (live.broadcastStatus === "ended" && !await probePaused() && input.mayStartRun?.() !== false) {
          await input.repository.confirmCompletedSeasonEnd(state);
        }
        return null;
      }
      season = { ...season, status: "active" };
    }

    // Ownership is shared for acquisition, never for the local file bindings.
    const crossDrive = await input.repository.obtainedEpisodesForSeason?.(season.id, state.accountId) ?? [];
    const crossDriveObtained = crossDrive.filter(c => c.obtained).map(c => c.episodeCode);
    const startedAt = now();
    const today = todayInShanghai(new Date(startedAt));
    const dates = new Map<number, string>();
    let totalEpisodes = Math.max(season.totalEpisodes, live?.totalEpisodes ?? 0);
    const previous = season.summaryAiredEpisode ?? season.latestAiredEpisode;
    const cursor = live?.summaryAiredEpisode ?? live?.latestAiredEpisode ?? previous;
    const cached = await input.repository.getTmdbEnrichment?.({
      tmdbKind: "tv", tmdbId: state.title.tmdbId, seasonNumber: season.seasonNumber,
    }).catch(() => null);
    // Compare freshness per episode. A partial live response cannot stamp
    // an old date it did not return or discard a correction for another row.
    const checked = new Map<number, string>();
    const mergeDate = (n: number, value: string | null | undefined, at?: string) => {
      const date = value?.trim();
      if (!date || !airDateParts(date) || !Number.isSafeInteger(n) || n < 1 || n > 50_000) return;
      totalEpisodes = Math.max(totalEpisodes, n);
      const prior = checked.get(n);
      if (prior && (!at || Date.parse(prior) > Date.parse(at))) return;
      if (!at && date < (dates.get(n) ?? "")) return;
      dates.set(n, date);
      if (at) checked.set(n, at);
    };
    for (const ep of crossDrive) mergeDate(episodePartsFromCode(ep.episodeCode).episodeNumber, ep.schedule?.airDate, ep.schedule?.airDateCheckedAt);
    for (const ep of cached?.seasonData?.episodes ?? []) mergeDate(ep.episodeNumber, ep.airDate, cached?.fetchedAt);
    for (const ep of episodes) mergeDate(episodePartsFromCode(ep.episodeCode).episodeNumber, ep.airDate, ep.airDateCheckedAt);
    for (const [n, date] of live?.airDates ?? []) mergeDate(n, date, startedAt);
    // The general season sync protects legacy obtained marks with a floor.
    // For a patrol ownership cannot establish whether an episode has aired.
    const synced = syncSeasonAgainstMetadata({ season, episodes, totalEpisodes, latestAiredEpisode: cursor,
      ...(live?.broadcastStatus && { broadcastStatus: live.broadcastStatus }) });
    const summary = Math.min(cursor, totalEpisodes);
    season = { ...synced.season, latestAiredEpisode: airedThrough(summary, dates, today) };
    if (live) season.latestAiredSource = "metadata";
    delete season.summaryAiredEpisode;
    if (season.latestAiredEpisode !== summary) season.summaryAiredEpisode = summary;
    const cachedTitles = new Map(cached?.seasonData?.episodes.map(ep => [ep.episodeNumber, ep.name]));
    episodes = synced.episodes.map(ep => {
      const n = episodePartsFromCode(ep.episodeCode).episodeNumber;
      const airDate = dates.get(n) ?? null;
      const airDateCheckedAt = checked.get(n);
      if (n > totalEpisodes) return { ...ep, airDate };
      const aired = isEpisodeAired(airDate, today, n <= summary);
      const title = normalizeRealEpisodeTitle(live?.episodeTitles?.get(n), n, ep.episodeCode)
        ?? normalizeRealEpisodeTitle(cachedTitles.get(n), n, ep.episodeCode) ?? ep.title;
      return { ...ep, title, airDate, ...(airDateCheckedAt && { airDateCheckedAt }), airStatus: aired ? "aired" : "unaired",
        metadataStatus: broadcastMetadataStatus(ep.metadataStatus, ep.obtained, aired) };
    });

    const workflowRunId = input.createWorkflowRunId?.() ?? crypto.randomUUID();
    const staleActiveRunStartedBefore = staleStartedBefore(
      startedAt,
      input.staleActiveRunTimeoutMs,
    );

    if (args.probe && await probePaused()) return null;
    if (input.mayStartRun && !input.mayStartRun()) {
      return { trackedSeasonId: season.id, status: "skipped_active" };
    }
    const reservation = await input.repository.reserveWorkflowRun({
      accountId: state.accountId,
      connectedStorageId: state.connectedStorageId,
      title: state.title,
      refreshSiblingSchedules: live !== null,
      season,
      workflowRun: {
        id: workflowRunId,
        kind: "type3_monitor",
        status: "running",
        trackedSeasonId: season.id,
        startedAt,
        finishedAt: null,
        auditEvents: [
          {
            type: "type3_scheduled",
            message: "Scheduled Type 3 monitoring reserved",
          },
        ],
      },
      episodes,
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
      // Patrols run outside the queue drain. A replace, or a leftover recovery the
      // drain can claim mid-patrol, moves files in the same directories. The
      // janitor will not queue a recovery while this patrol is active, so the
      // exclusion holds both ways.
      blockIfTitleHasActiveKinds: ["replace_request", "staging_recovery"],
      // The state was read when the sweep started (then the drive's deps, a TMDB sync):
      // a season untracked since must not be tracked again by this reservation.
      requireTrackedSeason: true,
      ...(staleActiveRunStartedBefore === null
        ? {}
        : { staleActiveRunStartedBefore, staleFinishedAt: startedAt }),
    });
    if (reservation.status === "not_tracked") {
      return { trackedSeasonId: season.id, status: "skipped_untracked" };
    }
    if (reservation.status !== "reserved") {
      return { trackedSeasonId: season.id, status: "skipped_active" };
    }

    // A lagging per-drive row may reach completed with zero new episodes after
    // another drive already announced the finale. Read that persisted proof only
    // after the reservation wins; a repository without the optional lookup fails
    // open and keeps the notice.
    const completionAlreadyNotified =
      (await input.repository.hasSeasonCompletionNotification?.(season.id, state.accountId)) ?? false;

    const runOnce = (onBeforePersist: () => void) =>
      runType3MonitoringV2AndPersist({
        title: state.title,
        onBeforePersist,
        season,
        episodes,
        crossDriveObtained,
        completionAlreadyNotified,
        categoryParentId: requireCategoryParent(
          storageParentForTitle(
            state.title,
            deps.storageParentDirectoryId,
            deps.animeStorageParentDirectoryId,
          ),
        ),
        resourceProvider: deps.resourceProvider,
        ...(deps.metadataProvider ? { metadataProvider: deps.metadataProvider } : {}),
        storage: deps.storage,
        model: deps.model,
        repository: input.repository,
        accountId: state.accountId,
        connectedStorageId: state.connectedStorageId,
        ...(deps.preferredLanguage === undefined
          ? {}
          : { preferredLanguage: deps.preferredLanguage }),
        ...(deps.qualityPreference === undefined
          ? {}
          : { qualityPreference: deps.qualityPreference }),
        ...(deps.selectionPreference === undefined
          ? {}
          : { selectionPreference: deps.selectionPreference }),
        ...(deps.storageProvider === undefined
          ? {}
          : { storageProvider: deps.storageProvider }),
        ...(deps.assrtToken === undefined
          ? {}
          : { assrtToken: deps.assrtToken }),
        ...(deps.subtitleConfig === undefined
          ? {}
          : { subtitleConfig: deps.subtitleConfig }),
        ...(deps.jevJudge === undefined
          ? {}
          : { jevJudge: deps.jevJudge }),
        ...(deps.agentMemory === undefined
          ? {}
          : { agentMemory: deps.agentMemory }),
          // Web-reference tools, same per-account resolution as memory.
          ...(deps.titleResearch === undefined
            ? {}
            : { titleResearch: deps.titleResearch }),
        ...(deps.drives === undefined ? {} : { drives: deps.drives }),
        workflowRun: { id: workflowRunId, startedAt, finishedAt: null },
        now,
      });

    try {
      const result = await runPatrolWithRetry(runOnce, input, reservation.snapshot, now);
      if (result === PATROL_RESERVATION_LOST) return { trackedSeasonId: season.id, status: "skipped_active" };
      return {
        trackedSeasonId: state.season.id,
        status: "ran",
        workflowRunId,
        workflowStatus: result.status,
      };
    } catch (error) {
      return persistPatrolFailure(input, reservation.snapshot, error, deps.llmConfig, now);
    }
  }
}

/**
 * Patrol one tracked film: a 已上映无源 movie (anchor episode not obtained) is
 * retried by the MOVIE agent. Returns null when nothing to do (already obtained,
 * or no movies parent configured). A reservation guards against a concurrent run.
 */
async function patrolMovie(args: {
  input: Pick<ScheduledType3Input,
    "repository" | "createWorkflowRunId" | "staleActiveRunTimeoutMs" | "onAuthErrorFreeze" | "mayStartRun" | "patrolRetryDelay">;
  deps: {
    resourceProvider: ResourceProvider;
    storage: StorageExecutor;
    model: LanguageModel;
    llmConfig: { baseURL?: string; modelId?: string } | undefined;
    preferredLanguage: string | undefined;
    qualityPreference: "high" | "medium" | undefined;
    selectionPreference: string | undefined;
    storageProvider: string | undefined;
    assrtToken: string | undefined;
    subtitleConfig: SubtitleProviderConfig | undefined;
    metadataProvider?: MetadataProvider | undefined;
    jevJudge: JevJudge | undefined;
    agentMemory: boolean | undefined;
    titleResearch: TitleResearchOptions | undefined;
    moviesParentDirectoryId: string | undefined;
    drives: AcquisitionDriveContext[] | undefined;
  };
  state: {
    accountId: string;
    connectedStorageId: string | null;
    title: MediaTitle;
    season: TrackedSeason;
    episodes: EpisodeState[];
  };
  now: () => string;
}): Promise<ScheduledType3Outcome | null> {
  const { input, deps, state, now } = args;
  const moviesParent = deps.moviesParentDirectoryId;
  if (moviesParent === undefined) {
    return null;
  }
  let obtained = state.episodes.some((episode) => episode.obtained);
  if (!obtained && input.repository.obtainedEpisodesForSeason) {
    const crossDrive = await input.repository.obtainedEpisodesForSeason(
      state.season.id,
      state.accountId,
    );
    obtained = crossDrive.some((c) => c.obtained);
  }
  if (obtained) {
    return null;
  }
  // Air-time gate: a reserved (未上映) film whose release date is still in the
  // future stays reserved — the agent must NOT run before release. Once the date
  // arrives this gate opens and the patrol collects it (点预定 → 上映后自然收).
  if (isMovieUnreleased(state.title.releaseDate, now())) {
    return null;
  }

  const workflowRunId = input.createWorkflowRunId?.() ?? crypto.randomUUID();
  const startedAt = now();
  const staleActiveRunStartedBefore = staleStartedBefore(
    startedAt,
    input.staleActiveRunTimeoutMs,
  );
  if (input.mayStartRun && !input.mayStartRun()) {
    return { trackedSeasonId: state.season.id, status: "skipped_active" };
  }
  const reservation = await input.repository.reserveWorkflowRun({
    accountId: state.accountId,
    connectedStorageId: state.connectedStorageId,
    title: state.title,
    season: state.season,
    workflowRun: {
      id: workflowRunId,
      kind: "movie_init",
      status: "running",
      trackedSeasonId: state.season.id,
      startedAt,
      finishedAt: null,
      auditEvents: [
        {
          type: "movie_patrol_scheduled",
          message: "Scheduled movie patrol reserved",
        },
      ],
    },
    episodes: state.episodes,
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
    // Same as the TV patrol: a replace or a leftover recovery queued after the filter.
    blockIfTitleHasActiveKinds: ["replace_request", "staging_recovery"],
    // …and an untrack after the sweep read the film.
    requireTrackedSeason: true,
    ...(staleActiveRunStartedBefore === null
      ? {}
      : { staleActiveRunStartedBefore, staleFinishedAt: startedAt }),
  });
  if (reservation.status === "not_tracked") {
    return { trackedSeasonId: state.season.id, status: "skipped_untracked" };
  }
  if (reservation.status !== "reserved") {
    return { trackedSeasonId: state.season.id, status: "skipped_active" };
  }

  const runOnce = (onBeforePersist: () => void) =>
    runMovieAcquisitionV2AndPersist({
      title: state.title,
      onBeforePersist,
      categoryParentId: moviesParent,
      resourceProvider: deps.resourceProvider,
      ...(deps.metadataProvider ? { metadataProvider: deps.metadataProvider } : {}),
      storage: deps.storage,
      model: deps.model,
      repository: input.repository,
      accountId: state.accountId,
      connectedStorageId: state.connectedStorageId,
      ...(deps.preferredLanguage === undefined
        ? {}
        : { preferredLanguage: deps.preferredLanguage }),
      ...(deps.qualityPreference === undefined
        ? {}
        : { qualityPreference: deps.qualityPreference }),
      ...(deps.selectionPreference === undefined
        ? {}
        : { selectionPreference: deps.selectionPreference }),
      ...(deps.storageProvider === undefined
        ? {}
        : { storageProvider: deps.storageProvider }),
      ...(deps.assrtToken === undefined
        ? {}
        : { assrtToken: deps.assrtToken }),
      ...(deps.subtitleConfig === undefined
        ? {}
        : { subtitleConfig: deps.subtitleConfig }),
      ...(deps.jevJudge === undefined
        ? {}
        : { jevJudge: deps.jevJudge }),
      ...(deps.agentMemory === undefined
        ? {}
        : { agentMemory: deps.agentMemory }),
        // Web-reference tools, same per-account resolution as memory.
        ...(deps.titleResearch === undefined
          ? {}
          : { titleResearch: deps.titleResearch }),
      ...(deps.drives === undefined ? {} : { drives: deps.drives }),
      // Reported in the sweep's daily digest, like the shows, not pushed on its own.
      notice: { trigger: "scheduled", routineIfNothingReplaced: false },
      workflowRun: { id: workflowRunId, startedAt, finishedAt: null },
      now,
    });

  try {
    const result = await runPatrolWithRetry(runOnce, input, reservation.snapshot, now);
    if (result === PATROL_RESERVATION_LOST) return { trackedSeasonId: state.season.id, status: "skipped_active" };
    return {
      trackedSeasonId: state.season.id,
      status: "ran",
      workflowRunId,
      workflowStatus: result.status,
    };
  } catch (error) {
    return persistPatrolFailure(input, reservation.snapshot, error, deps.llmConfig, now);
  }
}

function staleStartedBefore(
  nowIso: string,
  timeoutMs: number | undefined,
): string | null {
  if (timeoutMs === undefined) {
    return null;
  }
  if (timeoutMs <= 0) {
    throw new Error("staleActiveRunTimeoutMs must be positive");
  }
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid now timestamp: ${nowIso}`);
  }
  return new Date(nowMs - timeoutMs).toISOString();
}

/**
 * The V2 directory lifecycle must verify-or-create the library category parent
 * (Movies/TV/Anime); a missing parent is a misconfiguration, not a silent
 * account-root fallback (fail loud — see acquisition-hard-details).
 */
export function requireCategoryParent(parent: string | undefined): string {
  if (parent === undefined || parent === "") {
    throw new Error(
      "MEDIA_TRACK_CATEGORY_PARENT_REQUIRED: a library category parent (Movies/TV/Anime) is required for directory verify-or-create",
    );
  }
  return parent;
}

export async function runQueuedMovieAcquisition(input: {
  repository: WorkflowRepository;
  resourceProvider: ResourceProvider;
  storage: StorageExecutor;
  model: LanguageModel;
  /** Config that built `model` (failure-copy only — see AccountWorkerContext.llmConfig). */
  llmConfig?: { baseURL?: string; modelId?: string };
  preferredLanguage?: string;
  qualityPreference?: "high" | "medium";
  selectionPreference?: string;
  /** Web-reference tools for the agent (see TitleResearchOptions). */
  titleResearch?: TitleResearchOptions;
  moviesParentDirectoryId: string;
  now?: () => string;
  /** §7: resolve the claimed run's per-account 115 creds + landing CIDs. */
  resolveAccountContext?: ResolveAccountWorkerContext;
  onAuthErrorFreeze?: (storageId: string, reason: string) => Promise<void>;
  mayStartRun?: MayStartRun;
  /** The worker's drive filter and claim callback when queued runs go side by side. */
  claim?: QueueClaimOptions;
}): Promise<QueuedType2WorkerResult> {
  const now = input.now ?? (() => new Date().toISOString());
  if (input.mayStartRun && !input.mayStartRun()) {
    return { status: "idle" };
  }
  const claimed = await claimNextQueuedRun(input.repository, "movie_init", now(), input.claim);
  if (!claimed) {
    return { status: "idle" };
  }
  // As in runQueuedType2Workflow: the config of the model this run ended up using.
  let resolvedLlmConfig: { baseURL?: string; modelId?: string } | undefined;
  // Inside the try: a throw here (drive gone, settings cleared, a DB blip) must end the
  // claimed run through the failure handler, not leave it "running".
  try {
    const deps = await resolveWorkerDeps(
      input.resolveAccountContext,
      claimed.accountId,
      claimed.connectedStorageId,
      input,
    );
    resolvedLlmConfig = deps.llmConfig;
    const request = {
      title: claimed.title,
      categoryParentId:
        deps.moviesParentDirectoryId ?? input.moviesParentDirectoryId,
      resourceProvider: deps.resourceProvider,
      ...(deps.metadataProvider ? { metadataProvider: deps.metadataProvider } : {}),
      storage: deps.storage,
      model: deps.model,
      repository: input.repository,
      accountId: claimed.accountId,
      connectedStorageId: claimed.connectedStorageId,
      ...(deps.preferredLanguage === undefined
        ? {}
        : { preferredLanguage: deps.preferredLanguage }),
      ...(deps.qualityPreference === undefined
        ? {}
        : { qualityPreference: deps.qualityPreference }),
      ...(deps.selectionPreference === undefined
        ? {}
        : { selectionPreference: deps.selectionPreference }),
      ...(deps.storageProvider === undefined
        ? {}
        : { storageProvider: deps.storageProvider }),
      ...(deps.assrtToken === undefined
        ? {}
        : { assrtToken: deps.assrtToken }),
      ...(deps.subtitleConfig === undefined
        ? {}
        : { subtitleConfig: deps.subtitleConfig }),
      ...(deps.jevJudge === undefined
        ? {}
        : { jevJudge: deps.jevJudge }),
      ...(deps.agentMemory === undefined
        ? {}
        : { agentMemory: deps.agentMemory }),
        // Web-reference tools, same per-account resolution as memory.
        ...(deps.titleResearch === undefined
          ? {}
          : { titleResearch: deps.titleResearch }),
      ...(deps.drives === undefined ? {} : { drives: deps.drives }),
      workflowRun: {
        id: claimed.workflowRun.id,
        ...(explicitDrive(claimed) && { pinned: true }),
        startedAt: claimed.workflowRun.startedAt,
        finishedAt: null,
      },
      now,
    };
    const result = claimed.workflowRun.repair ? await runCopyRepairAndPersist(request, claimed)
      : await runMovieAcquisitionV2AndPersist(request);
    return {
      status: "ran",
      workflowRunId: claimed.workflowRun.id,
      workflowStatus: result.status,
    };
  } catch (error) {
    const handled = await handleWorkflowRunFailure({
      claimed,
      error,
      repository: input.repository,
      now,
      ...(resolvedLlmConfig === undefined ? {} : { llmConfig: resolvedLlmConfig }),
      ...(input.onAuthErrorFreeze === undefined
        ? {}
        : { onAuthErrorFreeze: input.onAuthErrorFreeze }),
    });
    return handled.status === "auto_requeued"
      ? { status: "ran", workflowRunId: handled.workflowRunId, workflowStatus: "queued" }
      : { status: "failed", workflowRunId: handled.workflowRunId, errorMessage: handled.errorMessage };
  }
}

export async function runQueuedSeriesInitialization(input: {
  repository: WorkflowRepository;
  resourceProvider: ResourceProvider;
  storage: StorageExecutor;
  model: LanguageModel;
  /** Config that built `model` (failure-copy only — see AccountWorkerContext.llmConfig). */
  llmConfig?: { baseURL?: string; modelId?: string };
  preferredLanguage?: string;
  qualityPreference?: "high" | "medium";
  selectionPreference?: string;
  /** Web-reference tools for the agent (see TitleResearchOptions). */
  titleResearch?: TitleResearchOptions;
  storageParentDirectoryId: string;
  /** Separate landing parent for anime, so the 动漫 shelf is physically its own
   *  tree on 115 and never mixed into the TV shows directory. */
  animeStorageParentDirectoryId?: string;
  now?: () => string;
  /** §7: resolve the claimed run's per-account 115 creds + landing CIDs. */
  resolveAccountContext?: ResolveAccountWorkerContext;
  onAuthErrorFreeze?: (storageId: string, reason: string) => Promise<void>;
  mayStartRun?: MayStartRun;
  /** The worker's drive filter and claim callback when queued runs go side by side. */
  claim?: QueueClaimOptions;
}): Promise<QueuedType2WorkerResult> {
  const now = input.now ?? (() => new Date().toISOString());
  if (input.mayStartRun && !input.mayStartRun()) {
    return { status: "idle" };
  }
  const claimed = await claimNextQueuedRun(input.repository, "type1_package_init", now(), input.claim);
  if (!claimed) {
    return { status: "idle" };
  }
  const queuedEvent = claimed.workflowRun.auditEvents.find(
    (event) => event.type === "series_init_queued",
  );
  const seasons = (queuedEvent?.data?.["seasons"] ??
    []) as AcquisitionSeasonScope[];

  // As in runQueuedType2Workflow: the config of the model this run ended up using.
  let resolvedLlmConfig: { baseURL?: string; modelId?: string } | undefined;
  // Inside the try, as in the other queued runners.
  try {
    const deps = await resolveWorkerDeps(
      input.resolveAccountContext,
      claimed.accountId,
      claimed.connectedStorageId,
      input,
    );
    resolvedLlmConfig = deps.llmConfig;
    if (seasons.length === 0) {
      throw new Error(
        "Queued series initialization run is missing its season metadata",
      );
    }
    const request = {
      title: claimed.title,
      seasons,
      categoryParentId: requireCategoryParent(
        storageParentForTitle(
          claimed.title,
          deps.storageParentDirectoryId,
          deps.animeStorageParentDirectoryId,
        ),
      ),
      seasonQualityRecord: claimed.season.qualityPreference,
      resourceProvider: deps.resourceProvider,
      ...(deps.metadataProvider ? { metadataProvider: deps.metadataProvider } : {}),
      storage: deps.storage,
      model: deps.model,
      repository: input.repository,
      accountId: claimed.accountId,
      connectedStorageId: claimed.connectedStorageId,
      ...(deps.preferredLanguage === undefined
        ? {}
        : { preferredLanguage: deps.preferredLanguage }),
      ...(deps.qualityPreference === undefined
        ? {}
        : { qualityPreference: deps.qualityPreference }),
      ...(deps.selectionPreference === undefined
        ? {}
        : { selectionPreference: deps.selectionPreference }),
      ...(deps.storageProvider === undefined
        ? {}
        : { storageProvider: deps.storageProvider }),
      ...(deps.assrtToken === undefined
        ? {}
        : { assrtToken: deps.assrtToken }),
      ...(deps.subtitleConfig === undefined
        ? {}
        : { subtitleConfig: deps.subtitleConfig }),
      ...(deps.jevJudge === undefined
        ? {}
        : { jevJudge: deps.jevJudge }),
      ...(deps.agentMemory === undefined
        ? {}
        : { agentMemory: deps.agentMemory }),
        // Web-reference tools, same per-account resolution as memory.
        ...(deps.titleResearch === undefined
          ? {}
          : { titleResearch: deps.titleResearch }),
      ...(deps.drives === undefined ? {} : { drives: deps.drives }),
      workflowRun: {
        id: claimed.workflowRun.id,
        ...(explicitDrive(claimed) && { pinned: true }),
        startedAt: claimed.workflowRun.startedAt,
        finishedAt: null,
      },
      now,
    };
    if (claimed.workflowRun.repair) {
      const result = await runCopyRepairAndPersist(request, claimed);
      return { status: "ran", workflowRunId: claimed.workflowRun.id, workflowStatus: result.status };
    }
    const result = await runSeriesInitializationV2AndPersist(request);
    // Finalize the claimed lock run itself; it doubles as season 1's summary
    // record (same tracked season and episode state as the persisted _s1 run).
    const firstSeason = result.seasons[0];
    await input.repository.saveWorkflowRunSnapshot({
      accountId: claimed.accountId,
      connectedStorageId: claimed.connectedStorageId,
      title: claimed.title,
      season: firstSeason?.season ?? claimed.season,
      workflowRun: {
        ...claimed.workflowRun,
        status: result.status,
        finishedAt: now(),
        auditEvents: [
          ...claimed.workflowRun.auditEvents,
          ...result.auditEvents,
        ],
      },
      episodes: firstSeason?.episodes ?? [],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    return {
      status: "ran",
      workflowRunId: claimed.workflowRun.id,
      workflowStatus: result.status,
    };
  } catch (error) {
    const handled = await handleWorkflowRunFailure({
      claimed,
      error,
      repository: input.repository,
      now,
      ...(resolvedLlmConfig === undefined ? {} : { llmConfig: resolvedLlmConfig }),
      ...(input.onAuthErrorFreeze === undefined
        ? {}
        : { onAuthErrorFreeze: input.onAuthErrorFreeze }),
    });
    return handled.status === "auto_requeued"
      ? { status: "ran", workflowRunId: handled.workflowRunId, workflowStatus: "queued" }
      : { status: "failed", workflowRunId: handled.workflowRunId, errorMessage: handled.errorMessage };
  }
}
