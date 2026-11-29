import { randomUUID } from "node:crypto";
import {
  AssrtSubtitleProvider,
  ingestAssrtSubtitlePackage,
  queueReplaceRequest,
  type MediaType,
  type WorkflowScope,
} from "@media-track/workflow";
import { z } from "zod";
import { resolveMessageWork } from "../user-message-server";
import {
  getAccountScopedSettings,
  getAssrtToken,
  getWorkflowRepository,
  queueCandidateSeries,
  queueCandidateTracking,
} from "../workflow-runtime";

export const MuseActionTypeSchema = z.enum([
  "acquire_movie",
  "acquire_series",
  "replace_source",
  "fetch_subtitles",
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
  seasonNumber: z.number().int().min(1).max(200).optional(),
});

export type MuseActionInput = z.infer<typeof MuseActionInputSchema>;

export interface MuseActionExecutionResult {
  ok: boolean;
  status: string;
  httpStatus: number;
  message: string;
  landedCount?: number | undefined;
  deduplicated?: boolean | undefined;
}

interface CachedExecution {
  result: MuseActionExecutionResult;
  expiresAt: number;
}

type DurableExecutionEntry =
  | { state: "in_progress"; token?: string; expiresAt: number }
  | { state?: "done"; result: MuseActionExecutionResult; expiresAt: number }
  | { state: "aborted_uncertain"; result: MuseActionExecutionResult; expiresAt: number };

const IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;
const IN_PROGRESS_LEASE_MS = 3 * 60 * 1000;
const IDEMPOTENCY_MAX_ENTRIES = 500;
const DURABLE_IDEMPOTENCY_KEY = "muse:executed_tool_calls";
const DURABLE_MAX_ENTRIES = 80;

function durableUncertainKey(toolCallId: string): string {
  return `muse:uncertain_tool_call:${toolCallId}`;
}
const completedByKey = new Map<string, CachedExecution>();
const inFlightByKey = new Map<string, Promise<MuseActionExecutionResult>>();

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

function parseDurableDict(raw: string | null): Record<string, DurableExecutionEntry> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, DurableExecutionEntry>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // ignore malformed storage
  }
  return {};
}

function pruneDurableDict(
  dict: Record<string, DurableExecutionEntry>,
  now: number,
): Record<string, DurableExecutionEntry> {
  const next: Record<string, DurableExecutionEntry> = {};
  const uncertainKeys: string[] = [];
  const evictableKeys: string[] = [];
  for (const [k, v] of Object.entries(dict)) {
    if (!v) continue;
    if (v.state === "aborted_uncertain") {
      next[k] = v;
      uncertainKeys.push(k);
    } else if (typeof v.expiresAt === "number" && v.expiresAt > now) {
      next[k] = v;
      evictableKeys.push(k);
    }
  }
  const evictableCap = Math.max(0, DURABLE_MAX_ENTRIES - uncertainKeys.length);
  if (evictableKeys.length > evictableCap) {
    evictableKeys
      .sort((a, b) => (next[a]?.expiresAt ?? 0) - (next[b]?.expiresAt ?? 0))
      .slice(0, evictableKeys.length - evictableCap)
      .forEach((k) => delete next[k]);
  }
  return next;
}

/**
 * Atomically claim `toolCallId` in shared repository storage BEFORE running any side effect.
 * Checks the non-expiring per-toolCallId uncertain lock first, fails closed (`conflict`) if
 * CAS contention or repository outage prevents proving ownership, and binds the in-progress
 * lease to a unique `token` so an expired worker can never overwrite a replacement worker.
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
  try {
    const repo = getWorkflowRepository();
    // Non-expiring uncertain-outcome lock stored separately from the bounded TTL idempotency cache.
    const uncertainRaw = await repo.getAccountSetting(accountId, durableUncertainKey(toolCallId));
    if (uncertainRaw) {
      try {
        const parsed = JSON.parse(uncertainRaw) as MuseActionExecutionResult;
        if (parsed && typeof parsed.status === "string" && typeof parsed.message === "string") {
          return { kind: "aborted_uncertain", result: parsed };
        }
      } catch {
        // fall through to canonical uncertain error result
      }
      return { kind: "aborted_uncertain", result: abortedInFlightResult() };
    }

    for (let attempt = 0; attempt < 6; attempt++) {
      const raw = await repo.getAccountSetting(accountId, DURABLE_IDEMPOTENCY_KEY);
      const dict = parseDurableDict(raw);
      const existing = dict[toolCallId];
      if (existing?.state === "aborted_uncertain") {
        return { kind: "aborted_uncertain", result: existing.result ?? abortedInFlightResult() };
      }
      if (existing && typeof existing.expiresAt === "number" && existing.expiresAt > now) {
        if (existing.state === "in_progress") {
          return { kind: "in_progress" };
        }
        if ("result" in existing && existing.result) {
          return { kind: "done", result: existing.result };
        }
      }
      const next = pruneDurableDict(dict, now);
      next[toolCallId] = { state: "in_progress", token, expiresAt: now + IN_PROGRESS_LEASE_MS };
      const serialized = JSON.stringify(next);
      const won = await repo.compareAndSetAccountSetting(accountId, DURABLE_IDEMPOTENCY_KEY, raw, serialized);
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
  try {
    const repo = getWorkflowRepository();
    const now = Date.now();
    for (let attempt = 0; attempt < 4; attempt++) {
      const raw = await repo.getAccountSetting(accountId, DURABLE_IDEMPOTENCY_KEY);
      const next = pruneDurableDict(parseDurableDict(raw), now);
      const cur = next[toolCallId];
      if (!cur || cur.state !== "in_progress" || cur.token !== token) return false;
      next[toolCallId] = { state: "in_progress", token, expiresAt: now + IN_PROGRESS_LEASE_MS };
      const won = await repo.compareAndSetAccountSetting(
        accountId,
        DURABLE_IDEMPOTENCY_KEY,
        raw,
        JSON.stringify(next),
      );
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
    | { kind: "aborted_uncertain"; result: MuseActionExecutionResult }
    | { kind: "release" },
  now: number,
): Promise<void> {
  try {
    const repo = getWorkflowRepository();
    for (let attempt = 0; attempt < 6; attempt++) {
      const raw = await repo.getAccountSetting(accountId, DURABLE_IDEMPOTENCY_KEY);
      const next = pruneDurableDict(parseDurableDict(raw), now);
      const cur = next[toolCallId];
      // Strictly require matching in_progress state & exact unique token for BOTH done & release
      // so an evicted worker whose lease lapsed can NEVER overwrite a newer worker's result!
      if (!cur || cur.state !== "in_progress" || cur.token !== token) return;
      if (outcome.kind === "aborted_uncertain") {
        // Persist non-expiring uncertain lock separately from the bounded TTL idempotency cache,
        // strictly guarded on owning the current `in_progress` token!
        const uncertainKey = durableUncertainKey(toolCallId);
        const uncertainPayload = JSON.stringify(outcome.result);
        if (repo.compareAndSetAccountSettingsBatch) {
          delete next[toolCallId];
          const won = await repo.compareAndSetAccountSettingsBatch(
            accountId,
            DURABLE_IDEMPOTENCY_KEY,
            raw,
            [
              { key: DURABLE_IDEMPOTENCY_KEY, value: JSON.stringify(next) },
              { key: uncertainKey, value: uncertainPayload },
            ],
          );
          if (won) return;
          continue;
        }
        next[toolCallId] = {
          state: "aborted_uncertain",
          result: outcome.result,
          expiresAt: Number.MAX_SAFE_INTEGER,
        };
        const won = await repo.compareAndSetAccountSetting(
          accountId,
          DURABLE_IDEMPOTENCY_KEY,
          raw,
          JSON.stringify(next),
        );
        if (won) {
          await repo.setAccountSetting(accountId, uncertainKey, uncertainPayload).catch(() => undefined);
          return;
        }
        continue;
      }
      if (outcome.kind === "done") {
        next[toolCallId] = {
          state: "done",
          result: outcome.result,
          expiresAt: now + IDEMPOTENCY_TTL_MS,
        };
      } else {
        delete next[toolCallId];
      }
      const serialized = JSON.stringify(next);
      if (serialized === raw) return;
      const won = await repo.compareAndSetAccountSetting(accountId, DURABLE_IDEMPOTENCY_KEY, raw, serialized);
      if (won) return;
    }
  } catch {
    // best-effort settle; lease expires automatically if worker crashes
  }
}

/**
 * Shared, idempotent domain action executor used by:
 * 1. AI SDK v6 native `needsApproval: true` Muse tools (`acquireMovie` / `acquireSeries` / `replaceSource` / `fetchSubtitles`)
 * 2. Verified `POST /api/muse/confirm` and Spaces `queueSpaceFillAction`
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
}): Promise<MuseActionExecutionResult> {
  const { input, accountId, scope, toolCallId, signal } = params;
  if (signal?.aborted) {
    return {
      ok: false,
      status: "lease_lost",
      httpStatus: 503,
      message: "审批租约已中断，操作未执行，请刷新页面后确认状态。",
    };
  }
  const cleanToolCallId = toolCallId?.trim() || null;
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
        message: "该操作正在执行中，请勿重复提交。",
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
  const runPromise = performMuseAction(input, accountId, scope, leaseAbort.signal, markSideEffectStarted);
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
      if (sideEffectStarted && leaseAbort.signal.aborted) {
        await settleDurableToolCall(
          accountId,
          cleanToolCallId,
          claimToken,
          { kind: "aborted_uncertain", result: abortedInFlightResult() },
          Date.now(),
        );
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
    message: "审批租约已中断，操作已安全中止，请刷新页面确认状态。",
  };
}

function abortedInFlightResult(): MuseActionExecutionResult {
  return {
    ok: false,
    status: "aborted_in_flight",
    httpStatus: 503,
    message: "操作在执行途中因租约或超时中断且结果不确定，为防重复执行已锁定本审批单，请刷新页面核对片库或队列。",
  };
}

async function performMuseAction(
  input: MuseActionInput,
  accountId: string,
  scope: WorkflowScope,
  signal?: AbortSignal,
  markSideEffectStarted?: () => void,
): Promise<MuseActionExecutionResult> {
  if (signal?.aborted) return leaseLostResult();
  const { action, tmdbId, mediaType, title, reason, storageId, seasonNumber } = input;
  const repo = getWorkflowRepository();

  // Resolve target drive: explicit override must belong to the account.
  let targetStorageId: string | null = scope.connectedStorageId ?? null;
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

  if (signal?.aborted) return leaseLostResult();

  if (action === "acquire_movie") {
    markSideEffectStarted?.();
    const res = await queueCandidateTracking(candidateId, targetStorageId ?? undefined, accountId);
    const ok = res.status === "queued" || res.status === "already_tracked" || res.status === "already_running";
    const errMsg = res.status === "unsupported" ? res.message : undefined;
    const msg =
      res.status === "queued"
        ? `已将《${title}》加入后台获取队列，右上角可实时看到找片与字幕进度。`
        : res.status === "already_tracked"
          ? `《${title}》已经在你的片库里了。`
          : res.status === "already_running"
            ? `《${title}》正在后台处理中，无需重复入队。`
            : errMsg || `《${title}》暂时无法入队，请检查网盘连接状态。`;
    return { ok, status: res.status, httpStatus: ok ? 200 : 409, message: msg };
  }

  if (action === "acquire_series") {
    markSideEffectStarted?.();
    const res = await queueCandidateSeries(candidateId, targetStorageId ?? undefined, accountId);
    const ok = res.status === "queued" || res.status === "already_tracked" || res.status === "already_running";
    const errMsg = res.status === "unsupported" ? res.message : undefined;
    const msg =
      res.status === "queued"
        ? `已将《${title}》全剧加入后台获取队列，右上角可实时看到每季入库进度。`
        : res.status === "already_tracked"
          ? `《${title}》已经在追更片库里了。`
          : res.status === "already_running"
            ? `《${title}》正在后台处理中，无需重复入队。`
            : errMsg || `《${title}》暂时无法加入追更队列，请检查网盘连接状态。`;
    return { ok, status: res.status, httpStatus: ok ? 200 : 409, message: msg };
  }

  if (action === "replace_source") {
    const work = await resolveMessageWork({
      repo,
      scope: effectiveScope,
      tmdbId,
      mediaType: mediaType === "movie" ? "movie" : "tv",
    });
    if (!work) {
      return {
        ok: false,
        status: "not_tracked",
        httpStatus: 404,
        message: `《${title}》尚未在当前片库追踪，请先入库后再换源。`,
      };
    }
    const storages = await repo.listConnectedStorages(accountId);
    const boundDrive = storages.find((s) => s.id === work.drive);
    if (boundDrive?.status === "frozen") {
      return {
        ok: false,
        status: "drive_frozen",
        httpStatus: 409,
        message: "这部作品所在的网盘凭证已失效，请先在「设置 → 网盘」重新绑定。",
      };
    }
    if (signal?.aborted) return leaseLostResult();
    markSideEffectStarted?.();
    const body = (reason ?? "").trim() || `请为《${title}》更换更清晰的画质或更稳定的片源版本`;
    const now = new Date().toISOString();
    await repo.createUserMessage({
      ...work,
      body,
      episodeTags: mediaType === "movie" ? ["MOVIE"] : [],
      now,
    });
    await repo.markUserMessagesUrgent({ ...work, now });
    const queued = await queueReplaceRequest({
      repository: repo,
      work,
      origin: "user",
    });
    return {
      ok: true,
      status: queued.status,
      httpStatus: 200,
      message: `已登记《${title}》的换源要求并唤醒后台换源任务（右上角可见进度）。`,
    };
  }

  // action === "fetch_subtitles"
  const token = await getAssrtToken(getAccountScopedSettings(accountId));
  if (!token) {
    return {
      ok: false,
      status: "missing_assrt_token",
      httpStatus: 400,
      message: "尚未配置字幕库 Token，请先前往「设置 → 资源与服务 → 字幕来源」填入免费 Token。",
    };
  }
  if (signal?.aborted) return leaseLostResult();
  const provider = new AssrtSubtitleProvider({
    token,
    ...(signal
      ? {
          fetchJson: async (url: string) => {
            const resp = await fetch(url, {
              headers: { Accept: "application/json" },
              signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
            });
            if (!resp.ok) throw new Error(`assrt HTTP ${resp.status}`);
            return resp.json();
          },
        }
      : {}),
  });
  const candidates = await provider.search(title);
  if (signal?.aborted) return leaseLostResult();
  if (candidates.length === 0) {
    return {
      ok: false,
      status: "no_subtitles_found",
      httpStatus: 200,
      message: `暂时没有在字幕库搜到《${title}》的匹配字幕包，你可以稍后在详情页手动上传。`,
    };
  }
  const top = candidates[0]!;
  const files = await provider.detail(top.id);
  if (signal?.aborted) return leaseLostResult();
  if (files.length === 0) {
    return {
      ok: false,
      status: "empty_subtitle_package",
      httpStatus: 200,
      message: `搜到了《${title}》的字幕条目，但暂未提取到可下载的字幕文件。`,
    };
  }
  const normalizedType: MediaType = mediaType;
  markSideEffectStarted?.();
  const landed = await ingestAssrtSubtitlePackage({
    repository: repo,
    accountId,
    tmdbId,
    mediaType: normalizedType,
    candidateId: top.id,
    files,
    refreshFiles: () => provider.detail(top.id),
    ...(signal ? { signal } : {}),
    ...(seasonNumber ? { defaultSeasonNumber: seasonNumber, targetSeasonNumber: seasonNumber } : {}),
  });
  if (signal?.aborted && landed.status !== "succeeded") {
    return abortedInFlightResult();
  }
  const ok = landed.status === "succeeded";
  return {
    ok,
    status: landed.status,
    httpStatus: 200,
    landedCount: landed.landedCount,
    message:
      landed.landedCount > 0
        ? `已为《${title}》自动下载并保存 ${landed.landedCount} 份外挂中文字幕（全网盘通用，网页与桌面端均可加载）。`
        : landed.deduplicatedCount > 0
          ? `《${title}》已存在相同字幕文件，无需重复下载。`
          : landed.error || `《${title}》字幕导入未成功，建议在详情页手动挑包。`,
  };
}
