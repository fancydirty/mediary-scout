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

const IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;
const IDEMPOTENCY_MAX_ENTRIES = 500;
const DURABLE_IDEMPOTENCY_KEY = "muse:executed_tool_calls";
const DURABLE_MAX_ENTRIES = 80;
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

async function readDurableIdempotencyHit(
  accountId: string,
  toolCallId: string,
  now: number,
): Promise<MuseActionExecutionResult | null> {
  try {
    const repo = getWorkflowRepository();
    const raw = await repo.getAccountSetting(accountId, DURABLE_IDEMPOTENCY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, CachedExecution>;
    if (!parsed || typeof parsed !== "object") return null;
    const hit = parsed[toolCallId];
    if (hit && typeof hit.expiresAt === "number" && hit.expiresAt > now && hit.result) {
      return hit.result;
    }
  } catch {
    // ignore malformed storage
  }
  return null;
}

async function writeDurableIdempotencyHit(
  accountId: string,
  toolCallId: string,
  result: MuseActionExecutionResult,
  now: number,
): Promise<void> {
  try {
    const repo = getWorkflowRepository();
    for (let attempt = 0; attempt < 4; attempt++) {
      const raw = await repo.getAccountSetting(accountId, DURABLE_IDEMPOTENCY_KEY);
      let dict: Record<string, CachedExecution> = {};
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as Record<string, CachedExecution>;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            dict = parsed;
          }
        } catch {
          dict = {};
        }
      }
      const next: Record<string, CachedExecution> = {};
      for (const [k, v] of Object.entries(dict)) {
        if (v && typeof v.expiresAt === "number" && v.expiresAt > now) {
          next[k] = v;
        }
      }
      next[toolCallId] = { result, expiresAt: now + IDEMPOTENCY_TTL_MS };
      const keys = Object.keys(next);
      if (keys.length > DURABLE_MAX_ENTRIES) {
        keys
          .sort((a, b) => (next[a]?.expiresAt ?? 0) - (next[b]?.expiresAt ?? 0))
          .slice(0, keys.length - DURABLE_MAX_ENTRIES)
          .forEach((k) => delete next[k]);
      }
      const serialized = JSON.stringify(next);
      if (serialized === raw) return;
      const won = await repo.compareAndSetAccountSetting(accountId, DURABLE_IDEMPOTENCY_KEY, raw, serialized);
      if (won) return;
    }
  } catch {
    // best-effort durable cache; in-memory cache still protects the current process
  }
}

/**
 * Shared, idempotent domain action executor used by:
 * 1. AI SDK v6 native `needsApproval: true` Muse tools (`acquireMovie` / `acquireSeries` / `replaceSource` / `fetchSubtitles`)
 * 2. Verified `POST /api/muse/confirm` and Spaces `queueSpaceFillAction`
 * 3. External channel turns (Telegram / WeChat) after user inline approval
 *
 * Keying by `(accountId, toolCallId)` across both in-flight memory and repository-backed CAS
 * guarantees that double-clicks, restarts, or multi-worker retries never enqueue duplicate actions.
 */
export async function executeMuseAction(params: {
  input: MuseActionInput;
  accountId: string;
  scope: WorkflowScope;
  toolCallId?: string | undefined;
}): Promise<MuseActionExecutionResult> {
  const { input, accountId, scope, toolCallId } = params;
  const cleanToolCallId = toolCallId?.trim() || null;
  const dedupKey = cleanToolCallId ? `${accountId}:${cleanToolCallId}` : null;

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
    const durableHit = await readDurableIdempotencyHit(accountId, cleanToolCallId, now);
    if (durableHit) {
      completedByKey.set(dedupKey, { result: durableHit, expiresAt: now + IDEMPOTENCY_TTL_MS });
      return { ...durableHit, deduplicated: true };
    }
  }

  const runPromise = performMuseAction(input, accountId, scope);
  if (dedupKey) {
    inFlightByKey.set(dedupKey, runPromise);
  }

  try {
    const result = await runPromise;
    if (dedupKey && cleanToolCallId && result.ok) {
      const now = Date.now();
      pruneIdempotencyCache(now);
      completedByKey.set(dedupKey, { result, expiresAt: now + IDEMPOTENCY_TTL_MS });
      await writeDurableIdempotencyHit(accountId, cleanToolCallId, result, now);
    }
    return result;
  } finally {
    if (dedupKey) {
      inFlightByKey.delete(dedupKey);
    }
  }
}

async function performMuseAction(
  input: MuseActionInput,
  accountId: string,
  scope: WorkflowScope,
): Promise<MuseActionExecutionResult> {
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

  if (action === "acquire_movie") {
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
  const provider = new AssrtSubtitleProvider({ token });
  const candidates = await provider.search(title);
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
  if (files.length === 0) {
    return {
      ok: false,
      status: "empty_subtitle_package",
      httpStatus: 200,
      message: `搜到了《${title}》的字幕条目，但暂未提取到可下载的字幕文件。`,
    };
  }
  const normalizedType: MediaType = mediaType;
  const landed = await ingestAssrtSubtitlePackage({
    repository: repo,
    accountId,
    tmdbId,
    mediaType: normalizedType,
    candidateId: top.id,
    files,
    refreshFiles: () => provider.detail(top.id),
    ...(seasonNumber ? { defaultSeasonNumber: seasonNumber, targetSeasonNumber: seasonNumber } : {}),
  });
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
