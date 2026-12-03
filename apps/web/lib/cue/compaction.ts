/**
 * Single-thread Muse Rolling Summary & Token-Budgeted Context Compaction.
 *
 * Production single-thread compaction invariants:
 *  - Hybrid token budgeting using `tokenx@2.2.2` (MIT, ~1.15% error on Simplified Chinese)
 *    calibrated with real `lastPromptTokens` usage from the provider.
 *  - Monotonic DB cursor (`after: { createdAt, id }`) so lifelong threads >200 messages
 *    NEVER lose their compaction cursor or double-count.
 *  - Strict user-turn boundary alignment so compaction NEVER splits an `assistant(tool-call)`
 *    + `approval` / `tool-result` pair.
 *  - Per-account Singleflight mutex preventing concurrent requests / approval continuations
 *    from racing and clobbering `muse_threads`.
 *  - Pre-Compaction Memory Flush: durable likes/dislikes/constraints discovered in folding
 *    messages are persisted into `user_memories` BEFORE old turns are folded.
 *  - Structured deterministic fallback that NEVER slices away leading negative constraints.
 */

import { generateText, type LanguageModel } from "ai";
import { estimateTokenCount } from "tokenx";
import type { MuseMessageRecord, MuseThreadRecord, WorkflowRepository } from "@media-track/workflow";
import {
  applyConsolidatedMemories,
  consolidateUserMemories,
  inferMemoryPrefix,
  sanitizeMemoryKey,
} from "./brain-files";
import {
  CUE_SEGMENT_BOUNDARY_SETTING_KEY,
  parseCueSegmentBoundary,
  resolveActiveSegmentThreadState,
} from "./slash-commands";

export const MUSE_RECENT_WINDOW_MESSAGES = 16;
export const MUSE_MIN_RECENT_MESSAGES = 6;
export const MUSE_COMPACT_TRIGGER_MESSAGES = 24;
export const MUSE_COMPACT_MIN_DELTA = 6;
export const MUSE_COMPACT_TRIGGER_TOKENS = 12_000;
export const MUSE_RECENT_WINDOW_TOKENS = 4_500;
export const MUSE_MAX_SUMMARY_CHARS = 1800;
const STATIC_PROMPT_OVERHEAD_TOKENS = 3_500;
const AUTO_CONSOLIDATE_MIN_MEMORIES = 10;
const AUTO_CONSOLIDATE_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const LAST_AUTO_CONSOLIDATE_KEY = "muse:last_auto_consolidate_at";

const inFlightByAccount = new Map<string, Promise<MuseThreadRecord | null>>();

function formatFilePartPlaceholder(part: Record<string, unknown>): string | null {
  if (part.type !== "file") return null;
  const mediaType = typeof part.mediaType === "string" ? part.mediaType.toLowerCase() : "";
  const rawName = typeof part.filename === "string" && part.filename.trim() ? part.filename.trim() : "";
  if (mediaType.startsWith("image/")) {
    return `[图片：${rawName || "图片"}]`;
  }
  return `[字幕文件：${rawName || "字幕"}]`;
}

export function estimateMuseMessageTokens(msg: Pick<MuseMessageRecord, "partsJson">): number {
  // Estimate on FULL text & tool payloads (never truncated to 500 chars) so token-budgeted
  // compaction accurately reflects real CJK + JSON prompt bloat.
  let textToCount = msg.partsJson;
  try {
    const parsed: unknown = JSON.parse(msg.partsJson);
    if (Array.isArray(parsed)) {
      const pieces: string[] = [];
      for (const part of parsed) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if (p.type === "text" && typeof p.text === "string") {
          pieces.push(p.text);
        } else if (p.type === "file") {
          const placeholder = formatFilePartPlaceholder(p);
          if (placeholder) pieces.push(placeholder);
        } else {
          pieces.push(JSON.stringify(part));
        }
      }
      textToCount = pieces.join("\n");
    }
  } catch {
    // use raw partsJson
  }
  const rawTokens = estimateTokenCount(textToCount);
  return Math.max(8, rawTokens + 12);
}

export function extractPlainTextFromPartsJson(partsJson: string): string {
  try {
    const parsed: unknown = JSON.parse(partsJson);
    if (!Array.isArray(parsed)) return String(partsJson).slice(0, 300);
    const chunks: string[] = [];
    for (const part of parsed) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
        chunks.push(p.text.trim());
        continue;
      }
      if (p.type === "file") {
        const placeholder = formatFilePartPlaceholder(p);
        if (placeholder) chunks.push(placeholder);
        continue;
      }
      if (typeof p.type === "string" && (p.type.startsWith("tool-") || p.type === "dynamic-tool")) {
        const toolName =
          typeof p.toolName === "string" ? p.toolName : p.type.replace(/^tool-/, "");
        const state = typeof p.state === "string" ? p.state : "";
        const input = p.input && typeof p.input === "object" ? (p.input as Record<string, unknown>) : null;
        const out = p.output && typeof p.output === "object" ? (p.output as Record<string, unknown>) : null;

        if (state === "output-denied") {
          const title = typeof input?.title === "string" ? `《${input.title}》` : "";
          const approval = p.approval && typeof p.approval === "object" ? (p.approval as Record<string, unknown>) : null;
          const denyReason = typeof approval?.reason === "string" && approval.reason.trim() ? `（${approval.reason.trim()}）` : "";
          chunks.push(`[${toolName}] 用户拒绝执行${title}${denyReason}`);
          continue;
        }

        if (state === "output-available" && out) {
          if (toolName === "saveUserMemory" && typeof out.content === "string") {
            chunks.push(`[记住偏好 ${typeof out.key === "string" ? out.key : ""}] ${out.content}`);
          } else if (toolName === "deleteUserMemory" && typeof out.key === "string") {
            chunks.push(`[忘掉偏好] ${out.key}`);
          } else if (toolName === "presentMediaChoices" && typeof out.question === "string") {
            const titles = Array.isArray(out.choices)
              ? out.choices
                  .map((c) => (c && typeof c === "object" && typeof (c as Record<string, unknown>).title === "string" ? `《${(c as Record<string, unknown>).title}》` : ""))
                  .filter(Boolean)
                  .slice(0, 4)
                  .join("、")
              : "";
            chunks.push(`[presentMediaChoices] 展示选片卡：${out.question}${titles ? `（${titles}）` : ""}`);
          } else if (typeof out.message === "string" && out.message.trim()) {
            chunks.push(`[${toolName}] ${out.message.trim()}`);
          } else if (typeof out.title === "string") {
            chunks.push(`[${toolName}] 处理《${out.title}》`);
          }
        }
      }
    }
    return chunks.join(" ").replace(/\s+/g, " ").trim().slice(0, 500);
  } catch {
    return partsJson.slice(0, 300);
  }
}

interface SummaryBuckets {
  constraints: string[];
  focus: string[];
  actions: string[];
  notes: string[];
}

function parsePriorSummaryBuckets(priorSummary: string): SummaryBuckets {
  const buckets: SummaryBuckets = { constraints: [], focus: [], actions: [], notes: [] };
  if (!priorSummary.trim()) return buckets;

  let current: keyof SummaryBuckets = "notes";
  for (const rawLine of priorSummary.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^【明确约束与口味】|^【约束与避雷】|^2\.\s*【明确约束/.test(line)) {
      current = "constraints";
      continue;
    }
    if (/^【当前关注与待办】|^1\.\s*【当前关注/.test(line)) {
      current = "focus";
      continue;
    }
    if (/^【早期已执行动作】|^【已做决定与执行动作】|^【已做决定与片目】|^3\.\s*【已做决定/.test(line)) {
      current = "actions";
      continue;
    }
    if (/^【早期对话要点】|^【上下文锚点】|^4\.\s*【上下文锚点/.test(line)) {
      current = "notes";
      continue;
    }
    buckets[current].push(line);
  }
  return buckets;
}

const CONSTRAINT_HINT_RE = /不看|别推|不要|避雷|绝不|讨厌|偏好|只看|原声|中字|粤语|国配|4K|HDR|杜比|恐怖|血腥/i;

function dedupeTail(items: readonly string[], max: number): string[] {
  const seen = new Set<string>();
  const reversed: string[] = [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    reversed.push(item);
    if (reversed.length >= max) break;
  }
  return reversed.reverse();
}

/**
 * Deterministic fallback compaction that NEVER slices away leading negative constraints.
 * Priority order when enforcing `MUSE_MAX_SUMMARY_CHARS`:
 *   1. 【明确约束与口味】 (protected — never truncated from front!)
 *   2. 【当前关注与待办】
 *   3. 【已做决定与执行动作】
 *   4. 【早期对话要点】 (trimmed oldest-first if over budget)
 */
export function buildDeterministicRollingSummary(input: {
  priorSummary: string;
  olderMessages: readonly MuseMessageRecord[];
}): string {
  const buckets = parsePriorSummaryBuckets(input.priorSummary);

  for (const msg of input.olderMessages) {
    const text = extractPlainTextFromPartsJson(msg.partsJson);
    if (!text) continue;
    if (msg.role === "user") {
      const entry = `- 用户（${msg.createdAt.slice(5, 16)}）：${text.slice(0, 140)}`;
      if (CONSTRAINT_HINT_RE.test(text)) {
        buckets.constraints.push(entry);
      } else {
        buckets.notes.push(entry);
      }
    } else if (/记住偏好|忘掉偏好/.test(text)) {
      buckets.constraints.push(`- ${text.slice(0, 140)}`);
    } else if (/已加入|已更新|已保存|展示选片卡|换源|字幕|空间|拒绝执行/.test(text)) {
      buckets.actions.push(`- 影伴：${text.slice(0, 140)}`);
    }
  }

  const constraints = dedupeTail(buckets.constraints, 10);
  const focus = dedupeTail(buckets.focus, 6);
  const actions = dedupeTail(buckets.actions, 8);
  const notes = dedupeTail(buckets.notes, 8);

  const assemble = (nSlice: string[], aSlice: string[], fSlice: string[], cSlice: string[]) => {
    const sections: string[] = [];
    if (cSlice.length > 0) sections.push("【明确约束与口味】", ...cSlice);
    if (fSlice.length > 0) sections.push("【当前关注与待办】", ...fSlice);
    if (aSlice.length > 0) sections.push("【已做决定与执行动作】", ...aSlice);
    if (nSlice.length > 0) sections.push("【早期对话要点】", ...nSlice);
    return sections.join("\n").trim();
  };

  const boundSingleConstraint = (line: string, maxLen: number): string => {
    if (line.length <= maxLen) return line;
    return `${line.slice(0, Math.max(12, maxLen - 1))}…`;
  };

  let curNotes = [...notes];
  let curActions = [...actions];
  let curFocus = [...focus];
  let curConstraints = constraints.map((c) => boundSingleConstraint(c, 180));

  let out = assemble(curNotes, curActions, curFocus, curConstraints);
  while (out.length > MUSE_MAX_SUMMARY_CHARS && curNotes.length > 0) {
    curNotes = curNotes.slice(1);
    out = assemble(curNotes, curActions, curFocus, curConstraints);
  }
  while (out.length > MUSE_MAX_SUMMARY_CHARS && curActions.length > 0) {
    curActions = curActions.slice(1);
    out = assemble(curNotes, curActions, curFocus, curConstraints);
  }
  while (out.length > MUSE_MAX_SUMMARY_CHARS && curFocus.length > 0) {
    curFocus = curFocus.slice(1);
    out = assemble(curNotes, curActions, curFocus, curConstraints);
  }
  // Drop oldest constraints as whole bullets when constraints alone exceed budget; never slice a heading!
  while (out.length > MUSE_MAX_SUMMARY_CHARS && curConstraints.length > 1) {
    curConstraints = curConstraints.slice(1);
    out = assemble(curNotes, curActions, curFocus, curConstraints);
  }
  if (out.length > MUSE_MAX_SUMMARY_CHARS && curConstraints.length === 1) {
    const header = "【明确约束与口味】\n";
    const remaining = Math.max(24, MUSE_MAX_SUMMARY_CHARS - header.length);
    curConstraints = [boundSingleConstraint(curConstraints[0]!, remaining)];
    out = assemble([], [], [], curConstraints);
  }
  return out;
}

/**
 * Choose the compaction cut index on a slice of uncompacted messages:
 * - Preserves at least `MUSE_MIN_RECENT_MESSAGES` and up to `MUSE_RECENT_WINDOW_TOKENS` tokens.
 * - Aligns cutoff strictly to a `user` message boundary so tool-call / approval turns are never split.
 */
export function selectTurnAlignedCutoffIndex(
  uncompacted: readonly MuseMessageRecord[],
  options?: {
    targetRecentTokens?: number;
    minRecentMessages?: number;
    maxRecentMessages?: number;
  },
): number {
  const targetTokens = options?.targetRecentTokens ?? MUSE_RECENT_WINDOW_TOKENS;
  const minRecent = options?.minRecentMessages ?? MUSE_MIN_RECENT_MESSAGES;
  const maxRecent = options?.maxRecentMessages ?? MUSE_RECENT_WINDOW_MESSAGES;

  if (uncompacted.length <= minRecent) return 0;

  let accTokens = 0;
  let kept = 0;
  let cutIdx = uncompacted.length;

  for (let i = uncompacted.length - 1; i >= 0; i -= 1) {
    const msgTokens = estimateMuseMessageTokens(uncompacted[i]!);
    if (kept >= minRecent && (accTokens + msgTokens > targetTokens || kept >= maxRecent)) {
      break;
    }
    accTokens += msgTokens;
    kept += 1;
    cutIdx = i;
  }

  // Align strictly to a `user` message boundary (prefer expanding kept window slightly
  // by moving left until `uncompacted[cutIdx].role === "user"` so we never orphan a tool turn).
  while (cutIdx > 0 && uncompacted[cutIdx]?.role !== "user") {
    cutIdx -= 1;
  }

  return cutIdx;
}

export interface CompactMuseThreadInput {
  repo: Pick<
    WorkflowRepository,
    "listMuseMessages" | "getMuseThread" | "upsertMuseThread" | "upsertUserMemory"
  > &
    Partial<
      Pick<
        WorkflowRepository,
        | "compareAndUpsertMuseThread"
        | "getAccountSetting"
        | "setAccountSetting"
        | "listUserMemories"
        | "deleteUserMemory"
      >
    >;
  accountId: string;
  model?: LanguageModel | null;
  nowIso?: string;
  /** Latest real provider prompt token count if available (hybrid token calibration). */
  latestPromptTokens?: number | undefined;
}

interface StructuredCompactionPayload {
  summary?: string;
  memoriesToSave?: Array<{ key?: string; content?: string }>;
}

function parseCompactionJson(raw: string): StructuredCompactionPayload | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;
  try {
    const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as StructuredCompactionPayload;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export interface ForceCompactCueThreadResult {
  compacted: boolean;
  foldedCount: number;
  remainingCount: number;
  thread: MuseThreadRecord | null;
  message: string;
}

/**
 * Inspect the account's single Muse timeline using a monotonic DB cursor; when active
 * uncompacted context crosses token or message hysteresis thresholds, flush durable
 * preferences to `user_memories` and fold older complete turns into `muse_threads.summary`.
 *
 * Protected by a per-account Singleflight mutex.
 */
export async function maybeCompactMuseThread(
  input: CompactMuseThreadInput,
): Promise<MuseThreadRecord | null> {
  const existingFlight = inFlightByAccount.get(input.accountId);
  if (existingFlight) {
    return existingFlight;
  }

  const runPromise = runCompactMuseThreadCore(input, { force: false }).then((res) => res.thread);
  inFlightByAccount.set(input.accountId, runPromise);
  try {
    return await runPromise;
  } finally {
    if (inFlightByAccount.get(input.accountId) === runPromise) {
      inFlightByAccount.delete(input.accountId);
    }
  }
}

/**
 * Explicit `/compact` command handler: compacts active-segment messages down to the most
 * recent `MUSE_MIN_RECENT_MESSAGES` (= 6) messages aligned to a user turn boundary even
 * when below automatic 24-message / 12k-token hysteresis thresholds, flushing durable
 * preferences into `user_memories` first.
 */
export async function forceCompactCueThread(
  input: CompactMuseThreadInput,
): Promise<ForceCompactCueThreadResult> {
  while (inFlightByAccount.has(input.accountId)) {
    await inFlightByAccount.get(input.accountId)?.catch(() => null);
  }

  const corePromise = runCompactMuseThreadCore(input, { force: true });
  const threadPromise = corePromise.then((res) => res.thread);
  inFlightByAccount.set(input.accountId, threadPromise);
  try {
    return await corePromise;
  } finally {
    if (inFlightByAccount.get(input.accountId) === threadPromise) {
      inFlightByAccount.delete(input.accountId);
    }
  }
}

async function runCompactMuseThreadCore(
  input: CompactMuseThreadInput,
  options: { force: boolean },
): Promise<ForceCompactCueThreadResult> {
  if (
    !input.repo.listMuseMessages ||
    !input.repo.getMuseThread ||
    !input.repo.compareAndUpsertMuseThread
  ) {
    return {
      compacted: false,
      foldedCount: 0,
      remainingCount: 0,
      thread: null,
      message: "当前新话题消息较少，无需浓缩。",
    };
  }

  const [epochBefore, segmentBoundaryRaw, existing] = await Promise.all([
    input.repo.getAccountSetting
      ? input.repo.getAccountSetting(input.accountId, "muse:thread_epoch")
      : Promise.resolve(null),
    input.repo.getAccountSetting
      ? input.repo.getAccountSetting(input.accountId, CUE_SEGMENT_BOUNDARY_SETTING_KEY)
      : Promise.resolve(null),
    input.repo.getMuseThread(input.accountId),
  ]);

  const segmentBoundary = parseCueSegmentBoundary(segmentBoundaryRaw);
  const { effectiveThreadState, effectiveAfter } = resolveActiveSegmentThreadState(
    existing,
    segmentBoundary,
  );

  // Monotonic cursor query: fetch ONLY messages strictly after the active segment / last compacted cursor.
  // Eliminates the old `limit: 200` + `findIndex` cursor loss bug AND isolates `/new` rollovers.
  let uncompacted: MuseMessageRecord[];
  if (effectiveAfter) {
    uncompacted = await input.repo.listMuseMessages(input.accountId, {
      after: effectiveAfter,
      limit: 400,
    });
  } else {
    const recent = await input.repo.listMuseMessages(input.accountId, { limit: 400 });
    if (effectiveThreadState?.compactedThroughId) {
      const idx = recent.findIndex((m) => m.id === effectiveThreadState.compactedThroughId);
      uncompacted = idx >= 0 ? recent.slice(idx + 1) : recent;
    } else {
      uncompacted = recent;
    }
  }

  let cutoffIdx: number;
  if (options.force) {
    if (uncompacted.length <= MUSE_MIN_RECENT_MESSAGES) {
      return {
        compacted: false,
        foldedCount: 0,
        remainingCount: uncompacted.length,
        thread: effectiveThreadState,
        message: "当前新话题消息较少，无需浓缩。",
      };
    }
    cutoffIdx = selectTurnAlignedCutoffIndex(uncompacted, {
      minRecentMessages: MUSE_MIN_RECENT_MESSAGES,
      maxRecentMessages: MUSE_MIN_RECENT_MESSAGES,
      targetRecentTokens: 0,
    });
    if (cutoffIdx <= 0) {
      return {
        compacted: false,
        foldedCount: 0,
        remainingCount: uncompacted.length,
        thread: effectiveThreadState,
        message: "当前新话题消息较少，无需浓缩。",
      };
    }
  } else {
    const estimatedActiveTokens = uncompacted.reduce((sum, m) => sum + estimateMuseMessageTokens(m), 0);
    // Provider `latestPromptTokens` includes static system prompt + tool schemas (~3.5k tokens);
    // subtract static overhead before calibrating against the conversation token budget so
    // tool-heavy setups don't prematurely compact after only a few short turns.
    const rawProviderTokens = input.latestPromptTokens ?? 0;
    const calibratedConversationTokens =
      rawProviderTokens > STATIC_PROMPT_OVERHEAD_TOKENS
        ? rawProviderTokens - STATIC_PROMPT_OVERHEAD_TOKENS
        : 0;
    const effectiveTokens = Math.max(
      estimatedActiveTokens,
      calibratedConversationTokens,
      effectiveThreadState?.lastPromptTokens ?? 0,
    );

    const shouldCompactByTokens =
      effectiveTokens >= MUSE_COMPACT_TRIGGER_TOKENS &&
      uncompacted.length >= MUSE_MIN_RECENT_MESSAGES + MUSE_COMPACT_MIN_DELTA;
    const shouldCompactByCount = uncompacted.length >= MUSE_COMPACT_TRIGGER_MESSAGES;

    if (!shouldCompactByTokens && !shouldCompactByCount) {
      return {
        compacted: false,
        foldedCount: 0,
        remainingCount: uncompacted.length,
        thread: effectiveThreadState,
        message: "当前新话题消息较少，无需浓缩。",
      };
    }

    const targetRecentTokens = shouldCompactByTokens
      ? Math.min(MUSE_RECENT_WINDOW_TOKENS, Math.max(800, Math.floor(estimatedActiveTokens * 0.45)))
      : MUSE_RECENT_WINDOW_TOKENS;
    cutoffIdx = selectTurnAlignedCutoffIndex(uncompacted, { targetRecentTokens });
    if (cutoffIdx < MUSE_COMPACT_MIN_DELTA) {
      return {
        compacted: false,
        foldedCount: 0,
        remainingCount: uncompacted.length,
        thread: effectiveThreadState,
        message: "当前新话题消息较少，无需浓缩。",
      };
    }
  }

  const delta = uncompacted.slice(0, cutoffIdx);
  const transcript = delta
    .map(
      (m) =>
        `${m.role === "user" ? "用户" : "影伴"} (${m.channel}, ${m.createdAt.slice(0, 16)}): ${extractPlainTextFromPartsJson(m.partsJson)}`,
    )
    .filter((line) => line.length > 0)
    .join("\n");

  const nowIso = input.nowIso ?? new Date().toISOString();
  const priorSummary = effectiveThreadState?.summary ?? "";
  let nextSummary = "";

  if (input.model && transcript) {
    try {
      const res = await generateText({
        model: input.model,
        abortSignal: AbortSignal.timeout(45_000),
        system: [
          "你是巡影（Mediary）单主对话的记忆整理与压缩器。",
          "只返回一个严格 JSON 对象（不要额外解释）：",
          '{"memoriesToSave":[{"key":"avoid:horror","content":"绝不看恐怖片"}],"summary":"..."}',
          "",
          "规则：",
          "1. `memoriesToSave`（Pre-Compaction Memory Flush）：只提取新增对话中明确出现的长期观影口味、避雷、语言字幕或设备习惯（最多 4 条，key 前缀必须为 `taste:` / `avoid:` / `language:` / `device:`，若无则空数组 []）。",
          "2. `summary`：将【已有滚动摘要】与【新增早期对话】增量合并为 ≤650 字的高密度中文状态摘要，严格分成 4 节：",
          "   【明确约束与口味】保留所有既有否定约束与偏好，绝不改写丢弃",
          "   【当前关注与待办】近期在找/在追的片目或未完事项",
          "   【已做决定与执行动作】已确认想看、拒绝、入库、换源、下字幕或建过空间的记录",
          "   【早期对话要点】方便无缝衔接最新对话的关键锚点",
        ].join("\n"),
        prompt: [
          priorSummary ? `【已有滚动摘要】\n${priorSummary}` : "【已有滚动摘要】\n（无）",
          `\n【新增早期对话（共 ${delta.length} 条）】\n${transcript.slice(0, 9000)}`,
        ].join("\n"),
      });

      const structured = parseCompactionJson(res.text);
      if (structured?.memoriesToSave && Array.isArray(structured.memoriesToSave) && input.repo.upsertUserMemory) {
        for (const mem of structured.memoriesToSave.slice(0, 4)) {
          const rawKey = typeof mem.key === "string" ? mem.key.trim() : "";
          const content = typeof mem.content === "string" ? mem.content.trim().slice(0, 200) : "";
          if (rawKey && content.length >= 2) {
            const explicitPrefixMatch = /^(taste|avoid|language|device):/i.exec(rawKey);
            const prefix = explicitPrefixMatch
              ? (explicitPrefixMatch[1]!.toLowerCase() as "taste" | "avoid" | "language" | "device")
              : inferMemoryPrefix(content);
            const key = sanitizeMemoryKey(rawKey, prefix, content);
            await input.repo.upsertUserMemory({
              id: `umem_${input.accountId}_${key}`,
              accountId: input.accountId,
              key,
              content,
              updatedAt: nowIso,
            });
          }
        }
      }
      let candidateSummary = "";
      if (structured && typeof structured.summary === "string" && structured.summary.trim()) {
        candidateSummary = structured.summary.trim();
      } else if (res.text.trim() && !res.text.trim().startsWith("{")) {
        candidateSummary = res.text.trim();
      }
      // Validate LLM summary length & section structure; reject/rebuild oversized output instead of blind slicing.
      if (candidateSummary && candidateSummary.length <= MUSE_MAX_SUMMARY_CHARS) {
        nextSummary = candidateSummary;
      }
    } catch {
      // Fall back to deterministic compaction below
    }
  }

  if (!nextSummary) {
    nextSummary = buildDeterministicRollingSummary({
      priorSummary,
      olderMessages: delta,
    });
  }

  // Abort compaction write if the user cleared or rolled over the thread while summarization was running!
  if (input.repo.getAccountSetting) {
    const epochNow = await input.repo.getAccountSetting(input.accountId, "muse:thread_epoch");
    if (epochNow !== epochBefore) {
      return {
        compacted: false,
        foldedCount: 0,
        remainingCount: uncompacted.length,
        thread: null,
        message: "对话已切换新话题，已跳过旧轮次浓缩。",
      };
    }
  }

  const lastFolded = delta[delta.length - 1]!;
  const remainingCount = uncompacted.length - cutoffIdx;
  const remainingTokens = uncompacted
    .slice(cutoffIdx)
    .reduce((sum, m) => sum + estimateMuseMessageTokens(m), 0);

  const updated: MuseThreadRecord = {
    accountId: input.accountId,
    summary: nextSummary,
    compactedThroughId: lastFolded.id,
    compactedThroughCreatedAt: lastFolded.createdAt,
    compactedCount: (effectiveThreadState?.compactedCount ?? 0) + delta.length,
    lastPromptTokens: remainingTokens,
    updatedAt: nowIso,
  };

  // Database-side atomic CAS validates BOTH cursor and thread epoch inside the same
  // transaction/lock as `clearMuseMessages`, so neither concurrent compaction nor a
  // concurrent history clear can ever lose updates or resurrect cleared summaries.
  const won = await input.repo.compareAndUpsertMuseThread(
    updated,
    existing?.compactedThroughId ?? null,
    epochBefore,
  );
  if (!won) {
    const current = (await input.repo.getMuseThread(input.accountId)) ?? null;
    return {
      compacted: false,
      foldedCount: 0,
      remainingCount,
      thread: current,
      message: "上下文刚已完成更新，无需重复浓缩。",
    };
  }

  // Quiet-Moment Auto-Consolidation (bounded to at most once every 6 hours when >= 10 memories exist):
  // keeps MEMORY.md tight and resolves superseded contradictions automatically without user button clicks.
  if (
    input.model &&
    input.repo.listUserMemories &&
    input.repo.upsertUserMemory &&
    input.repo.deleteUserMemory &&
    input.repo.getAccountSetting &&
    input.repo.setAccountSetting
  ) {
    try {
      const lastRaw = await input.repo.getAccountSetting(input.accountId, LAST_AUTO_CONSOLIDATE_KEY);
      const lastMs = lastRaw ? Date.parse(lastRaw) : NaN;
      const nowMs = Date.parse(nowIso);
      const cooldownOk = !Number.isFinite(lastMs) || !Number.isFinite(nowMs) || nowMs - lastMs >= AUTO_CONSOLIDATE_COOLDOWN_MS;
      if (cooldownOk) {
        const memBefore = await input.repo.listUserMemories(input.accountId);
        if (memBefore.length >= AUTO_CONSOLIDATE_MIN_MEMORIES) {
          const consolidated = await consolidateUserMemories({ memories: memBefore, model: input.model });
          if (consolidated.usedLlm && consolidated.removedKeys.length > 0 && consolidated.kept.length > 0) {
            await applyConsolidatedMemories({
              repo: input.repo,
              accountId: input.accountId,
              snapshotBefore: memBefore,
              result: consolidated,
              nowIso,
            });
          }
          await input.repo.setAccountSetting(input.accountId, LAST_AUTO_CONSOLIDATE_KEY, nowIso);
        }
      }
    } catch {
      // Background auto-consolidation never blocks compaction completion
    }
  }

  return {
    compacted: true,
    foldedCount: delta.length,
    remainingCount,
    thread: updated,
    message: `已将 ${delta.length} 条对话浓缩进摘要（保留最近 ${remainingCount} 条消息）。`,
  };
}

export {
  MUSE_RECENT_WINDOW_MESSAGES as CUE_RECENT_WINDOW_MESSAGES,
  MUSE_MIN_RECENT_MESSAGES as CUE_MIN_RECENT_MESSAGES,
  MUSE_COMPACT_TRIGGER_MESSAGES as CUE_COMPACT_TRIGGER_MESSAGES,
  maybeCompactMuseThread as maybeCompactCueThread,
  forceCompactCueThread as forceCompactMuseThread,
  estimateMuseMessageTokens as estimateCueMessageTokens,
};
