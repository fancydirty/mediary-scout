/**
 * Headless Cue turn engine shared by Telegram Bot & WeChat iLink channels.
 *
 * Guarantees 100% parity with Web `/cue`:
 *  - Same `buildCueSystemPrompt`, `createCueTools`, `executeCueAction`, and `maybeCompactCueThread`.
 *  - Deterministic idempotent user message ID (`ch_${channel}_${externalMessageId}`) preventing
 *    duplicate turns on network redeliveries.
 *  - Writes every user & assistant turn into `muse_messages` with `channel: "telegram" | "wechat"`
 *    so Web `/cue` immediately reflects external chat with source badges.
 *  - NEVER calls Next.js `cookies()` — works safely inside background long-polling workers.
 *  - Zero auto-execution of mutating tools: staged into 15-min `channel_pending_confirmations`
 *    and only executed after explicit inline button click (Telegram) or "确认" reply (WeChat).
 */

import { createHash } from "node:crypto";
import { generateText, stepCountIs, type LanguageModel, type ModelMessage } from "ai";
import {
  PLAYBACK_TICKS_PER_SECOND,
  currentEpisodeCodes,
  loadEpisodeCopies,
  buildReasoningProviderOptions,
  createAgentModel,
  isMeaningfulResumePosition,
  isMovieUnreleased,
  llmConfigError,
  type ChannelConfirmCallbackInput,
  type ChannelConfirmCallbackResult,
  type ChannelMediaChoice,
  type ChannelPendingConfirmationPayload,
  type ChannelTurnInput,
  type ChannelTurnReply,
  type ExternalChannelKind,
  type MuseMessageRecord,
  type WorkflowRepository,
  type WorkflowScope,
} from "@media-track/workflow";
import type { CinemaContinueItem, CinemaLibraryData, CinemaPosterEntry } from "../cinema-library";
import { getSearchViewForAccount } from "../search-page";
import { libraryWallAiring, libraryWallState } from "../title-aggregate";
import {
  getAccountScopedSettings,
  getWorkflowRepository,
  notificationWindowSince,
  resolveAgentModelConfig,
} from "../workflow-runtime";
import {
  clearPendingConfirmationsForUser,
  consumeLatestPendingConfirmationForUser,
  consumePendingConfirmationById,
  getRecentChoicesForUser,
  restorePendingConfirmation,
  saveRecentChoicesForUser,
  stagePendingConfirmation,
} from "./channel-store";
import { cuePreferenceRevision, loadCueWorkspace } from "./cue-workspace";
import { cueMemoryScope } from "./memory-scope";
import { cueRecallContext } from "./recall-context";
import {
  extractPlainTextFromPartsJson,
  forceCompactCueThread,
  maybeCompactCueThread,
} from "./compaction";
import { executeCueAction } from "./execute-action";
import { buildCueSystemPrompt, createCueAgentGuard, createCueTools } from "./cue-tools";
import { guardCueModel } from "./step-safety";
import { loadCueSyncTelemetrySection } from "./sync-telemetry";
import { CUE_MAX_STEPS, CUE_VERIFIED_MEDIA_PART, cueMediaFromStoredParts, parseCueMediaList } from "./turn-guard";
import { resolveCueModelLabel } from "./history-loader";
import {
  executeCueSlashCommand,
  listActiveWindowMuseMessages,
  parseCueSlashCommand,
  readCueSegmentBoundary,
  resolveActiveSegmentThreadState,
} from "./slash-commands";

/** Default wall-clock cap for a single external channel turn (prevents stuck turns from blocking shutdown/unbind). */
export const CHANNEL_TURN_TIMEOUT_MS = 90_000;

/**
 * Strict explicit confirmation commands ONLY — never let casual acknowledgments
 * like "好" / "好的" / "行" / "嗯" / "可以" / "ok" accidentally trigger mutations!
 */
const APPROVE_RE =
  /^(?:确认(?:执行|入库|换源|下载|追更|补字幕|导入)?(?:\s*[1-4])?|yes|y)[!！。.]?$/i;
const CANCEL_RE = /^(?:取消|算了|不要|不用|暂不|暂不执行|no|cancel|n)$/i;
const CHOICE_NUM_RE = /^([1-4])$/;

export function isExplicitChannelApprovalText(raw: string): boolean {
  return APPROVE_RE.test(raw.trim());
}

function redactChannelErrorForLog(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot<redacted>")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-<redacted>")
    .slice(0, 300);
}

/**
 * Convert raw LLM / DB / HTTP / Zod exceptions into safe user-facing errors so chat
 * channels (WeChat / Telegram) NEVER echo raw stack traces, internal JSON envelopes, or secrets.
 */
export function sanitizeChannelTurnError(err: unknown): Error {
  const name = err instanceof Error ? err.name : "";
  const raw = err instanceof Error ? err.message : String(err ?? "");

  if (name === "TimeoutError" || /timeout|timed out|超时/i.test(raw)) {
    const out = new Error("影伴响应超时，请稍后再试。");
    out.name = "TimeoutError";
    return out;
  }
  if (name === "AbortError" || /aborted|已中断/i.test(raw)) {
    const out = new Error("当前对话已中断，请重新发送。");
    out.name = "AbortError";
    return out;
  }
  const status5xx = /\b(500|502|503|504)\b/.exec(raw);
  if (status5xx) {
    return new Error(`模型服务暂时不可用（${status5xx[1]}），请稍后再试。`);
  }
  if (/\b(?:401|403)\b|api[_\s-]?key|unauthorized|invalid.*key|鉴权|未配置/i.test(raw)) {
    return new Error("模型服务鉴权失败或未配置，请先在巡影设置页检查 AI 模型配置。");
  }
  if (/\b429\b|rate[_\s-]?limit|quota|too many requests|限流|配额|余额不足/i.test(raw)) {
    return new Error("当前模型请求较频繁或配额不足，请稍后再试。");
  }
  if (/overloaded|fetch failed|econnrefused|enotfound|etimedout|network/i.test(raw)) {
    return new Error("模型服务或网络暂时波动，请稍后再试。");
  }
  return new Error("影伴暂时遇到内部异常，请稍后再试。");
}

function createTurnAbortScope(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void; wasTimedOut: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const abortWithCaller = () => {
    const err = new Error("当前对话已中断，请重新发送。");
    err.name = "AbortError";
    controller.abort(err);
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      abortWithCaller();
      return { signal: controller.signal, cleanup: () => undefined, wasTimedOut: () => false };
    }
    callerSignal.addEventListener("abort", abortWithCaller, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    const err = new Error("影伴响应超时，请稍后再试。");
    err.name = "TimeoutError";
    controller.abort(err);
  }, timeoutMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (callerSignal) {
        callerSignal.removeEventListener("abort", abortWithCaller);
      }
    },
  };
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error("当前对话已中断，请重新发送。"), { name: "AbortError" });
}

function awaitWithAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error("当前对话已中断，请重新发送。"), { name: "AbortError" }),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void work.catch(() => undefined);
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error("当前对话已中断，请重新发送。"), { name: "AbortError" }),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Cookie-free library snapshot loader for background channel workers (Telegram / WeChat).
 */
async function loadLibraryForAccount(
  repo: WorkflowRepository,
  accountId: string,
  scope: WorkflowScope,
): Promise<CinemaLibraryData> {
  const [states, progressRows, storages, notifications] = await Promise.all([
    repo.listTrackedSeasonStates(scope),
    repo.listPlaybackProgress ? repo.listPlaybackProgress(accountId) : Promise.resolve([]),
    repo.listConnectedStorages(accountId),
    repo.listNotifications({
      limit: 30,
      accountId,
      connectedStorageId: scope.connectedStorageId,
      since: notificationWindowSince(),
    }),
  ]);

  const now = new Date().toISOString();
  const copies = await loadEpisodeCopies(repo, states.map(s => s.season.id));
  const byTitle = new Map<string, typeof states>();
  for (const state of states) {
    const list = byTitle.get(state.title.id) ?? [];
    list.push(state);
    byTitle.set(state.title.id, list);
  }

  const posterEntries: CinemaPosterEntry[] = [];
  for (const titleStates of byTitle.values()) {
    const title = titleStates[0]!.title;
    const tmdbId = title.tmdbId;
    let obtained = 0;
    let aired = 0;
    let total = 0;
    let anyActive = false;
    const bySeasonNum = new Map<number, typeof titleStates>();
    for (const st of titleStates) {
      const list = bySeasonNum.get(st.season.seasonNumber) ?? [];
      list.push(st);
      bySeasonNum.set(st.season.seasonNumber, list);
    }
    for (const seasonStates of bySeasonNum.values()) {
      const primary = seasonStates.reduce((best, cur) =>
        cur.season.latestAiredEpisode > best.season.latestAiredEpisode ? cur : best,
      );
      const seasonAired = Math.min(primary.season.latestAiredEpisode, primary.season.totalEpisodes);
      aired += seasonAired;
      total += primary.season.totalEpisodes;
      const obtainedCodes = currentEpisodeCodes(seasonStates, copies);
      obtained += obtainedCodes.size;
      const allAiredObtained =
        primary.season.totalEpisodes > 0 &&
        primary.season.latestAiredEpisode >= primary.season.totalEpisodes &&
        obtainedCodes.size >= seasonAired;
      if (!allAiredObtained && seasonStates.some((s) => s.season.status === "active")) {
        anyActive = true;
      }
    }
    const unreleased = title.type === "movie" && isMovieUnreleased(title.releaseDate, now);
    posterEntries.push({
      tmdbId,
      title: title.title,
      year: title.year,
      type: title.type,
      posterPath: title.posterPath ?? null,
      backdropPath: title.backdropPath ?? null,
      overview: title.overview ?? "",
      seasonCount: bySeasonNum.size,
      obtainedEpisodes: obtained,
      totalAiredEpisodes: aired,
      totalEpisodes: total,
      releaseDate: title.releaseDate ?? null,
      state: libraryWallState({ obtained, aired, anyActive, unreleased }),
      airing: libraryWallAiring({ anyActive, unreleased }),
    });
  }

  // Assemble real `continueWatching` so external channels can answer "我最近看到哪了" accurately!
  const posterByKey = new Map<string, CinemaPosterEntry>();
  for (const entry of posterEntries) {
    posterByKey.set(`${entry.type === "movie" ? "movie" : "tv"}:${entry.tmdbId}`, entry);
  }
  const continueWatching: CinemaContinueItem[] = [];
  const seenContinue = new Set<string>();
  const sortedProgress = [...progressRows].sort((a, b) =>
    (b.lastPlayedAt ?? "").localeCompare(a.lastPlayedAt ?? ""),
  );
  for (const row of sortedProgress) {
    if (row.played) continue;
    const posSec = row.positionTicks / PLAYBACK_TICKS_PER_SECOND;
    const durSec = row.durationTicks / PLAYBACK_TICKS_PER_SECOND;
    if (!isMeaningfulResumePosition(posSec, durSec)) continue;
    const key = `${row.mediaType === "movie" ? "movie" : "tv"}:${row.tmdbId}`;
    if (seenContinue.has(key)) continue;
    const entry = posterByKey.get(key);
    if (!entry) continue;
    seenContinue.add(key);
    const pct = durSec > 0 ? Math.min(99, Math.max(1, Math.round((posSec / durSec) * 100))) : 0;
    const remMins =
      row.durationTicks > row.positionTicks && row.durationTicks > 0
        ? Math.max(1, Math.round((row.durationTicks - row.positionTicks) / 600_000_000))
        : 0;
    continueWatching.push({
      tmdbId: entry.tmdbId,
      title: entry.title,
      subtitle:
        entry.type === "movie"
          ? `已看 ${pct}%`
          : `第 ${row.seasonNumber} 季 第 ${row.episodeNumber} 集`,
      type: entry.type,
      backdropPath: entry.backdropPath,
      posterPath: entry.posterPath,
      progressPercent: pct,
      remainingLabel: remMins > 0 ? `还剩 ${remMins} 分钟` : "继续观看",
    });
    if (continueWatching.length >= 6) break;
  }

  return {
    continueWatching,
    posterEntries,
    inProgress: [],
    libraryCount: posterEntries.length,
    hasSpaceAttention: false,
    rawProgressRows: progressRows,
    rawStorages: storages,
    rawNotifications: notifications,
    rawTrackedStates: states,
  };
}

const inFlightChannelMessages = new Set<string>();
const completedSlashChannelTurns = new Map<string, number>();
/** Short 60s memory of confirmIds consumed by this process to distinguish genuine rapid double-taps
 *  from 15-minute-expired confirmations (expired buttons MUST still send a user-visible reply!). */
const recentlyConsumedConfirmations = new Map<string, number>();

function markSlashTurnCompletedRecently(key: string): void {
  const now = Date.now();
  for (const [k, exp] of completedSlashChannelTurns) {
    if (exp <= now) completedSlashChannelTurns.delete(k);
  }
  completedSlashChannelTurns.set(key, now + 60_000);
}

function wasSlashTurnCompletedRecently(key: string): boolean {
  const exp = completedSlashChannelTurns.get(key);
  if (!exp) return false;
  if (exp <= Date.now()) {
    completedSlashChannelTurns.delete(key);
    return false;
  }
  return true;
}

function markConfirmConsumedRecently(key: string): void {
  const now = Date.now();
  for (const [k, exp] of recentlyConsumedConfirmations) {
    if (exp <= now) recentlyConsumedConfirmations.delete(k);
  }
  recentlyConsumedConfirmations.set(key, now + 60_000);
}

function wasConfirmConsumedRecently(key: string): boolean {
  const exp = recentlyConsumedConfirmations.get(key);
  if (!exp) return false;
  if (exp <= Date.now()) {
    recentlyConsumedConfirmations.delete(key);
    return false;
  }
  return true;
}

function createStableExternalId(rawExternalId: string): string {
  return createHash("sha256").update(rawExternalId, "utf8").digest("hex").slice(0, 32);
}

function summarizePersistedToolParts(partsJson: string): string {
  try {
    const parsed = JSON.parse(partsJson) as unknown;
    if (!Array.isArray(parsed)) return "";
    const notes: string[] = [];
    for (const part of parsed) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      const type = typeof p.type === "string" ? p.type : "";
      if (type === "data-channel-pending" && p.data && typeof p.data === "object") {
        const d = p.data as { action?: string; title?: string; confirmId?: string };
        if (d.title) {
          notes.push(`[已发起待确认操作: ${d.action ?? "action"}《${d.title}》]`);
        }
      } else if (type === "data-channel-choices" && Array.isArray(p.data)) {
        const titles = (p.data as Array<{ title?: string }>)
          .map((c, idx) => (c?.title ? `${idx + 1}.${c.title}` : ""))
          .filter(Boolean)
          .slice(0, 4);
        if (titles.length > 0) {
          notes.push(`[已展示候选片单: ${titles.join(" / ")}]`);
        }
      } else if (type === CUE_VERIFIED_MEDIA_PART) {
        const titles = parseCueMediaList(p.data).slice(0, 6).map((m) =>
          `《${m.title ?? "未命名"}》(${m.mediaType}, ${m.tmdbId})`,
        );
        if (titles.length > 0) notes.push(`[已核实的影视条目: ${titles.join(" / ")}]`);
      } else if (type.startsWith("tool-")) {
        const toolName = type.slice(5);
        const state = typeof p.state === "string" ? p.state : "";
        const inputObj = p.input && typeof p.input === "object" ? (p.input as Record<string, unknown>) : null;
        const title = typeof inputObj?.title === "string" ? inputObj.title : "";
        if (state === "approval-requested" && title) {
          notes.push(`[等待确认: ${toolName}《${title}》]`);
        } else if (state === "output-available") {
          const outObj = p.output && typeof p.output === "object" ? (p.output as Record<string, unknown>) : null;
          const msg = typeof outObj?.message === "string" ? outObj.message.slice(0, 120) : "";
          if (msg) notes.push(`[已执行 ${toolName}: ${msg}]`);
        }
      }
    }
    return notes.join(" ");
  } catch {
    return "";
  }
}

function buildRecentConversationMessages(rows: readonly MuseMessageRecord[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (const row of rows) {
    const text = extractPlainTextFromPartsJson(row.partsJson).trim();
    const toolNote = row.role === "assistant" ? summarizePersistedToolParts(row.partsJson) : "";
    const combined = [text, toolNote].filter(Boolean).join("\n").trim();
    if (!combined) continue;
    if (row.role === "user") {
      out.push({ role: "user", content: combined });
    } else if (row.role === "assistant") {
      out.push({ role: "assistant", content: combined });
    }
  }
  return out;
}

export interface RunCueChannelTurnOptions {
  accountId: string;
  input: ChannelTurnInput;
  /** Optional external AbortSignal (triggered by channel-supervisor on stop/unbind/update-hold). */
  signal?: AbortSignal | undefined;
  /** Per-turn timeout override in ms (defaults to `CHANNEL_TURN_TIMEOUT_MS` = 90s). */
  timeoutMs?: number | undefined;
  /** Optional overrides for deterministic unit tests. */
  repo?: WorkflowRepository | undefined;
  model?: LanguageModel | undefined;
  storageId?: string | undefined;
  loadLibrary?: (() => Promise<CinemaLibraryData>) | undefined;
  searchCatalog?: ((query: string) => Promise<Awaited<ReturnType<typeof getSearchViewForAccount>>>) | undefined;
}
export type RunMuseChannelTurnOptions = RunCueChannelTurnOptions;

export async function runCueChannelTurn(opts: RunCueChannelTurnOptions): Promise<ChannelTurnReply> {
  if (opts.signal?.aborted) {
    throw sanitizeChannelTurnError(Object.assign(new Error("aborted"), { name: "AbortError" }));
  }
  const repo = opts.repo ?? getWorkflowRepository();
  const { accountId, input } = opts;
  const cleanText = input.text.trim();
  if (!cleanText) {
    return { text: "请告诉我你想看什么，或者需要帮片库做什么。" };
  }

  const storages = await repo.listConnectedStorages(accountId);
  const activeStorage =
    (opts.storageId ? storages.find((s) => s.id === opts.storageId) : undefined) ??
    storages.find((s) => s.status !== "frozen") ??
    storages[0];
  const scope: WorkflowScope = {
    accountId,
    connectedStorageId: activeStorage?.id ?? null,
  };

  // Deterministic idempotent user/reply IDs scoped by `(accountId, channel, externalUserId, externalMessageId)`
  // so multi-account / multi-chat numeric Telegram message_ids NEVER collide in `muse_messages`.
  // Also keep collision-safe legacy lookup for exact `[a-zA-Z0-9_-]{1,48}` pre-migration IDs.
  const safeExtId = createStableExternalId(
    `${accountId}:${input.channel}:${input.externalUserId}:${input.externalMessageId}`,
  );
  const userMessageId = `ch_${input.channel}_${safeExtId}`;
  const replyMessageId = `${userMessageId}_reply`;
  const legacyUserMessageId = /^[a-zA-Z0-9_-]{1,48}$/.test(input.externalMessageId)
    ? `ch_${input.channel}_${input.externalMessageId}`
    : null;
  const legacyReplyMessageId = legacyUserMessageId ? `${legacyUserMessageId}_reply` : null;
  const inFlightKey = `${accountId}:${userMessageId}`;

  if (inFlightChannelMessages.has(inFlightKey) || wasSlashTurnCompletedRecently(inFlightKey)) {
    return { text: "", deduplicated: true };
  }

  let alreadyHasUserMessage = false;
  if (repo.listMuseMessages) {
    const recentCheck = await repo.listMuseMessages(accountId, { limit: 80 });
    if (
      recentCheck.some(
        (m) => m.id === replyMessageId || (legacyReplyMessageId !== null && m.id === legacyReplyMessageId),
      )
    ) {
      return { text: "", deduplicated: true };
    }
    alreadyHasUserMessage = recentCheck.some(
      (m) => m.id === userMessageId || (legacyUserMessageId !== null && m.id === legacyUserMessageId),
    );
  }

  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : CHANNEL_TURN_TIMEOUT_MS;
  const abortScope = createTurnAbortScope(opts.signal, timeoutMs);

  inFlightChannelMessages.add(inFlightKey);
  try {
    return await executeCueChannelTurnInner({
      opts,
      repo,
      accountId,
      input,
      cleanText,
      scope,
      activeStorageId: activeStorage?.id,
      userMessageId,
      replyMessageId,
      alreadyHasUserMessage,
      turnSignal: abortScope.signal,
    });
  } catch (err) {
    if (abortScope.wasTimedOut()) {
      throw sanitizeChannelTurnError(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
    }
    if (opts.signal?.aborted) {
      throw sanitizeChannelTurnError(Object.assign(new Error("aborted"), { name: "AbortError" }));
    }
    console.warn("[cue-channel] turn failed:", redactChannelErrorForLog(err));
    throw sanitizeChannelTurnError(err);
  } finally {
    abortScope.cleanup();
    inFlightChannelMessages.delete(inFlightKey);
  }
}
export { runCueChannelTurn as runMuseChannelTurn };

async function executeCueChannelTurnInner(params: {
  opts: RunCueChannelTurnOptions;
  repo: WorkflowRepository;
  accountId: string;
  input: ChannelTurnInput;
  cleanText: string;
  scope: WorkflowScope;
  activeStorageId: string | undefined;
  userMessageId: string;
  replyMessageId: string;
  alreadyHasUserMessage: boolean;
  turnSignal: AbortSignal;
}): Promise<ChannelTurnReply> {
  const {
    opts,
    repo,
    accountId,
    input,
    cleanText,
    scope,
    activeStorageId,
    userMessageId,
    replyMessageId,
    alreadyHasUserMessage,
    turnSignal,
  } = params;

  throwIfAborted(turnSignal);

  let effectiveCleanText = cleanText;
  let effectiveUserMessageId = userMessageId;
  let effectiveReplyMessageId = replyMessageId;
  let effectiveAlreadyHasUserMessage = alreadyHasUserMessage;

  // Shortcut 0: Unified "/" Slash Commands (WeChat iLink & Telegram Bot parity — NEVER leaked to LLM!)
  const parsedSlash = !input.selectedChoice ? parseCueSlashCommand(cleanText) : null;
  if (parsedSlash) {
    const [workspaceFiles, cmdModelLabel] = await Promise.all([
      parsedSlash.kind === "known" && ["skills", "memory", "status"].includes(parsedSlash.command)
        ? loadCueWorkspace(repo, accountId)
        : Promise.resolve(undefined),
      parsedSlash.kind === "known" && parsedSlash.command === "status"
        ? resolveCueModelLabel(accountId, false)
        : Promise.resolve(undefined),
    ]);

    const slashRes = await executeCueSlashCommand({
      parsed: parsedSlash,
      accountId,
      repo,
      storageId: activeStorageId ?? null,
      modelLabel: cmdModelLabel,
      channel: input.channel,
      externalUserId: input.externalUserId,
      workspaceFiles,
      onCancelBackgroundWork: async () => {
        await clearPendingConfirmationsForUser({
          repo,
          accountId,
          channel: input.channel,
          externalUserId: input.externalUserId,
        });
      },
      forceCompact:
        parsedSlash.kind === "known" && parsedSlash.command === "compact"
          ? async () => {
              let compactModel: LanguageModel | null = opts.model ?? null;
              if (!compactModel) {
                const settings = getAccountScopedSettings(accountId);
                const llmCfg = await resolveAgentModelConfig(settings);
                if (!llmConfigError(llmCfg)) {
                  compactModel = createAgentModel({
                    ...(llmCfg.baseURL ? { baseURL: llmCfg.baseURL } : {}),
                    ...(llmCfg.modelId ? { modelId: llmCfg.modelId } : {}),
                    ...(llmCfg.apiKey ? { apiKey: llmCfg.apiKey } : {}),
                    ssrfPolicy: llmCfg.ssrfPolicy ?? {
                      blockPrivateAndLoopback: false,
                      requireHttps: false,
                    },
                  });
                }
              }
              return forceCompactCueThread({ repo, accountId, model: compactModel });
            }
          : undefined,
    });

    if (slashRes.kind === "reply") {
      markSlashTurnCompletedRecently(`${accountId}:${userMessageId}`);
      return { text: slashRes.text };
    }

    if (slashRes.kind === "new_with_prompt") {
      effectiveCleanText = slashRes.initialPrompt;
    } else if (slashRes.kind === "retry") {
      if (!slashRes.hasMissingAssistantReply || !slashRes.lastUserMessage) {
        markSlashTurnCompletedRecently(`${accountId}:${userMessageId}`);
        return { text: slashRes.text };
      }
      const recovered = extractPlainTextFromPartsJson(slashRes.lastUserMessage.partsJson).trim();
      if (!recovered) {
        markSlashTurnCompletedRecently(`${accountId}:${userMessageId}`);
        return { text: "上一轮未完成的消息没有可重试的文本内容，请直接重新发送。" };
      }
      effectiveCleanText = recovered;
      effectiveUserMessageId = slashRes.lastUserMessage.id;
      effectiveReplyMessageId = `${slashRes.lastUserMessage.id}_reply`;
      effectiveAlreadyHasUserMessage = true;
    }
  }

  const nowIso = new Date().toISOString();
  if (repo.appendMuseMessage && !effectiveAlreadyHasUserMessage) {
    await repo.appendMuseMessage({
      id: effectiveUserMessageId,
      accountId,
      role: "user",
      partsJson: JSON.stringify([{ type: "text", text: effectiveCleanText }]),
      channel: input.channel,
      createdAt: nowIso,
    });
  }

  const persistAssistantTurn = async (
    replyText: string,
    extraParts?: Array<Record<string, unknown>>,
  ) => {
    if (!repo.appendMuseMessage || !replyText.trim()) return;
    const parts: Array<Record<string, unknown>> = [{ type: "text", text: replyText.trim() }];
    if (extraParts && extraParts.length > 0) {
      parts.push(...extraParts);
    }
    await repo.appendMuseMessage({
      id: effectiveReplyMessageId,
      accountId,
      role: "assistant",
      partsJson: JSON.stringify(parts),
      channel: input.channel,
      createdAt: new Date().toISOString(),
    });
  };

  // Shortcut 1: Explicit approval or cancellation of a pending confirmation (critical for WeChat text UX)
  if (APPROVE_RE.test(effectiveCleanText) || CANCEL_RE.test(effectiveCleanText)) {
    const pending = await consumeLatestPendingConfirmationForUser({
      repo,
      accountId,
      channel: input.channel,
      externalUserId: input.externalUserId,
    });
    if (pending) {
      if (CANCEL_RE.test(effectiveCleanText)) {
        markConfirmConsumedRecently(`${accountId}:${pending.confirmId}`);
        const msg = `好的，已取消对《${pending.input.title}》的操作。`;
        await persistAssistantTurn(msg);
        return { text: msg };
      }
      let res: Awaited<ReturnType<typeof executeCueAction>>;
      try {
        res = await executeCueAction({
          input: {
            action: pending.input.action,
            tmdbId: pending.input.tmdbId,
            mediaType: pending.input.mediaType,
            title: pending.input.title,
            candidateId: pending.input.candidateId,
            reason: pending.input.reason,
            storageId: pending.input.storageId,
            seasonNumber: pending.input.seasonNumber,
            episodeNumber: pending.input.episodeNumber,
          },
          accountId,
          scope,
          toolCallId: `confirm_${pending.confirmId}`,
        });
      } catch (err) {
        // Restore pending confirmation so transient DB/queue/subtitle errors remain retryable!
        await restorePendingConfirmation({ repo, accountId, record: pending }).catch(() => undefined);
        throw err;
      }
      if (!res.ok) {
        // Restore pending confirmation on non-terminal/fixable failures (e.g. missing subtitle
        // token, invalid drive, or transient queue rejection) so user can retry after fixing.
        await restorePendingConfirmation({ repo, accountId, record: pending }).catch(() => undefined);
      } else {
        markConfirmConsumedRecently(`${accountId}:${pending.confirmId}`);
      }
      await persistAssistantTurn(res.message);
      return { text: res.message };
    }
  }

  // Shortcut 2: Structured quick-pick callback (`selectedChoice`) or numeric reply ("1".."4")
  // resolved deterministically against recently presented choices.
  let effectiveUserPrompt = effectiveCleanText;
  if (input.selectedChoice) {
    const recentChoices = await getRecentChoicesForUser({
      repo,
      accountId,
      channel: input.channel,
      externalUserId: input.externalUserId,
    });
    const indexed =
      input.selectedChoice.index !== undefined
        ? recentChoices?.[input.selectedChoice.index]
        : undefined;
    const picked =
      indexed &&
      indexed.tmdbId === input.selectedChoice.tmdbId &&
      indexed.mediaType === input.selectedChoice.mediaType
        ? indexed
        : recentChoices?.find(
            (c) =>
              c.tmdbId === input.selectedChoice!.tmdbId &&
              c.mediaType === input.selectedChoice!.mediaType,
          );
    if (picked) {
      effectiveUserPrompt = `我点选了刚推荐的《${picked.title}》(${picked.year}, ${
        picked.mediaType === "movie" ? "电影" : "剧集"
      }, 编号 ${picked.tmdbId}${picked.candidateId ? `, 候选 ${picked.candidateId}` : ""}${
        picked.inLibrary ? "，已在片库" : "，尚未入库"
      })。请根据状态告诉我怎么播放，或直接发起入库确认。`;
    }
  } else {
    const numMatch = CHOICE_NUM_RE.exec(effectiveCleanText);
    if (numMatch) {
      const recentChoices = await getRecentChoicesForUser({
        repo,
        accountId,
        channel: input.channel,
        externalUserId: input.externalUserId,
      });
      const picked = recentChoices?.[Number(numMatch[1]) - 1];
      if (picked) {
        effectiveUserPrompt = `我选第 ${numMatch[1]} 部：《${picked.title}》(${picked.year}, ${
          picked.mediaType === "movie" ? "电影" : "剧集"
        }, 编号 ${picked.tmdbId}${picked.candidateId ? `, 候选 ${picked.candidateId}` : ""}${
          picked.inLibrary ? "，已在片库" : "，尚未入库"
        }）。请根据状态告诉我怎么播放，或直接发起入库确认。`;
      }
    }
  }

  // Freeze the same root documents and compact index used by the web channel.
  const settings = getAccountScopedSettings(accountId);
  const [workspaceFiles, operationalLessons, rawThreadState, segmentBoundary, expectedThreadEpoch] =
    await Promise.all([
      loadCueWorkspace(repo, accountId),
      repo.listAgentMemories
        ? repo.listAgentMemories({ accountId, scope: "global" }).catch(() => [])
        : Promise.resolve([]),
      repo.getMuseThread ? repo.getMuseThread(accountId) : Promise.resolve(null),
      readCueSegmentBoundary(repo, accountId),
      repo.getAccountSetting(accountId, "muse:thread_epoch"),
    ]);
  const forgottenThrough = workspaceFiles.find(f => f.path === "MEMORY.md")?.forgottenThrough;
  const { effectiveThreadState: threadState, effectiveAfter } = resolveActiveSegmentThreadState(
    rawThreadState,
    segmentBoundary,
  );

  let recentRows: MuseMessageRecord[] = [];
  if (repo.listMuseMessages) {
    recentRows = await listActiveWindowMuseMessages(repo, accountId, {
      after: effectiveAfter,
      maxMessages: 40,
    });
  }

  // Keep up to 32 uncompacted messages (> 24 compaction trigger) so turns 17..23 are never lost before compaction fires.
  const windowRows = recentRows.filter((m) => m.id !== effectiveUserMessageId && (!forgottenThrough || m.createdAt > forgottenThrough)).slice(-32);
  const historyMessages = buildRecentConversationMessages(windowRows);
  historyMessages.push({ role: "user", content: effectiveUserPrompt });

  const llmCfg = await resolveAgentModelConfig(settings);
  const isOwner = true;
  const model =
    opts.model ??
    createAgentModel({
      ...(llmCfg.baseURL ? { baseURL: llmCfg.baseURL } : {}),
      ...(llmCfg.modelId ? { modelId: llmCfg.modelId } : {}),
      ...(llmCfg.apiKey ? { apiKey: llmCfg.apiKey } : {}),
      ssrfPolicy: llmCfg.ssrfPolicy ?? {
        blockPrivateAndLoopback: !isOwner,
        requireHttps: !isOwner,
      },
    });
  const reasoningProviderOptions = opts.model
    ? undefined
    : buildReasoningProviderOptions(llmCfg, "high");

  let stagedConfirmation: ChannelPendingConfirmationPayload | undefined;
  const skippedConfirmations: string[] = [];
  let presentedChoices: ChannelMediaChoice[] | undefined;

  const turnGuard = createCueAgentGuard(repo, accountId, windowRows.flatMap((row) => {
    try {
      const parts: unknown = JSON.parse(row.partsJson);
      return Array.isArray(parts) ? cueMediaFromStoredParts(row.role, parts) : [];
    } catch {
      return [];
    }
  }));
  const tools = createCueTools({
    preferenceTurn: {
      current: effectiveCleanText, model: () => model, signal: turnSignal,
      previous: windowRows.filter(row => row.role === "user" && row.channel === input.channel)
        .slice(-2).map(row => extractPlainTextFromPartsJson(row.partsJson)),
      indexRevision: workspaceFiles.find(f => f.path === "MEMORY.md")?.readToken, expectedThreadEpoch,
      preferenceRevision: cuePreferenceRevision(workspaceFiles), scope: cueMemoryScope(repo, accountId),
    },
    turnGuard,
    repo,
    accountId,
    scope,
    storageId: activeStorageId,
    llmCfg: { baseURL: llmCfg.baseURL, apiKey: llmCfg.apiKey },
    excludeMessageIds: [...windowRows.map((m) => m.id), effectiveUserMessageId],
    onInterceptMutatingAction: async (actionInput) => {
      if (stagedConfirmation) {
        const sameTarget =
          stagedConfirmation.tmdbId === actionInput.tmdbId &&
          stagedConfirmation.action === actionInput.action &&
          stagedConfirmation.seasonNumber === actionInput.seasonNumber &&
          stagedConfirmation.episodeNumber === actionInput.episodeNumber;
        if (!sameTarget) {
          skippedConfirmations.push(actionInput.title);
          return {
            confirmId: stagedConfirmation.confirmId,
            message: `当前文字渠道已有待确认操作《${stagedConfirmation.title}》，已暂缓《${actionInput.title}》，请等当前项确认后再单独发起。`,
          };
        }
        return {
          confirmId: stagedConfirmation.confirmId,
          message: `《${stagedConfirmation.title}》已有待确认审批项，等待用户确认后执行。`,
        };
      }
      const payload = await stagePendingConfirmation({
        repo,
        accountId,
        channel: input.channel,
        externalUserId: input.externalUserId,
        payload: {
          action: actionInput.action,
          tmdbId: actionInput.tmdbId,
          mediaType: actionInput.mediaType,
          title: actionInput.title,
          year: actionInput.year,
          posterPath: actionInput.posterPath,
          candidateId: actionInput.candidateId,
          reason: actionInput.reason,
          storageId: actionInput.storageId,
          seasonNumber: actionInput.seasonNumber,
          episodeNumber: actionInput.episodeNumber,
        },
      });
      stagedConfirmation = payload;
      return {
        confirmId: payload.confirmId,
        message: "已生成待确认审批项，等待用户在聊天中确认后执行。",
      };
    },
    loadLibrary: opts.loadLibrary ?? (() => loadLibraryForAccount(repo, accountId, scope)),
    searchCatalog:
      opts.searchCatalog ?? ((q) => getSearchViewForAccount(q, accountId, activeStorageId)),
  });

  const channelAddendum =
    input.channel === "wechat"
      ? "\n\n【当前沟通渠道：微信文字对话】请保持回复简洁清晰，勿使用复杂 Markdown 表格；如果触发了入库/换源/补字幕待确认，告知用户直接回复「确认」即可开始。"
      : "\n\n【当前沟通渠道：Telegram 对话】回复简洁清晰；如果触发了入库/换源/补字幕待确认，界面会自动附带确认按钮，提示用户点下方按钮确认即可。";

  const systemSections = [`${buildCueSystemPrompt({
    workspaceFiles,
    operationalLessons,
    threadState: forgottenThrough && (threadState?.compactedThroughCreatedAt ?? "") <= forgottenThrough ? null : threadState,
    supportsInteractiveChoice: false,
  })}${channelAddendum}`];
  const syncTelemetry = await loadCueSyncTelemetrySection(accountId);
  if (syncTelemetry) systemSections.push(syncTelemetry);
  const recall = await cueRecallContext({ repo, accountId, files: workspaceFiles, query: effectiveCleanText,
    system: systemSections.join("\n\n"), messages: historyMessages, tools, now: Date.now() });

  const result = await awaitWithAbort(
    generateText({
      model: guardCueModel(model, turnGuard, recall),
      system: recall.system,
      messages: historyMessages,
      tools,
      abortSignal: turnSignal,
      stopWhen: [stepCountIs(CUE_MAX_STEPS), () => recall.signal.aborted],
      prepareStep: turnGuard.prepareStep,
      ...(reasoningProviderOptions ? { providerOptions: reasoningProviderOptions } : {}),
    }),
    turnSignal,
  );
  throwIfAborted(turnSignal);

  // Extract `presentMediaChoices` payload if emitted during tool steps
  for (const step of result.steps ?? []) {
    for (const toolRes of step.toolResults ?? []) {
      if (toolRes.toolName === "presentMediaChoices" && toolRes.output && typeof toolRes.output === "object") {
        const out = toolRes.output as { choices?: ChannelMediaChoice[] };
        if (Array.isArray(out.choices) && out.choices.length > 0) {
          presentedChoices = out.choices.slice(0, 4);
        }
      }
    }
  }

  if (presentedChoices && presentedChoices.length > 0) {
    await saveRecentChoicesForUser({
      repo,
      accountId,
      channel: input.channel,
      externalUserId: input.externalUserId,
      choices: presentedChoices,
      sourceMessageId: effectiveReplyMessageId,
    });
  }

  const baseReplyText =
    result.text.trim() ||
    (stagedConfirmation
      ? `我已为《${stagedConfirmation.title}》准备好操作方案，等你确认后就立刻执行。`
      : presentedChoices
        ? "我为你挑了几部候选影片，选一部告诉我吧："
        : "处理好了，有需要随时叫我。");
  const unmentionedSkipped = [...new Set(skippedConfirmations)].filter(
    (title) => !baseReplyText.includes(title),
  );
  const replyText =
    unmentionedSkipped.length > 0
      ? `${baseReplyText}\n\n（当前渠道一次仅展示一项确认，${unmentionedSkipped.map((t) => `《${t}》`).join("、")}请等当前项处理后再发起。）`
      : baseReplyText;

  const extraParts: Array<Record<string, unknown>> = [];
  const webTainted = turnGuard.tainted;
  if (webTainted) extraParts.push({ type: "data-cue-external-read", data: true });
  const freshMedia = turnGuard.getFreshMedia();
  if (freshMedia.length > 0) extraParts.push({ type: CUE_VERIFIED_MEDIA_PART, data: freshMedia });
  if (stagedConfirmation) {
    extraParts.push({
      type: "data-channel-pending",
      data: {
        confirmId: stagedConfirmation.confirmId,
        action: stagedConfirmation.action,
        title: stagedConfirmation.title,
        tmdbId: stagedConfirmation.tmdbId,
      },
    });
  }
  if (presentedChoices && presentedChoices.length > 0) {
    extraParts.push({
      type: "data-channel-choices",
      data: presentedChoices.map((c) => ({ title: c.title, tmdbId: c.tmdbId, mediaType: c.mediaType })),
    });
  }
  await persistAssistantTurn(replyText, extraParts);

  // Trigger unified single-thread rolling compaction asynchronously (same as Web `/cue`)
  const promptTokens =
    typeof result.usage?.inputTokens === "number" && Number.isFinite(result.usage.inputTokens)
      ? result.usage.inputTokens
      : undefined;
  void maybeCompactCueThread({
    repo,
    accountId,
    model,
    ...(promptTokens !== undefined ? { latestPromptTokens: promptTokens } : {}),
  }).catch((err) => {
    console.warn("[cue-channel] compaction warning:", err instanceof Error ? err.message : String(err));
  });

  return {
    text: replyText,
    ...(presentedChoices ? { choices: presentedChoices } : {}),
    ...(stagedConfirmation ? { pendingConfirmation: stagedConfirmation } : {}),
  };
}

/**
 * Handles Telegram InlineKeyboard `mc:<confirmId>:ok|no` callback atomically.
 */
export async function handleChannelConfirmCallback(params: {
  accountId: string;
  callback: ChannelConfirmCallbackInput;
  repo?: WorkflowRepository | undefined;
}): Promise<ChannelConfirmCallbackResult> {
  const repo = params.repo ?? getWorkflowRepository();
  const consumed = await consumePendingConfirmationById({
    repo,
    accountId: params.accountId,
    confirmId: params.callback.confirmId,
    externalUserId: params.callback.externalUserId,
  });

  const recentKey = `${params.accountId}:${params.callback.confirmId}`;
  if (consumed.status !== "consumed") {
    const isDoubleTap = wasConfirmConsumedRecently(recentKey);
    return {
      ok: false,
      expired: !isDoubleTap,
      alreadyConsumed: isDoubleTap,
      message: isDoubleTap
        ? "该确认已处理过，无需重复点击。"
        : "这条确认请求已超过 15 分钟有效期，请重新告诉我。",
    };
  }
  markConfirmConsumedRecently(recentKey);

  const { record } = consumed;
  if (params.callback.decision === "no") {
    const msg = `好的，已取消对《${record.input.title}》的操作。`;
    if (repo.appendMuseMessage) {
      // Confirmation has already been atomically consumed; best-effort history note must not
      // fail the cancellation contract or leave buttons stuck.
      await repo
        .appendMuseMessage({
          id: `cb_${record.confirmId}_no`,
          accountId: params.accountId,
          role: "assistant",
          partsJson: JSON.stringify([{ type: "text", text: msg }]),
          channel: record.channel,
          createdAt: new Date().toISOString(),
        })
        .catch(() => undefined);
    }
    return { ok: true, message: msg };
  }

  const storages = await repo.listConnectedStorages(params.accountId);
  const activeStorage = storages.find((s) => s.status !== "frozen") ?? storages[0];
  const scope: WorkflowScope = {
    accountId: params.accountId,
    connectedStorageId: record.input.storageId ?? activeStorage?.id ?? null,
  };

  let res: Awaited<ReturnType<typeof executeCueAction>>;
  try {
    res = await executeCueAction({
      input: {
        action: record.input.action,
        tmdbId: record.input.tmdbId,
        mediaType: record.input.mediaType,
        title: record.input.title,
        candidateId: record.input.candidateId,
        reason: record.input.reason,
        storageId: record.input.storageId,
        seasonNumber: record.input.seasonNumber,
        episodeNumber: record.input.episodeNumber,
      },
      accountId: params.accountId,
      scope,
      toolCallId: `confirm_${record.confirmId}`,
    });
  } catch (err) {
    // Restore the pending confirmation & clear consumed mark so transient failures remain retryable!
    recentlyConsumedConfirmations.delete(recentKey);
    await restorePendingConfirmation({ repo, accountId: params.accountId, record }).catch(() => undefined);
    throw err;
  }

  if (!res.ok) {
    // Restore pending confirmation & release consumed marker on fixable failure so user can retry!
    recentlyConsumedConfirmations.delete(recentKey);
    await restorePendingConfirmation({ repo, accountId: params.accountId, record }).catch(() => undefined);
  }

  if (repo.appendMuseMessage) {
    await repo.appendMuseMessage({
      id: `cb_${record.confirmId}_ok`,
      accountId: params.accountId,
      role: "assistant",
      partsJson: JSON.stringify([{ type: "text", text: res.message }]),
      channel: record.channel,
      createdAt: new Date().toISOString(),
    });
  }

  return { ok: res.ok, message: res.message };
}

/** Zero-token `/queue` command summary for Telegram / channels. */
export async function formatChannelQueueSummary(
  accountId: string,
  repo: WorkflowRepository = getWorkflowRepository(),
): Promise<string> {
  const activeRuns = await repo.listActiveWorkflowRuns({ accountId, connectedStorageId: null });
  if (activeRuns.length === 0) {
    return "当前后台队列空闲，没有正在找片或转存的任务。";
  }
  const lines = activeRuns.slice(0, 8).map((r, i) => {
    const step = r.workflowRun.progress?.activity?.trim() || r.workflowRun.status;
    return `${i + 1}. 《${r.title.title}》 — ${step}`;
  });
  return `**当前后台队列（共 ${activeRuns.length} 项）**\n${lines.join("\n")}`;
}

/** Zero-token `/cancel` command handler for Telegram / channels. */
export async function cancelChannelPendingForUser(
  accountId: string,
  channel: ExternalChannelKind,
  externalUserId: string,
  repo: WorkflowRepository = getWorkflowRepository(),
): Promise<string> {
  const count = await clearPendingConfirmationsForUser({ repo, accountId, channel, externalUserId });
  return count > 0 ? `已取消 ${count} 条待确认操作。` : "当前没有待确认的操作。";
}
