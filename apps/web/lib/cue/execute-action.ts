import { loadCueWorkspace } from "./cue-workspace";
import { randomUUID } from "node:crypto";
import type { LanguageModel } from "ai";
import {
  MUSE_TOOL_CALL_SETTING_PREFIX,
  createAgentModel,
  currentEpisodeCodes,
  loadEpisodeCopies,
  createSubtitleProviderFromConfig,
  episodeCode,
  hasAnySubtitleSource,
  ingestAssrtSubtitlePackage,
  ingestUploadedSubtitlePayload,
  llmConfigError,
  normalizeTitleIntentNote,
  parseDurableMuseToolCallSetting,
  userMessageDrive,
  type DurableMuseToolCallRecord,
  type DurableMuseToolCallUncertainResult,
  type MediaType,
  type WorkflowScope,
} from "@media-track/workflow";
import { z } from "zod";
import { resolveMessageWorksWithStates } from "../user-message-server";
import { subtitleRoot, wakeProgressSync } from "../sync/v2-access";
import { isMediarySyncEnabled, isMediarySyncQuarantined } from "../sync";
import { describeAcquisitionReceipt, isRemoteAcquisitionReceipt, QUARANTINED_ACQUISITION_MESSAGE } from "../sync/acquisition-router";
import {
  buildReplacementDiscoveryGuard,
  checkQueueDiscovery,
  getAccountScopedSettings,
  getAccountSubtitleConfig,
  getWorkflowRepository,
  queueCandidateSeries,
  queueCandidateTracking,
  queueReplaceForWork,
  resolveAgentModelConfig,
  resolveQueueStorage,
} from "../workflow-runtime";
import { MUSE_ATTACHMENT_ID_RE } from "./attachments-shared";
import { readMuseAttachment } from "./attachments-store";
import { checkCueMovieResources, checkCueResources } from "./resource-check";
import { rankSubtitleCandidates } from "./subtitle-pick";
import { hasSubtitleEpisodeSeason, SUBTITLE_EPISODE_SEASON_REQUIRED } from "./shared";
import { setupForRefusal, type SourceSetup } from "./source-setup";

export const MuseActionTypeSchema = z.enum([
  "acquire_movie",
  "acquire_series",
  "replace_source",
  "fetch_subtitles",
  "mount_subtitle",
]);

export type MuseActionType = z.infer<typeof MuseActionTypeSchema>;

export const MuseActionInputSchema = z.object({
  action: MuseActionTypeSchema,
  tmdbId: z.number().int().positive(),
  mediaType: z.enum(["movie", "tv", "anime"]),
  title: z.string().min(1).max(200),
  candidateId: z.string().max(120).optional(),
  reason: z.string().max(500).optional(),
  storageId: z.string().max(120).optional(),
  seasonNumber: z.number().int().min(0).max(200).optional(),
  episodeNumber: z.number().int().min(1).max(9999).optional(),
  fillMissing: z.boolean().optional(),
  attachmentIds: z.array(z.string().regex(MUSE_ATTACHMENT_ID_RE)).min(1).max(3).optional(),
  episodeCode: z.string().regex(/^S\d{2}E\d{2,4}$/).optional(),
  conditional: z.boolean().optional(),
}).refine((input) => input.action !== "fetch_subtitles" || hasSubtitleEpisodeSeason(input), {
  path: ["seasonNumber"], message: SUBTITLE_EPISODE_SEASON_REQUIRED,
});

export type MuseActionInput = z.infer<typeof MuseActionInputSchema>;

export interface MuseActionExecutionResult {
  ok: boolean;
  status: string;
  httpStatus: number;
  message: string;
  landedCount?: number | undefined;
  deduplicated?: boolean | undefined;
  sourceSetup?: SourceSetup;
}

interface CachedExecution {
  result: MuseActionExecutionResult;
  expiresAt: number;
}

const IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;
const IN_PROGRESS_LEASE_MS = 3 * 60 * 1000;
const IDEMPOTENCY_MAX_ENTRIES = 500;
const completedByKey = new Map<string, CachedExecution>();
const inFlightByKey = new Map<string, Promise<MuseActionExecutionResult>>();

/**
 * Bind idempotency strictly to `(toolCallId, action, tmdbId)` so an upstream LLM provider
 * reusing a `toolCallId` across two different titles/actions can NEVER silently suppress
 * the second movie's operation!
 */
export function buildMuseActionToolCallKey(
  toolCallId: string,
  action: MuseActionType,
  tmdbId: number,
): string {
  return `${toolCallId}:${action}:${tmdbId}`;
}

function durableToolCallKey(compositeToolCallKey: string): string {
  return `${MUSE_TOOL_CALL_SETTING_PREFIX}${compositeToolCallKey}`;
}

/** A client-carried side panel can resend an old signed card. A denial must
 * consume the same durable claim as approval, without running any side effect. */
export async function denyCueAction(accountId: string, callId: string, action: MuseActionType, tmdbId: number) {
  const key = durableToolCallKey(buildMuseActionToolCallKey(callId, action, tmdbId));
  const denied: DurableMuseToolCallRecord = {
    state: "done", token: randomUUID(), expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
    result: { ok: false, status: "denied", httpStatus: 409, message: "已取消本次操作。" },
  };
  const repo = getWorkflowRepository();
  for (let attempt = 0; attempt < 6; attempt++) {
    const raw = await repo.getAccountSetting(accountId, key);
    if (raw !== null) {
      const current = parseDurableMuseToolCallSetting(raw);
      if (current?.state === "done" && current.result.status === "denied") return true;
      if (current?.state !== "released") return false;
    }
    if (await repo.compareAndSetAccountSetting(accountId, key, raw, JSON.stringify(denied))) return true;
  }
  const current = parseDurableMuseToolCallSetting(await repo.getAccountSetting(accountId, key) ?? "");
  return current?.state === "done" && current.result.status === "denied";
}

export function clearMuseActionIdempotencyCacheForTests(): void {
  completedByKey.clear();
  inFlightByKey.clear();
}

function pruneIdempotencyCache(now: number): void {
  for (const [k, entry] of completedByKey) {
    if (entry.expiresAt <= now) completedByKey.delete(k);
  }
  while (completedByKey.size > IDEMPOTENCY_MAX_ENTRIES) {
    const oldestKey = completedByKey.keys().next().value;
    if (oldestKey === undefined) break;
    completedByKey.delete(oldestKey);
  }
}

/**
 * Atomically claim `toolCallId` on its dedicated single repository key (`muse:tool_call:<id>`)
 * via single-key CAS BEFORE running any side effect.
 * - Single-key linearizability: no dictionary capacity cap, no cross-key race, no post-CAS read.
 * - Shares `parseDurableMuseToolCallSetting` with repository pruning so malformed records are
 *   uniformly treated as fail-closed and never pruned.
 * - Permanent `aborted_uncertain` records never expire and are never evicted.
 */
async function claimDurableToolCall(
  accountId: string,
  toolCallId: string,
  now: number,
): Promise<
  | { kind: "claimed"; token: string }
  | { kind: "done"; result: MuseActionExecutionResult }
  | { kind: "aborted_uncertain"; result: MuseActionExecutionResult }
  | { kind: "in_progress" }
  | { kind: "conflict" }
> {
  const token = randomUUID();
  const key = durableToolCallKey(toolCallId);
  try {
    const repo = getWorkflowRepository();
    for (let attempt = 0; attempt < 6; attempt++) {
      const raw = await repo.getAccountSetting(accountId, key);
      if (raw !== null) {
        const existing = parseDurableMuseToolCallSetting(raw);
        if (!existing) {
          // Malformed or empty non-null lock record: fail closed rather than allowing re-execution!
          return { kind: "aborted_uncertain", result: abortedInFlightResult() };
        }
        if (existing.state === "aborted_uncertain") {
          return { kind: "aborted_uncertain", result: existing.result };
        }
        if (existing.state === "in_progress") {
          if (existing.expiresAt > now) return { kind: "in_progress" };
          if (toolCallId.startsWith("cue-intent:")) {
            const uncertain = abortedInFlightResult();
            const wonUncertain = await repo.compareAndSetAccountSetting(
              accountId,
              key,
              raw,
              JSON.stringify({ state: "aborted_uncertain", result: uncertain } satisfies DurableMuseToolCallRecord),
            );
            if (wonUncertain) return { kind: "aborted_uncertain", result: uncertain };
            continue;
          }
        }
        if (existing.state === "done" && existing.expiresAt > now) {
          return { kind: "done", result: existing.result };
        }
      }
      const next: DurableMuseToolCallRecord = {
        state: "in_progress",
        token,
        expiresAt: now + (toolCallId.startsWith("cue-intent:") ? IDEMPOTENCY_TTL_MS : IN_PROGRESS_LEASE_MS),
      };
      const won = await repo.compareAndSetAccountSetting(accountId, key, raw, JSON.stringify(next));
      if (won) return { kind: "claimed", token };
    }
    return { kind: "conflict" };
  } catch {
    return { kind: "conflict" };
  }
}

async function renewDurableToolCallLease(
  accountId: string,
  toolCallId: string,
  token: string,
): Promise<boolean> {
  const key = durableToolCallKey(toolCallId);
  try {
    const repo = getWorkflowRepository();
    for (let attempt = 0; attempt < 4; attempt++) {
      const raw = await repo.getAccountSetting(accountId, key);
      if (raw === null) return false;
      const cur = parseDurableMuseToolCallSetting(raw);
      if (!cur || cur.state !== "in_progress" || cur.token !== token) return false;
      const next: DurableMuseToolCallRecord = {
        state: "in_progress",
        token,
        expiresAt: Math.max(cur.expiresAt + 1, Date.now() + IN_PROGRESS_LEASE_MS),
      };
      const won = await repo.compareAndSetAccountSetting(accountId, key, raw, JSON.stringify(next));
      if (won) return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function settleDurableToolCall(
  accountId: string,
  toolCallId: string,
  token: string,
  outcome:
    | { kind: "done"; result: MuseActionExecutionResult }
    | { kind: "aborted_uncertain"; result: DurableMuseToolCallUncertainResult }
    | { kind: "release" },
  now: number,
): Promise<void> {
  const key = durableToolCallKey(toolCallId);
  try {
    const repo = getWorkflowRepository();
    for (let attempt = 0; attempt < 6; attempt++) {
      const raw = await repo.getAccountSetting(accountId, key);
      if (raw === null) return;
      const cur = parseDurableMuseToolCallSetting(raw);
      // Strictly require matching in_progress state & exact unique token for ALL transitions
      // so an evicted worker whose lease lapsed can NEVER overwrite a newer worker's state!
      if (!cur || cur.state !== "in_progress" || cur.token !== token) return;
      const next: DurableMuseToolCallRecord =
        outcome.kind === "done"
          ? { state: "done", token, result: outcome.result, expiresAt: now + IDEMPOTENCY_TTL_MS }
          : outcome.kind === "aborted_uncertain"
            ? { state: "aborted_uncertain", result: outcome.result }
            : { state: "released", token };
      const won = await repo.compareAndSetAccountSetting(accountId, key, raw, JSON.stringify(next));
      if (won) {
        if (outcome.kind === "release" || outcome.kind === "done") {
          await repo.pruneExpiredMuseToolCallSettings?.(accountId, now).catch(() => undefined);
        }
        return;
      }
    }
  } catch {
    // best-effort settle; lease expires automatically if worker crashes
  }
}

/**
 * Shared, idempotent domain action executor used by:
 * 1. AI SDK v6 native `needsApproval: true` Muse tools (`acquireMovie` / `acquireSeries` / `replaceSource` / `fetchSubtitles`)
 * 2. Verified `POST /api/cue/confirm` and `queueSpaceFillAction`
 * 3. External channel turns (Telegram / WeChat) after user inline approval
 *
 * Keying by `(accountId, toolCallId)` with token-owned pre-execution repository CAS reservation
 * guarantees that double-clicks, restarts, or multi-worker retries never enqueue duplicate actions.
 */
export async function executeMuseAction(params: {
  input: MuseActionInput;
  accountId: string;
  scope: WorkflowScope;
  toolCallId?: string | undefined;
  signal?: AbortSignal | undefined;
  model?: LanguageModel | undefined;
  allowProxyStreams?: boolean | undefined;
}): Promise<MuseActionExecutionResult> {
  const { accountId, scope, toolCallId, signal, model, allowProxyStreams } = params;
  // The series queue always covers *all* seasons. An approved single-episode
  // fill must use the same scoped path as a verified direct request.
  const input = params.input.action === "acquire_series" && params.input.episodeNumber !== undefined
    ? { ...params.input, action: "replace_source" as const, fillMissing: true } : params.input;
  if (input.fillMissing && (!input.seasonNumber || !input.episodeNumber || input.mediaType === "movie")) {
    return { ok: false, status: "invalid_episode", httpStatus: 400, message: "请指定要补的季和集。" };
  }
  if (input.action === "fetch_subtitles" && !hasSubtitleEpisodeSeason(input)) {
    return { ok: false, status: "invalid_subtitle_scope", httpStatus: 400, message: SUBTITLE_EPISODE_SEASON_REQUIRED };
  }
  if (signal?.aborted) {
    return {
      ok: false,
      status: "lease_lost",
      httpStatus: 503,
      message: "确认已中断，未执行。请刷新查看最新状态。",
    };
  }
  const rawToolCallId = toolCallId?.trim() || null;
  const cleanToolCallId = rawToolCallId
    ? buildMuseActionToolCallKey(rawToolCallId, input.action, input.tmdbId)
    : null;
  const dedupKey = cleanToolCallId ? `${accountId}:${cleanToolCallId}` : null;

  let claimToken: string | null = null;
  if (dedupKey && cleanToolCallId) {
    const now = Date.now();
    const cached = completedByKey.get(dedupKey);
    if (cached && cached.expiresAt > now) {
      return { ...cached.result, deduplicated: true };
    }
    const existingFlight = inFlightByKey.get(dedupKey);
    if (existingFlight) {
      return existingFlight;
    }
    const claim = await claimDurableToolCall(accountId, cleanToolCallId, now);
    if (claim.kind === "done") {
      completedByKey.set(dedupKey, { result: claim.result, expiresAt: now + IDEMPOTENCY_TTL_MS });
      return { ...claim.result, deduplicated: true };
    }
    if (claim.kind === "aborted_uncertain") {
      return claim.result;
    }
    if (claim.kind === "in_progress") {
      return {
        ok: false,
        status: "already_in_progress",
        httpStatus: 409,
        message: "这次请求正在处理中，不用重复提交。",
      };
    }
    if (claim.kind === "conflict") {
      return {
        ok: false,
        status: "claim_conflict",
        httpStatus: 503,
        message: "操作状态暂时繁忙，请稍后重试。",
      };
    }
    claimToken = claim.token;
  }

  const leaseAbort = new AbortController();
  const onParentAbort = () => leaseAbort.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      leaseAbort.abort(signal.reason);
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  let sideEffectStarted = false;
  const markSideEffectStarted = () => {
    sideEffectStarted = true;
  };
  const runPromise = performMuseAction(input, accountId, scope, leaseAbort.signal, markSideEffectStarted, {
    model,
    allowProxyStreams,
  });
  if (dedupKey) {
    inFlightByKey.set(dedupKey, runPromise);
  }
  const leaseHeartbeat =
    claimToken && cleanToolCallId
      ? setInterval(() => {
          void renewDurableToolCallLease(accountId, cleanToolCallId, claimToken).then((renewed) => {
            if (!renewed) {
              leaseAbort.abort(new Error("durable_tool_lease_lost"));
            }
          });
        }, 45_000)
      : null;
  leaseHeartbeat?.unref?.();

  try {
    const result = await runPromise;
    if (dedupKey && cleanToolCallId && claimToken) {
      const now = Date.now();
      if (result.ok) {
        pruneIdempotencyCache(now);
        completedByKey.set(dedupKey, { result, expiresAt: now + IDEMPOTENCY_TTL_MS });
        await settleDurableToolCall(accountId, cleanToolCallId, claimToken, { kind: "done", result }, now);
      } else if (sideEffectStarted && (leaseAbort.signal.aborted || result.status === "lease_lost")) {
        // A side effect was ALREADY in flight when ownership/budget aborted — lock the durable
        // entry as `aborted_uncertain` instead of releasing so retries cannot duplicate it!
        const uncertain = abortedInFlightResult();
        await settleDurableToolCall(
          accountId,
          cleanToolCallId,
          claimToken,
          { kind: "aborted_uncertain", result: uncertain },
          now,
        );
        return uncertain;
      } else {
        await settleDurableToolCall(accountId, cleanToolCallId, claimToken, { kind: "release" }, now);
      }
    } else if (!result.ok && sideEffectStarted && (leaseAbort.signal.aborted || result.status === "lease_lost")) {
      return abortedInFlightResult();
    }
    return result;
  } catch (err) {
    if (claimToken && cleanToolCallId) {
      if (sideEffectStarted && (leaseAbort.signal.aborted || cleanToolCallId?.startsWith("cue-intent:"))) {
        await settleDurableToolCall(
          accountId,
          cleanToolCallId,
          claimToken,
          { kind: "aborted_uncertain", result: abortedInFlightResult() },
          Date.now(),
        );
        return abortedInFlightResult();
      } else {
        await settleDurableToolCall(accountId, cleanToolCallId, claimToken, { kind: "release" }, Date.now());
      }
    }
    throw err;
  } finally {
    if (leaseHeartbeat) clearInterval(leaseHeartbeat);
    if (signal) signal.removeEventListener("abort", onParentAbort);
    if (dedupKey) {
      inFlightByKey.delete(dedupKey);
    }
  }
}

function leaseLostResult(): MuseActionExecutionResult {
  return {
    ok: false,
    status: "lease_lost",
    httpStatus: 503,
    message: "确认已中断，操作已停止。请刷新查看最新状态。",
  };
}

function abortedInFlightResult(): DurableMuseToolCallUncertainResult {
  return {
    ok: false,
    status: "aborted_in_flight",
    httpStatus: 503,
    message: "还不能确认这次操作的结果。已暂停重试，避免重复派单，请在动态或片库中查看。",
  };
}

async function performMuseAction(
  input: MuseActionInput,
  accountId: string,
  scope: WorkflowScope,
  signal?: AbortSignal,
  markSideEffectStarted?: () => void,
  options?: { model?: LanguageModel | undefined; allowProxyStreams?: boolean | undefined },
): Promise<MuseActionExecutionResult> {
  if (signal?.aborted) return leaseLostResult();
  const { action, tmdbId, mediaType, title, reason, storageId, seasonNumber } = input;
  const repo = getWorkflowRepository();

  // Resolve target drive: explicit override must belong to the account.
  // Unspecified acquisitions stay in multi-drive auto mode (never inherit a browsing workspace default).
  // Replacements keep the workspace drive scope so they never silently mutate another drive's copy.
  const isAcquisition = action === "acquire_movie" || action === "acquire_series";
  let targetStorageId: string | null = isAcquisition ? null : (scope.connectedStorageId ?? null);
  if (storageId && storageId.trim()) {
    const storages = await repo.listConnectedStorages(accountId);
    const matched = storages.find((s) => s.id === storageId.trim());
    if (!matched) {
      return {
        ok: false,
        status: "invalid_storage",
        httpStatus: 400,
        message: "指定的目标网盘不存在或无访问权限，请重新选择网盘。",
      };
    }
    targetStorageId = matched.id;
  }

  const effectiveScope: WorkflowScope = {
    accountId,
    connectedStorageId: targetStorageId,
  };

  const rawCandidateId = input.candidateId?.trim() ?? "";
  let candidateId: string;
  if (action === "acquire_series" || (action !== "acquire_movie" && mediaType !== "movie")) {
    const season = seasonNumber ?? 1;
    if (/^tmdb_tv_\d+_s\d+$/.test(rawCandidateId)) {
      candidateId = rawCandidateId;
    } else if (/^tmdb_tv_(\d+)$/.test(rawCandidateId)) {
      candidateId = `${rawCandidateId}_s${season}`;
    } else {
      candidateId = `tmdb_tv_${tmdbId}_s${season}`;
    }
  } else {
    candidateId = rawCandidateId || `tmdb_movie_${tmdbId}`;
  }

  if (action === "acquire_movie" || action === "acquire_series" || action === "replace_source") {
    if (await isMediarySyncQuarantined(accountId, repo)) return { ok: false, status: "unsupported", httpStatus: 409, message: QUARANTINED_ACQUISITION_MESSAGE };
    if (input.conditional === true && (action === "acquire_movie" || action === "acquire_series" || input.fillMissing === true)) {
      let checkModel = options?.model;
      if (!checkModel) {
        try {
          const llmCfg = await resolveAgentModelConfig(getAccountScopedSettings(accountId, repo), "cue");
          if (!llmConfigError(llmCfg)) {
            checkModel = createAgentModel({
              ...llmCfg,
              providerName: "mediary-cue-conditional",
              ssrfPolicy: llmCfg.ssrfPolicy ?? { blockPrivateAndLoopback: false, requireHttps: false },
            });
          }
        } catch {
          checkModel = undefined;
        }
      }
      const noSourceResult = async (source?: Parameters<typeof setupForRefusal>[3]): Promise<MuseActionExecutionResult> => ({
        ok: false,
        status: "no_resource_for_conditional",
        httpStatus: 409,
        message: "暂未查到可用片源，按你的要求没有下单。",
        ...await setupForRefusal(repo, accountId, targetStorageId, source),
      });
      if (!checkModel) return noSourceResult();
      const checkOptions = {
        accountId,
        repo,
        storageId: targetStorageId,
        model: checkModel,
        signal: signal ?? new AbortController().signal,
        allowProxyStreams: options?.allowProxyStreams ?? false,
      };
      const checked = mediaType === "movie"
        ? await checkCueMovieResources({
            ...checkOptions,
            target: { tmdbId, mediaType: "movie", title },
          })
        : await checkCueResources({
            ...checkOptions,
            target: {
              tmdbId,
              mediaType,
              seasonNumber: seasonNumber ?? 1,
              ...(input.episodeNumber !== undefined ? { episodeNumber: input.episodeNumber } : {}),
            },
            verifiedMedia: { title },
          });
      if (signal?.aborted) return leaseLostResult();
      if (!("checkedAt" in checked)) return noSourceResult();
      if (checked.busy) {
        return { ok: false, status: "already_running", httpStatus: 409, message: "这部作品正在处理，没重复派单。" };
      }
      if (checked.obtained && (mediaType === "movie" || input.fillMissing === true)) {
        return {
          ok: false,
          status: "already_tracked",
          httpStatus: 200,
          message: mediaType === "movie" ? "这部电影已在片库，没重复获取。" : "这一集已在片库，没重复获取。",
        };
      }
      if (checked.status !== "found" || checked.count < 1) {
        return noSourceResult();
      }
    }
    if (action !== "replace_source" && !await isMediarySyncEnabled(accountId, repo)) {
      const workspace = await resolveQueueStorage(accountId, targetStorageId, repo);
      const blocked = await checkQueueDiscovery(repo, accountId, workspace, targetStorageId);
      if (blocked) return { ok: false, status: "failed", httpStatus: 409, message: blocked.message,
        ...await setupForRefusal(repo, accountId, targetStorageId, blocked.code) };
    }
  }
  if (signal?.aborted) return leaseLostResult();

  if (action === "acquire_movie") {
    markSideEffectStarted?.();
    const note = normalizeTitleIntentNote(reason);
    const res = await queueCandidateTracking(candidateId, targetStorageId ?? undefined, accountId, { title, ...(note ? { note } : {}) });
    if (isRemoteAcquisitionReceipt(res)) return { ok: true, status: res.status, httpStatus: 202, message: describeAcquisitionReceipt(res) };
    const ok = res.status === "queued" || res.status === "already_tracked" || res.status === "already_running";
    const errMsg = res.status === "unsupported" ? res.message : undefined;
    const msg =
      res.status === "queued"
        ? `《${title}》已排队获取。`
        : res.status === "already_tracked"
          ? `《${title}》已经在你的片库里了。`
          : res.status === "already_running"
            ? `《${title}》正在后台处理中，无需重复入队。`
            : errMsg || `《${title}》暂时无法入队，请检查网盘连接状态。`;
    return { ok, status: res.status, httpStatus: ok ? 200 : 409, message: msg,
      ...(res.status === "unsupported" ? await setupForRefusal(repo, accountId, targetStorageId, res.code) : {}) };
  }

  if (action === "acquire_series") {
    markSideEffectStarted?.();
    const note = normalizeTitleIntentNote(reason);
    const res = await queueCandidateSeries(candidateId, targetStorageId ?? undefined, accountId, { title, mediaType, ...(note ? { note } : {}) });
    if (isRemoteAcquisitionReceipt(res)) return { ok: true, status: res.status, httpStatus: 202, message: describeAcquisitionReceipt(res) };
    const ok = res.status === "queued" || res.status === "already_tracked" || res.status === "already_running";
    const errMsg = res.status === "unsupported" ? res.message : undefined;
    const msg =
      res.status === "queued"
        ? `《${title}》全剧已排队获取。`
        : res.status === "already_tracked"
          ? `《${title}》已经在追更片库里了。`
          : res.status === "already_running"
            ? `《${title}》正在后台处理中，无需重复入队。`
            : errMsg || `《${title}》暂时无法加入追更队列，请检查网盘连接状态。`;
    return { ok, status: res.status, httpStatus: ok ? 200 : 409, message: msg,
      ...(res.status === "unsupported" ? await setupForRefusal(repo, accountId, targetStorageId, res.code) : {}) };
  }

  if (action === "replace_source") {
    const { works, states } = await resolveMessageWorksWithStates({
      repo,
      scope: effectiveScope,
      tmdbId,
      mediaType: mediaType === "movie" ? "movie" : "tv",
    });
    let work = works[0];
    const fill = input.fillMissing === true;
    if (fill && (mediaType === "movie" || !input.episodeNumber || !seasonNumber)) {
      return { ok: false, status: "invalid_episode", httpStatus: 400, message: "请指定要补的季和集。" };
    }
    const episodeTags = mediaType === "movie" ? ["MOVIE"] : [];
    let label = `《${title}》`;
    if (input.episodeNumber !== undefined || seasonNumber !== undefined) {
      const n = input.episodeNumber;
      if (mediaType === "movie" || seasonNumber === undefined || !Number.isInteger(seasonNumber) ||
          seasonNumber < 1 || seasonNumber > 99 || n === undefined || !Number.isInteger(n) || n < 1 || n > 9999) {
        return { ok: false, status: "invalid_episode", httpStatus: 400, message: "请指定要换的季和集。" };
      }
      const tag = episodeCode(seasonNumber, n);
      label += `第 ${seasonNumber} 季第 ${n} 集`;
      const season = states.filter(row => row.season.seasonNumber === seasonNumber);
      const copies = await loadEpisodeCopies(repo, season.map(s => s.season.id));
      if (fill && currentEpisodeCodes(season, copies).has(tag)) {
        return { ok: true, status: "already_tracked", httpStatus: 200, message: `${label}已在片库，没重复获取。` };
      }
      // The first drive holding this show can be a different one from the drive
      // holding this episode. Never broaden a stale or ambiguous selection.
      const matches = works.filter(candidate => season.some(row =>
        userMessageDrive(row.connectedStorageId) === candidate.drive &&
        row.episodes.some(e => e.episodeCode === tag) && (fill || currentEpisodeCodes([row], copies).has(tag))));
      if (!matches.length) return { ok: false, status: "not_obtained", httpStatus: 409, message: `${label}在当前网盘没有可替换的版本。` };
      if (matches.length > 1) return { ok: false, status: "ambiguous_drive", httpStatus: 409, message: `${label}在多个网盘里都有，想换哪一个？` };
      work = matches[0];
      episodeTags.push(tag);
    } else if (works.length > 1) {
      return { ok: false, status: "ambiguous_drive", httpStatus: 409, message: `${label}在多个网盘里都有，想换哪一个？` };
    }
    if (!work) {
      return {
        ok: false,
        status: "not_tracked",
        httpStatus: 404,
        message: `《${title}》尚未在当前片库追踪，请先入库后再换源。`,
      };
    }
    if (episodeTags.length) {
      const pending = (await repo.listUserMessages(work)).find(m =>
        (m.status === "pending" || m.status === "processing") && m.episodeTags.includes(episodeTags[0]!));
      if (pending) return { ok: true, status: "already_running", httpStatus: 200, message: `${label}已有请求在处理，没重复派单。` };
    }
    if (!await isMediarySyncEnabled(accountId, repo)) {
      const eligibility = await buildReplacementDiscoveryGuard(repo)(work);
      if (!eligibility.allowed) return { ok: false, status: "failed", httpStatus: 409, message: eligibility.message,
        ...await setupForRefusal(repo, accountId, work.drive, eligibility.code) };
    }
    if (signal?.aborted) return leaseLostResult();
    markSideEffectStarted?.();
    const body = fill ? `只补缺少的${label}，保留已有文件。` :
      (reason ?? "").trim() || `请为《${title}》更换更清晰的画质或更稳定的片源版本`;
    const now = new Date().toISOString();
    const message = await repo.createUserMessage({ ...work, body, episodeTags, now,
      ...(input.episodeNumber ? { id: `msg_cue_${fill ? "fill" : "replace"}_${randomUUID()}` } : {}) });
    await repo.markUserMessagesUrgent({ ...work, now });
    const queued = await queueReplaceForWork(repo, work, { messageId: message.id, ...(seasonNumber !== undefined ? { seasonNumber, episodeTags } : {}) });
    if (isRemoteAcquisitionReceipt(queued)) return { ok: true, status: queued.status, httpStatus: 202, message: label + describeAcquisitionReceipt(queued) };
    if (queued.status === "unsupported") return { ok: false, status: "failed", httpStatus: 409, message: queued.message,
      ...await setupForRefusal(repo, accountId, work.drive, queued.code) };
    if (queued.status === "not_tracked") return { ok: false, status: queued.status, httpStatus: 409, message: `${label}已不再追踪，未排队。` };
    return {
      ok: true,
      status: queued.status,
      httpStatus: 200,
      message: queued.status === "already_running" ? `${label}的要求已登记，当前任务还在处理。` : `${label}已排队${fill ? "获取" : "换源"}。`,
    };
  }

  if (action === "mount_subtitle") {
    const trackedStates = await repo.listTrackedSeasonStates({
      accountId,
      connectedStorageId: null,
    });
    const matchedStates = trackedStates.filter(
      (st) =>
        st.title.tmdbId === tmdbId &&
        (mediaType === "movie" ? st.title.type === "movie" : st.title.type !== "movie"),
    );
    if (matchedStates.length === 0) {
      return {
        ok: false,
        status: "not_in_library",
        httpStatus: 404,
        message: `《${title}》还不在片库中，先获取后再挂字幕`,
      };
    }

    const authoritativeMediaType: MediaType = matchedStates[0]!.title.type;
    const rawAttachmentIds = input.attachmentIds ?? [];
    const uniqueAttachmentIds = [...new Set(rawAttachmentIds)];
    if (uniqueAttachmentIds.length === 0) {
      return {
        ok: false,
        status: "invalid_attachment",
        httpStatus: 400,
        message: "只能挂载你最近上传的字幕文件",
      };
    }

    const loadedAttachments: Array<{
      id: string;
      filename: string;
      bytes: Buffer;
    }> = [];
    for (const attId of uniqueAttachmentIds) {
      const loaded = await readMuseAttachment({ accountId, id: attId });
      if (!loaded || loaded.descriptor.kind !== "subtitle") {
        return {
          ok: false,
          status: "invalid_attachment",
          httpStatus: 400,
          message: "只能挂载你最近上传的字幕文件",
        };
      }
      loadedAttachments.push({
        id: attId,
        filename: loaded.descriptor.filename,
        bytes: loaded.bytes,
      });
    }

    if (signal?.aborted) return leaseLostResult();
    markSideEffectStarted?.();

    let totalLanded = 0;
    let totalDeduplicated = 0;
    let totalSkipped = 0;
    let uncertainCount = 0;
    let lastError: string | undefined;

    const passSeasonBounds =
      authoritativeMediaType !== "movie" && seasonNumber !== undefined;

    for (const att of loadedAttachments) {
      if (signal?.aborted) return abortedInFlightResult();
      const res = await ingestUploadedSubtitlePayload({
        repository: repo,
        accountId,
        tmdbId,
        mediaType: authoritativeMediaType,
        fileName: att.filename,
        data: att.bytes,
        ...(passSeasonBounds
          ? { defaultSeasonNumber: seasonNumber, targetSeasonNumber: seasonNumber }
          : {}),
        ...(input.episodeCode ? { targetEpisodeCode: input.episodeCode } : {}),
      });
      totalLanded += res.landedCount;
      totalDeduplicated += res.deduplicatedCount;
      totalSkipped += res.skippedCount;
      uncertainCount += (res.ambiguous?.length ?? 0) + (res.unmatched?.length ?? 0);
      if (res.error) lastError = res.error;
    }

    const scopeLabel = input.episodeCode
      ? `《${title}》${input.episodeCode}`
      : passSeasonBounds
        ? `《${title}》第 ${seasonNumber} 季`
        : `《${title}》`;

    if (totalLanded > 0) {
      let message: string;
      if (uncertainCount > 0) {
        message = `已为${scopeLabel}挂载 ${totalLanded} 个字幕；${uncertainCount} 个文件无法确定是哪一集，已跳过（可在详情页指定集数后再导入）。`;
      } else if (totalDeduplicated > 0 && totalLanded === totalDeduplicated) {
        message = `${scopeLabel}已存在相同的字幕文件（共 ${totalLanded} 个），无需重复导入。`;
      } else if (totalSkipped > 0) {
        message = `已为${scopeLabel}挂载 ${totalLanded} 个字幕；${totalSkipped} 个文件未匹配或已跳过。`;
      } else {
        message = `已为${scopeLabel}挂载 ${totalLanded} 个字幕文件（全网盘通用，网页与桌面端均可加载）。`;
      }
      return {
        ok: true,
        status: "succeeded",
        httpStatus: 200,
        landedCount: totalLanded,
        message,
      };
    }

    if (uncertainCount > 0) {
      return {
        ok: false,
        status: "unmatched_episode",
        httpStatus: 200,
        landedCount: 0,
        message: `未能自动挂载：${uncertainCount} 个文件无法确定是哪一集，已跳过（可在详情页指定集数后再导入）。`,
      };
    }

    return {
      ok: false,
      status: "failed",
      httpStatus: 200,
      landedCount: 0,
      message: lastError || `未能将上传的字幕挂载到${scopeLabel}，请在详情页手动导入。`,
    };
  }

  // action === "fetch_subtitles"
  const scopedSettings = getAccountScopedSettings(accountId, repo);
  const subtitleCfg = await getAccountSubtitleConfig(scopedSettings, repo);
  if (!hasAnySubtitleSource(subtitleCfg)) {
    return {
      ok: false,
      status: "missing_assrt_token",
      httpStatus: 400,
      message: "当前字幕来源已全部关闭，请前往「设置 → 网盘与片源」添加字幕连接器或配置其他字幕来源。",
    };
  }
  if (signal?.aborted) return leaseLostResult();
  const episode = mediaType === "movie" ? null : /^S(\d+)E(\d+)$/.exec(input.episodeCode ?? "");
  const subtitleSeason = episode ? Number(episode[1]) : seasonNumber;
  const episodeNumber = mediaType === "movie" ? 0 : episode ? Number(episode[2]) : input.episodeNumber ?? 0;
  const subtitleEpisode = subtitleSeason !== undefined && episodeNumber > 0
    ? episodeCode(subtitleSeason, episodeNumber) : undefined;
  const provider = createSubtitleProviderFromConfig({
    ...subtitleCfg,
    tmdbId,
    mediaType,
    ...(subtitleSeason !== undefined ? { seasonNumber: subtitleSeason } : {}),
    ...(episodeNumber > 0 ? { episodeNumber } : {}),
    ...(signal ? { signal } : {}),
  })!;
  let incomplete = false;
  const candidates = await provider.search(title, () => { incomplete = true; });
  if (signal?.aborted) return leaseLostResult();
  if (candidates.length === 0) {
    return {
      ok: false,
      status: incomplete ? "subtitle_search_incomplete" : "no_subtitles_found",
      httpStatus: 200,
      message: incomplete ? "有字幕来源未能完成查询，暂时无法确认是否有匹配字幕。" : `暂时没有在字幕库搜到《${title}》的匹配字幕包，你可以稍后在详情页手动上传。`,
    };
  }

  const normalizedType: MediaType = mediaType;
  let subtitleModel: LanguageModel | null = null;
  try {
    const llmCfg = await resolveAgentModelConfig(scopedSettings, "fast");
    if (!llmConfigError(llmCfg)) {
      const isOwner = true;
      subtitleModel = createAgentModel({
        ...llmCfg,
        providerName: "mediary-muse-subtitle",
        ssrfPolicy: llmCfg.ssrfPolicy ?? {
          blockPrivateAndLoopback: !isOwner,
          requireHttps: !isOwner,
        },
      });
    }
  } catch {
    subtitleModel = null;
  }

  const workspace = await loadCueWorkspace(repo, accountId);
  const languageMemories = workspace.filter(f => f.path === "MEMORY.md" || f.kind === "memory")
    .flatMap(f => f.content.split("\n")).filter(l => /字幕|配音|音轨|原声|语言/.test(l)).slice(0, 8);

  const ranked = await rankSubtitleCandidates({
    model: subtitleModel,
    title,
    mediaType: normalizedType,
    ...(subtitleSeason !== undefined ? { seasonNumber: subtitleSeason } : {}),
    ...(episodeNumber > 0 ? { episodeNumber } : {}),
    ...(reason ? { reason } : {}),
    languageMemories,
    candidates: candidates.map((c) => ({
      id: String(c.id),
      title: c.title,
      lang: c.lang,
      source: c.source ?? "assrt",
      ...(typeof c.voteScore === "number" ? { voteScore: c.voteScore } : {}),
    })),
    ...(signal ? { signal } : {}),
  });
  if (signal?.aborted) return leaseLostResult();

  const candidateById = new Map(candidates.map((c) => [String(c.id), c]));
  const rankedCandidates = ranked.orderedIds
    .map((id) => candidateById.get(id))
    .filter((c): c is (typeof candidates)[number] => c !== undefined);

  const maxAttempts = Math.min(5, rankedCandidates.length);
  let lastError: string | undefined;
  let lastStatus: string = "empty_subtitle_package";

  for (let i = 0; i < maxAttempts; i += 1) {
    if (signal?.aborted) return leaseLostResult();
    const cand = rankedCandidates[i]!;
    const files = await provider.detail(cand.id);
    if (signal?.aborted) return leaseLostResult();
    if (files.length === 0) {
      continue;
    }
    const candSource = cand.source ?? "assrt";
    markSideEffectStarted?.();
    const landed = await ingestAssrtSubtitlePackage({
      ...subtitleRoot(repo),
      repository: repo,
      preferredLanguage: (await scopedSettings.getSetting("preferred_language")) ?? undefined,
      singleSelection: normalizedType === "movie" || Boolean(subtitleEpisode),
      accountId,
      tmdbId,
      mediaType: normalizedType,
      candidateId: cand.id,
      files,
      source: candSource,
      sourceRef: `${candSource}:${candSource === "connector" ? cand.id : cand.externalId ?? cand.id}`,
      refreshFiles: () => provider.detail(cand.id),
      ...(signal ? { signal } : {}),
      ...(subtitleSeason !== undefined ? { defaultSeasonNumber: subtitleSeason, targetSeasonNumber: subtitleSeason } : {}),
      ...(subtitleEpisode ? { matchEpisodeCode: subtitleEpisode } : {}),
    });
    if (signal?.aborted && landed.status !== "succeeded") {
      return abortedInFlightResult();
    }
    if (landed.status === "succeeded" && (landed.landedCount > 0 || landed.deduplicatedCount > 0)) {
      wakeProgressSync(repo, accountId);
      const savedLangs = [...new Set((landed.savedSubtitles ?? []).map((s) => s.title).filter(Boolean))];
      const rawLabel = savedLangs.length ? savedLangs.join(" / ") : "外挂字幕";
      const savedLabel = rawLabel.endsWith("字幕") ? rawLabel : `${rawLabel}字幕`;
      return {
        ok: true,
        status: landed.status,
        httpStatus: 200,
        landedCount: landed.landedCount,
        message:
          landed.landedCount > 0
            ? `已为《${title}》自动下载并保存 ${landed.landedCount} 份${savedLabel}（全网盘通用，网页与桌面端均可加载）。`
            : `《${title}》已存在相同字幕文件，无需重复下载。`,
      };
    }
    lastStatus = landed.status;
    if (landed.error) lastError = landed.error;
  }

  return {
    ok: false,
    status: lastStatus,
    httpStatus: 200,
    landedCount: 0,
    message:
      lastError ||
      `尝试了前 ${maxAttempts} 个字幕候选均未提取到可用字幕文件，建议在详情页手动挑包或上传。`,
  };
}

export {
  MuseActionTypeSchema as CueActionTypeSchema,
  MuseActionInputSchema as CueActionInputSchema,
  buildMuseActionToolCallKey as buildCueActionToolCallKey,
  clearMuseActionIdempotencyCacheForTests as clearCueActionIdempotencyCacheForTests,
  executeMuseAction as executeCueAction,
  type MuseActionType as CueActionType,
  type MuseActionInput as CueActionInput,
  type MuseActionExecutionResult as CueActionExecutionResult,
};
