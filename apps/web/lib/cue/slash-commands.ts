/**
 * Unified Cue "/" Slash Command Registry, Parser, Segment Rollover & Deterministic Executor.
 *
 * Single source of truth shared across:
 *  - Web `/cue` composer autocomplete palette & local execution
 *  - `POST /api/cue/history` & `POST /api/cue/chat` server interception
 *  - `runCueChannelTurn` headless channel engine (WeChat iLink & Telegram Bot)
 *
 * Keep this module free of `server-only` and `node:*` runtime imports so `"use client"`
 * components (`cue-chat-client.tsx`) and server workers share the exact same registry & parser.
 */

import type {
  ExternalChannelKind,
  MuseMessageRecord,
  MuseThreadRecord,
  UserMemoryRecord,
  WorkflowRepository,
} from "@media-track/workflow";
import type { ForceCompactCueThreadResult } from "./compaction";
import type { CueBrainDocRecord, CueSkillRecord, CueSkillSlug } from "./shared";

export const CUE_SEGMENT_BOUNDARY_SETTING_KEY = "cue:segment_boundary";
export const CUE_SEGMENT_MARKERS_SETTING_KEY = "cue:segment_markers";
export const MAX_CUE_SEGMENT_MARKERS = 50;

const THREAD_EPOCH_SETTING_KEY = "muse:thread_epoch";
const CHANNEL_PENDING_CONFIRMATIONS_SETTING_KEY = "channel_pending_confirmations";
const CHANNEL_RECENT_CHOICES_SETTING_KEY = "channel_recent_choices";
const USER_BRAIN_SETTING_KEY = "muse:brain:user";
const SKILL_SETTING_PREFIX = "cue:skill:";
const DEFAULT_MIN_RECENT_MESSAGES = 6;

const BUILTIN_SKILL_FALLBACKS: ReadonlyArray<{
  slug: CueSkillSlug;
  title: string;
  subtitle: string;
}> = [
  {
    slug: "taste-curation",
    title: "选片与策展手艺",
    subtitle: "推荐分寸、零剧透铁律与主题片单策展心法",
  },
  {
    slug: "source-and-subtitles",
    title: "选源与字幕手艺",
    subtitle: "画质权衡、字幕组甄别与片源核查经验",
  },
];

const STORAGE_PROVIDER_LABELS: Record<string, string> = {
  pan115: "115 网盘",
  quark: "夸克网盘",
  uc: "UC网盘",
  guangya: "光鸭云盘",
  tianyi: "天翼云盘",
  pan123: "123网盘",
};

export interface CueSegmentBoundary {
  createdAt: string;
  id: string;
  rolledAt: string;
}

export interface CueSegmentMarker {
  afterMessageId: string;
  createdAt: string;
  rolledAt: string;
}

export type CueSlashCommandName =
  | "new"
  | "compact"
  | "memory"
  | "skills"
  | "status"
  | "retry"
  | "help";

export interface CueSlashCommandSpec {
  name: CueSlashCommandName;
  command: `/${CueSlashCommandName}`;
  aliases: readonly string[];
  label: string;
  usage: string;
  acceptsArgs: boolean;
  argPlaceholder?: string | undefined;
  description: string;
}

export const CUE_SLASH_COMMANDS: readonly CueSlashCommandSpec[] = [
  {
    name: "new",
    command: "/new",
    aliases: ["reset"],
    label: "开启新话题",
    usage: "/new [新话题内容]",
    acceptsArgs: true,
    argPlaceholder: "可选：直接输入新话题首句",
    description: "开启新一段对话（旧记录保留归档，仍可随时上翻与跨段检索）",
  },
  {
    name: "compact",
    command: "/compact",
    aliases: [],
    label: "立即浓缩上下文",
    usage: "/compact",
    acceptsArgs: false,
    description: "将较早对话提炼进长期摘要，释放当前上下文窗口",
  },
  {
    name: "memory",
    command: "/memory",
    aliases: [],
    label: "查看或检索观影记忆",
    usage: "/memory [关键词]",
    acceptsArgs: true,
    argPlaceholder: "可选：按关键词筛选偏好与避雷",
    description: "查看影伴已记住的口味与避雷（在网页端可直接打开记忆档案）",
  },
  {
    name: "skills",
    command: "/skills",
    aliases: [],
    label: "查看手艺书技能",
    usage: "/skills",
    acceptsArgs: false,
    description: "查看当前启用的影伴手艺书（选片策展、排障、字幕等）",
  },
  {
    name: "status",
    command: "/status",
    aliases: [],
    label: "系统与网盘状态快照",
    usage: "/status",
    acceptsArgs: false,
    description: "查看当前模型、已连网盘状态、后台获取队列与会话摘要",
  },
  {
    name: "retry",
    command: "/retry",
    aliases: [],
    label: "重试上一轮回复",
    usage: "/retry",
    acceptsArgs: false,
    description: "重新生成上一轮中断或失败的回复",
  },
  {
    name: "help",
    command: "/help",
    aliases: [],
    label: "查看可用斜杠命令",
    usage: "/help",
    acceptsArgs: false,
    description: "列出全部 / 快捷指令与用法说明",
  },
] as const;

const COMMAND_LOOKUP = new Map<string, CueSlashCommandSpec>();
for (const spec of CUE_SLASH_COMMANDS) {
  COMMAND_LOOKUP.set(spec.name, spec);
  for (const alias of spec.aliases) {
    COMMAND_LOOKUP.set(alias.toLowerCase(), spec);
  }
}

export type ParsedCueSlashCommand =
  | {
      kind: "known";
      command: CueSlashCommandName;
      spec: CueSlashCommandSpec;
      rawCommand: string;
      args: string;
    }
  | {
      kind: "unknown";
      command: null;
      rawCommand: string;
      args: string;
    };

/**
 * Strict slash command parser:
 * - Matches ONLY when trimmed input begins with `/` followed immediately by ASCII letters
 *   `^\/([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$`.
 * - NEVER misclassifies Unix/NAS file paths like `/mnt/nvme/movie.mkv`, `/115/电影`, or URLs,
 *   because tokens containing `/` or `.` or starting with digits do not match.
 * - Intercepts both known commands AND unknown `/foo` commands so typos never leak to the LLM.
 */
const SLASH_COMMAND_RE = /^\/([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/;

export function parseCueSlashCommand(text: string): ParsedCueSlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = SLASH_COMMAND_RE.exec(trimmed);
  if (!match) return null;

  const rawCommand = match[1]!;
  if (rawCommand.includes("/")) return null;
  const normalized = rawCommand.toLowerCase();
  const args = (match[2] ?? "").trim();

  const spec = COMMAND_LOOKUP.get(normalized);
  if (spec) {
    return {
      kind: "known",
      command: spec.name,
      spec,
      rawCommand,
      args,
    };
  }

  return {
    kind: "unknown",
    command: null,
    rawCommand,
    args,
  };
}

/**
 * Filter `CUE_SLASH_COMMANDS` for the Web `/cue` composer autocomplete palette.
 * Supports prefix & substring matching on command name, aliases, and Chinese label/description.
 */
export function filterCueSlashCommands(rawInput: string): CueSlashCommandSpec[] {
  if (!rawInput.startsWith("/") || rawInput.includes("\n")) return [];
  const afterSlash = rawInput.slice(1);
  // Hide autocomplete menu if the user is typing a path like `/mnt/nvme` or already entered whitespace + args
  if (afterSlash.includes("/") || /\s/.test(afterSlash)) return [];

  const q = afterSlash.trim().toLowerCase();
  if (!q) return [...CUE_SLASH_COMMANDS];

  const prefixMatches: CueSlashCommandSpec[] = [];
  const substringMatches: CueSlashCommandSpec[] = [];

  for (const spec of CUE_SLASH_COMMANDS) {
    const isPrefix =
      spec.name.startsWith(q) ||
      spec.aliases.some((a) => a.toLowerCase().startsWith(q)) ||
      spec.label.toLowerCase().startsWith(q);
    if (isPrefix) {
      prefixMatches.push(spec);
      continue;
    }
    const isSubstring =
      spec.name.includes(q) ||
      spec.aliases.some((a) => a.toLowerCase().includes(q)) ||
      spec.label.toLowerCase().includes(q) ||
      spec.description.toLowerCase().includes(q);
    if (isSubstring) {
      substringMatches.push(spec);
    }
  }

  return [...prefixMatches, ...substringMatches];
}

export function compareCueMessageCursors(
  a: { createdAt: string; id: string },
  b: { createdAt: string; id: string },
): number {
  if (a.createdAt < b.createdAt) return -1;
  if (a.createdAt > b.createdAt) return 1;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

export function parseCueSegmentBoundary(raw: string | null | undefined): CueSegmentBoundary | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CueSegmentBoundary>;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.createdAt === "string" &&
      parsed.createdAt.trim() &&
      typeof parsed.id === "string" &&
      parsed.id.trim()
    ) {
      return {
        createdAt: parsed.createdAt.trim(),
        id: parsed.id.trim(),
        rolledAt:
          typeof parsed.rolledAt === "string" && parsed.rolledAt.trim()
            ? parsed.rolledAt.trim()
            : parsed.createdAt.trim(),
      };
    }
  } catch {
    // ignore malformed setting
  }
  return null;
}

export function parseCueSegmentMarkers(raw: string | null | undefined): CueSegmentMarker[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: CueSegmentMarker[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Partial<CueSegmentMarker>;
      if (typeof rec.afterMessageId !== "string" || !rec.afterMessageId.trim()) continue;
      const rolledAt =
        typeof rec.rolledAt === "string" && rec.rolledAt.trim()
          ? rec.rolledAt.trim()
          : typeof rec.createdAt === "string" && rec.createdAt.trim()
            ? rec.createdAt.trim()
            : "";
      if (!rolledAt) continue;
      const createdAt =
        typeof rec.createdAt === "string" && rec.createdAt.trim() ? rec.createdAt.trim() : rolledAt;
      out.push({
        afterMessageId: rec.afterMessageId.trim(),
        createdAt,
        rolledAt,
      });
    }
    return out.slice(-MAX_CUE_SEGMENT_MARKERS);
  } catch {
    return [];
  }
}

export async function readCueSegmentBoundary(
  repo: Pick<WorkflowRepository, "getAccountSetting">,
  accountId: string,
): Promise<CueSegmentBoundary | null> {
  if (!accountId || accountId === "acct_unauthenticated") return null;
  const raw = await repo
    .getAccountSetting(accountId, CUE_SEGMENT_BOUNDARY_SETTING_KEY)
    .catch(() => null);
  return parseCueSegmentBoundary(raw);
}

/** A missing/cleared setting is valid; corruption or a failed read must never widen a deletion scope. */
export async function readCueSegmentBoundaryStrict(
  repo: Pick<WorkflowRepository, "getAccountSetting">,
  accountId: string,
): Promise<CueSegmentBoundary | null> {
  const raw = await repo.getAccountSetting(accountId, CUE_SEGMENT_BOUNDARY_SETTING_KEY);
  if (raw === null || raw === "") return null; // Full history clear writes the empty-string sentinel.
  const boundary = parseCueSegmentBoundary(raw);
  // The cursor compares timestamp strings lexically, so a parseable but non-canonical date is unsafe.
  if (!boundary || !Number.isFinite(Date.parse(boundary.createdAt)) ||
    new Date(boundary.createdAt).toISOString() !== boundary.createdAt) {
    throw new Error("Invalid Cue segment boundary");
  }
  return boundary;
}

export async function readCueSegmentMarkers(
  repo: Pick<WorkflowRepository, "getAccountSetting">,
  accountId: string,
): Promise<CueSegmentMarker[]> {
  if (!accountId || accountId === "acct_unauthenticated") return [];
  const raw = await repo
    .getAccountSetting(accountId, CUE_SEGMENT_MARKERS_SETTING_KEY)
    .catch(() => null);
  return parseCueSegmentMarkers(raw);
}

/**
 * Resolve the effective active-segment `after` cursor and `MuseThreadRecord` so archived
 * segments NEVER leak rolling summaries, compaction counts, or messages into the active window.
 */
export function resolveActiveSegmentThreadState(
  threadState: MuseThreadRecord | null | undefined,
  boundary: CueSegmentBoundary | null | undefined,
): {
  effectiveThreadState: MuseThreadRecord | null;
  effectiveAfter: { createdAt: string; id: string } | null;
} {
  const normalizedThread = threadState ?? null;
  if (!boundary) {
    const after =
      normalizedThread?.compactedThroughCreatedAt && normalizedThread.compactedThroughId
        ? {
            createdAt: normalizedThread.compactedThroughCreatedAt,
            id: normalizedThread.compactedThroughId,
          }
        : null;
    return { effectiveThreadState: normalizedThread, effectiveAfter: after };
  }

  const boundaryCursor = { createdAt: boundary.createdAt, id: boundary.id };
  if (normalizedThread?.compactedThroughCreatedAt && normalizedThread.compactedThroughId) {
    const threadCursor = {
      createdAt: normalizedThread.compactedThroughCreatedAt,
      id: normalizedThread.compactedThroughId,
    };
    if (compareCueMessageCursors(threadCursor, boundaryCursor) >= 0) {
      return {
        effectiveThreadState: normalizedThread,
        effectiveAfter: threadCursor,
      };
    }
  }

  return {
    effectiveThreadState: null,
    effectiveAfter: boundaryCursor,
  };
}

/**
 * Load chronological messages strictly inside the active working window (`> afterCursor`),
 * returning up to the most recent `maxMessages` rows without ever leaking archived segments.
 */
export async function listActiveWindowMuseMessages(
  repo: Pick<WorkflowRepository, "listMuseMessages">,
  accountId: string,
  options: {
    after: { createdAt: string; id: string } | null;
    maxMessages: number;
  },
): Promise<MuseMessageRecord[]> {
  if (!repo.listMuseMessages) return [];
  const cap = Math.max(1, Math.min(500, options.maxMessages));
  if (!options.after) {
    return repo.listMuseMessages(accountId, { limit: cap });
  }
  const afterRows = await repo.listMuseMessages(accountId, {
    after: options.after,
    limit: 500,
  });
  if (afterRows.length < 500) {
    return afterRows.length > cap ? afterRows.slice(-cap) : afterRows;
  }
  // Active window alone has >= 500 messages; fetch newest `cap` and strictly guard `> after`
  const tail = await repo.listMuseMessages(accountId, { limit: cap });
  return tail.filter((m) => compareCueMessageCursors(m, options.after!) > 0);
}

/**
 * Build an inclusive `before` cursor that includes `boundary` itself when paginating upward
 * into an archived segment from an empty active segment (`listMuseMessages.before` uses strict `<`).
 */
export function buildInclusiveBeforeCursor(boundary: {
  createdAt: string;
  id: string;
}): { createdAt: string; id: string } {
  return {
    createdAt: boundary.createdAt,
    id: `${boundary.id}\uffff`,
  };
}

export function formatUnknownCueSlashCommandHint(rawCommand: string): string {
  const validList = CUE_SLASH_COMMANDS.map((c) => c.command).join(", ");
  return `未识别的快捷指令 \`/${rawCommand}\`。可用斜杠命令：${validList}（输入 \`/help\` 查看详细说明）。`;
}

export function formatCueHelpDigest(): string {
  const lines = [
    "**影伴快捷斜杠指令**",
    "",
    "- `/new [新话题内容]`（别名 `/reset`）— 开启新一段对话（旧记录无损归档，仍可上翻查看与跨段检索）",
    "- `/compact` — 立即将较早对话提炼进长期摘要，释放当前上下文窗口",
    "- `/memory [关键词]` — 查看或按关键词检索已记住的口味、避雷与选源习惯",
    "- `/skills` — 查看当前启用的影伴手艺书（选片策展、选源与字幕等）",
    "- `/status` — 查看当前模型、网盘连接状态、后台获取队列与会话摘要",
    "- `/retry` — 重新生成上一轮中断或失败的回复",
    "- `/help` — 列出全部 `/` 快捷指令与用法说明",
  ];
  return lines.join("\n");
}

function extractUserDocExcerpt(userDocContent: string | null | undefined, isCustomized: boolean): string | null {
  if (!isCustomized || !userDocContent?.trim()) return null;
  const lines = userDocContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (lines.length === 0) return null;
  return lines.slice(0, 4).join("\n");
}

export function formatCueMemoriesDigest(input: {
  memories: readonly UserMemoryRecord[];
  query?: string | undefined;
  userBrainDoc?: Pick<CueBrainDocRecord, "content" | "isCustomized"> | null | undefined;
}): string {
  const rawQuery = (input.query ?? "").trim();
  const q = rawQuery.toLowerCase();
  const matched = q
    ? input.memories.filter(
        (m) => m.content.toLowerCase().includes(q) || m.key.toLowerCase().includes(q),
      )
    : [...input.memories];

  const userExcerpt = extractUserDocExcerpt(
    input.userBrainDoc?.content,
    Boolean(input.userBrainDoc?.isCustomized),
  );
  const matchingExcerpt =
    userExcerpt && (!q || userExcerpt.toLowerCase().includes(q)) ? userExcerpt : null;

  if (matched.length === 0 && !matchingExcerpt) {
    if (rawQuery) {
      return `未找到包含「${rawQuery}」的观影记忆（当前共记住 ${input.memories.length} 条偏好）。`;
    }
    return "当前还没有记录观影口味或避雷偏好。直接告诉我你喜欢的题材、导演或避雷项，我就会自动记住。";
  }

  const tastes: string[] = [];
  const avoids: string[] = [];
  const sourceHabits: string[] = [];

  for (const m of matched) {
    const k = m.key.toLowerCase();
    const bullet = `- ${m.content.trim()}`;
    if (k.startsWith("avoid:")) {
      avoids.push(bullet);
    } else if (k.startsWith("language:") || k.startsWith("device:")) {
      sourceHabits.push(bullet);
    } else {
      tastes.push(bullet);
    }
  }

  const sections: string[] = [
    rawQuery
      ? `**观影记忆检索：「${rawQuery}」（命中 ${matched.length} 条）**`
      : `**已记住的观影记忆（共 ${matched.length} 条）**`,
  ];

  if (tastes.length > 0) {
    sections.push("", "**口味偏好**", ...tastes);
  }
  if (avoids.length > 0) {
    sections.push("", "**避雷边界**", ...avoids);
  }
  if (sourceHabits.length > 0) {
    sections.push("", "**选源习惯**", ...sourceHabits);
  }
  if (matchingExcerpt) {
    sections.push("", "**观影画像（USER.md 摘录）**", matchingExcerpt);
  }

  return sections.join("\n");
}

export function formatCueSkillsDigest(skills: readonly CueSkillRecord[]): string {
  if (skills.length === 0) {
    return "当前没有启用的手艺书技能。";
  }
  const lines = [`**当前启用的影伴手艺书（共 ${skills.length} 册）**`, ""];
  for (const skill of skills) {
    const source = !skill.updatedAt
      ? "内置"
      : skill.locked
        ? "自定义（已锁定）"
        : "自定义 / 影伴沉淀";
    lines.push(`- **${skill.title}**（\`${skill.slug}\` · ${source}）— ${skill.subtitle}`);
  }
  return lines.join("\n");
}

export interface CueStatusSnapshotInput {
  modelLabel: string;
  drives: ReadonlyArray<{
    id: string;
    label: string;
    status: "active" | "frozen";
    frozenReason?: string | null | undefined;
  }>;
  activeQueueCount: number;
  segmentMessageCount: number;
  compactedCount: number;
  hasRollingSummary: boolean;
  hasArchivedSegments: boolean;
  memoriesCount: number;
}

export function formatCueStatusDigest(snapshot: CueStatusSnapshotInput): string {
  const activeDrives = snapshot.drives.filter((d) => d.status === "active");
  const frozenDrives = snapshot.drives.filter((d) => d.status === "frozen");

  let driveSummary: string;
  if (snapshot.drives.length === 0) {
    driveSummary = "暂未绑定网盘";
  } else {
    const parts = snapshot.drives.map((d) =>
      d.status === "frozen" ? `${d.label}（凭证已失效）` : `${d.label}（正常）`,
    );
    driveSummary = `${parts.join("、")}（正常 ${activeDrives.length} · 失效 ${frozenDrives.length}）`;
  }

  const queueSummary =
    snapshot.activeQueueCount > 0 ? `${snapshot.activeQueueCount} 项进行中` : "空闲（0 项进行中）";

  const segmentBits = [`当前话题 ${snapshot.segmentMessageCount} 条消息`];
  if (snapshot.compactedCount > 0) {
    segmentBits.push(`已浓缩 ${snapshot.compactedCount} 条更早对话`);
  } else if (snapshot.hasRollingSummary) {
    segmentBits.push("含滚动摘要");
  }
  if (snapshot.hasArchivedSegments) {
    segmentBits.push("旧话题已归档保留");
  }

  return [
    "**影伴系统与网盘状态快照**",
    "",
    `- **当前模型**：${snapshot.modelLabel || "未配置模型"}`,
    `- **已连网盘**：${driveSummary}`,
    `- **后台获取队列**：${queueSummary}`,
    `- **当前会话窗口**：${segmentBits.join(" · ")}`,
    `- **长期观影记忆**：已记住 ${snapshot.memoriesCount} 条偏好与避雷`,
  ].join("\n");
}

export interface ExecuteCueSegmentRolloverOptions {
  repo: Pick<WorkflowRepository, "getAccountSetting" | "setAccountSetting"> &
    Partial<
      Pick<
        WorkflowRepository,
        "listMuseMessages" | "getMuseThread" | "upsertMuseThread" | "compareAndSetAccountSetting"
      >
    >;
  accountId: string;
  nowIso?: string | undefined;
  channel?: ExternalChannelKind | undefined;
  externalUserId?: string | undefined;
  onCancelBackgroundWork?: (() => void | Promise<void>) | undefined;
}

export interface CueSegmentRolloverResult {
  rolledAt: string;
  boundary: CueSegmentBoundary | null;
  segmentMarkers: CueSegmentMarker[];
  hasArchivedSegments: boolean;
  archivedBeforeCursor: { createdAt: string; id: string } | null;
  nextEpoch: string;
}

/**
 * Non-destructive `/new` segment rollover:
 *  - ZERO SQL deletions on `muse_messages` (`searchMuseMessages` keeps full lifelong recall!)
 *  - Records `cue:segment_boundary` + appends bounded `cue:segment_markers` (max 50)
 *  - Resets `muse_threads` active rolling summary (`summary: ""`, `compactedCount: 0`)
 *  - Bumps `muse:thread_epoch`, aborts background review, and clears pending confirmations
 */
export async function executeCueSegmentRollover(
  options: ExecuteCueSegmentRolloverOptions,
): Promise<CueSegmentRolloverResult> {
  const { repo, accountId } = options;
  const nowIso = options.nowIso ?? new Date().toISOString();

  if (options.onCancelBackgroundWork) {
    await options.onCancelBackgroundWork();
  }

  // 1. Bump thread epoch FIRST so any in-flight live turn or compaction aborts its writeback.
  const prevEpochRaw = await repo.getAccountSetting(accountId, THREAD_EPOCH_SETTING_KEY).catch(() => null);
  const nextEpoch = String((Number(prevEpochRaw) || 0) + 1);
  await repo.setAccountSetting(accountId, THREAD_EPOCH_SETTING_KEY, nextEpoch);

  // 2. Clear pending channel confirmations & quick-pick choices so stale old-topic actions never carry over.
  await clearPendingChannelStateOnRollover(repo, accountId, options.channel, options.externalUserId);

  // 3. Inspect latest persisted message without deleting a single row.
  const latestRows = repo.listMuseMessages
    ? await repo.listMuseMessages(accountId, { limit: 1 })
    : [];
  const latestMsg = latestRows[latestRows.length - 1] ?? null;

  let boundary: CueSegmentBoundary | null = null;
  let segmentMarkers = await readCueSegmentMarkers(repo, accountId);

  if (latestMsg) {
    boundary = {
      createdAt: latestMsg.createdAt,
      id: latestMsg.id,
      rolledAt: nowIso,
    };
    await repo.setAccountSetting(
      accountId,
      CUE_SEGMENT_BOUNDARY_SETTING_KEY,
      JSON.stringify(boundary),
    );

    const deduped = segmentMarkers.filter((m) => m.afterMessageId !== latestMsg.id);
    segmentMarkers = [
      ...deduped,
      {
        afterMessageId: latestMsg.id,
        createdAt: latestMsg.createdAt,
        rolledAt: nowIso,
      },
    ].slice(-MAX_CUE_SEGMENT_MARKERS);
    await repo.setAccountSetting(
      accountId,
      CUE_SEGMENT_MARKERS_SETTING_KEY,
      JSON.stringify(segmentMarkers),
    );

    if (repo.upsertMuseThread) {
      await repo.upsertMuseThread({
        accountId,
        summary: "",
        compactedThroughId: latestMsg.id,
        compactedThroughCreatedAt: latestMsg.createdAt,
        lastPromptTokens: 0,
        compactedCount: 0,
        updatedAt: nowIso,
      });
    }
  } else {
    boundary = await readCueSegmentBoundary(repo, accountId);
    const existingThread = repo.getMuseThread ? await repo.getMuseThread(accountId) : null;
    const cursorId = boundary?.id ?? existingThread?.compactedThroughId;
    const cursorCreatedAt = boundary?.createdAt ?? existingThread?.compactedThroughCreatedAt;
    if (repo.upsertMuseThread && cursorId) {
      await repo.upsertMuseThread({
        accountId,
        summary: "",
        compactedThroughId: cursorId,
        ...(cursorCreatedAt ? { compactedThroughCreatedAt: cursorCreatedAt } : {}),
        lastPromptTokens: 0,
        compactedCount: 0,
        updatedAt: nowIso,
      });
    }
  }

  return {
    rolledAt: nowIso,
    boundary,
    segmentMarkers,
    hasArchivedSegments: Boolean(boundary),
    archivedBeforeCursor: boundary ? buildInclusiveBeforeCursor(boundary) : null,
    nextEpoch,
  };
}

async function clearPendingChannelStateOnRollover(
  repo: Pick<WorkflowRepository, "getAccountSetting" | "setAccountSetting"> &
    Partial<Pick<WorkflowRepository, "compareAndSetAccountSetting">>,
  accountId: string,
  channel?: ExternalChannelKind,
  externalUserId?: string,
): Promise<void> {
  try {
    if (channel && externalUserId) {
      const rawPending = await repo.getAccountSetting(accountId, CHANNEL_PENDING_CONFIRMATIONS_SETTING_KEY);
      if (rawPending?.trim()) {
        const parsed = JSON.parse(rawPending) as Record<
          string,
          { channel?: string; externalUserId?: string }
        >;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const next: Record<string, unknown> = {};
          let changed = false;
          for (const [k, v] of Object.entries(parsed)) {
            if (v?.channel === channel && v?.externalUserId === externalUserId) {
              changed = true;
            } else {
              next[k] = v;
            }
          }
          if (changed) {
            if (repo.compareAndSetAccountSetting) {
              await repo.compareAndSetAccountSetting(
                accountId,
                CHANNEL_PENDING_CONFIRMATIONS_SETTING_KEY,
                rawPending,
                JSON.stringify(next),
              );
            } else {
              await repo.setAccountSetting(
                accountId,
                CHANNEL_PENDING_CONFIRMATIONS_SETTING_KEY,
                JSON.stringify(next),
              );
            }
          }
        }
      }
      const rawChoices = await repo.getAccountSetting(accountId, CHANNEL_RECENT_CHOICES_SETTING_KEY);
      if (rawChoices?.trim()) {
        const parsed = JSON.parse(rawChoices) as Record<string, unknown>;
        const slot = `${channel}:${externalUserId}`;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && slot in parsed) {
          const { [slot]: _dropped, ...rest } = parsed;
          await repo.setAccountSetting(
            accountId,
            CHANNEL_RECENT_CHOICES_SETTING_KEY,
            JSON.stringify(rest),
          );
        }
      }
      return;
    }

    // Account-wide rollover from Web `/cue`: clear all pending confirmations & stale choices
    const rawPending = await repo.getAccountSetting(accountId, CHANNEL_PENDING_CONFIRMATIONS_SETTING_KEY);
    if (rawPending && rawPending !== "{}") {
      await repo.setAccountSetting(accountId, CHANNEL_PENDING_CONFIRMATIONS_SETTING_KEY, "{}");
    }
    const rawChoices = await repo.getAccountSetting(accountId, CHANNEL_RECENT_CHOICES_SETTING_KEY);
    if (rawChoices && rawChoices !== "{}") {
      await repo.setAccountSetting(accountId, CHANNEL_RECENT_CHOICES_SETTING_KEY, "{}");
    }
  } catch {
    // Non-fatal best-effort cleanup
  }
}

async function readUserBrainDocFallback(
  repo: Pick<WorkflowRepository, "getAccountSetting">,
  accountId: string,
): Promise<Pick<CueBrainDocRecord, "content" | "isCustomized"> | null> {
  const raw = await repo.getAccountSetting(accountId, USER_BRAIN_SETTING_KEY).catch(() => null);
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as { content?: unknown };
    if (typeof parsed?.content === "string" && parsed.content.trim()) {
      return { content: parsed.content.trim(), isCustomized: true };
    }
  } catch {
    return { content: raw.trim(), isCustomized: true };
  }
  return null;
}

async function readSkillsFallback(
  repo: Pick<WorkflowRepository, "getAccountSetting">,
  accountId: string,
): Promise<CueSkillRecord[]> {
  const out: CueSkillRecord[] = [];
  for (const spec of BUILTIN_SKILL_FALLBACKS) {
    const raw = await repo
      .getAccountSetting(accountId, `${SKILL_SETTING_PREFIX}${spec.slug}`)
      .catch(() => null);
    let locked = false;
    let updatedAt: string | null = null;
    let content = `# ${spec.title}`;
    if (raw?.trim()) {
      try {
        const parsed = JSON.parse(raw) as {
          content?: unknown;
          locked?: unknown;
          updatedAt?: unknown;
        };
        if (typeof parsed.content === "string" && parsed.content.trim()) {
          content = parsed.content;
        }
        locked = Boolean(parsed.locked);
        updatedAt = typeof parsed.updatedAt === "string" && parsed.updatedAt ? parsed.updatedAt : null;
      } catch {
        // ignore
      }
    }
    out.push({
      slug: spec.slug,
      title: spec.title,
      subtitle: spec.subtitle,
      content,
      locked,
      updatedAt,
    });
  }
  return out;
}

export interface ExecuteCueSlashCommandOptions {
  parsed: ParsedCueSlashCommand;
  accountId: string;
  repo: Pick<WorkflowRepository, "getAccountSetting" | "setAccountSetting"> &
    Partial<
      Pick<
        WorkflowRepository,
        | "compareAndSetAccountSetting"
        | "listMuseMessages"
        | "getMuseThread"
        | "upsertMuseThread"
        | "compareAndUpsertMuseThread"
        | "listUserMemories"
        | "listConnectedStorages"
        | "listActiveWorkflowRuns"
      >
    >;
  nowIso?: string | undefined;
  storageId?: string | null | undefined;
  modelLabel?: string | undefined;
  channel?: ExternalChannelKind | undefined;
  externalUserId?: string | undefined;
  skills?: readonly CueSkillRecord[] | undefined;
  brainDocs?: readonly CueBrainDocRecord[] | undefined;
  onCancelBackgroundWork?: (() => void | Promise<void>) | undefined;
  forceCompact?: (() => Promise<ForceCompactCueThreadResult>) | undefined;
}

export type ExecuteCueSlashCommandResult =
  | {
      kind: "reply";
      command: Exclude<CueSlashCommandName, "new" | "retry"> | "new" | null;
      text: string;
      rollover?: CueSegmentRolloverResult | undefined;
      compaction?: ForceCompactCueThreadResult | undefined;
    }
  | {
      kind: "new_with_prompt";
      command: "new";
      initialPrompt: string;
      rollover: CueSegmentRolloverResult;
    }
  | {
      kind: "retry";
      command: "retry";
      hasMissingAssistantReply: boolean;
      lastUserMessage: MuseMessageRecord | null;
      lastAssistantMessage: MuseMessageRecord | null;
      text: string;
    };

export async function executeCueSlashCommand(
  options: ExecuteCueSlashCommandOptions,
): Promise<ExecuteCueSlashCommandResult> {
  const { parsed, accountId, repo } = options;
  const nowIso = options.nowIso ?? new Date().toISOString();

  if (parsed.kind === "unknown") {
    return {
      kind: "reply",
      command: null,
      text: formatUnknownCueSlashCommandHint(parsed.rawCommand),
    };
  }

  switch (parsed.command) {
    case "help": {
      return {
        kind: "reply",
        command: "help",
        text: formatCueHelpDigest(),
      };
    }

    case "new": {
      const rollover = await executeCueSegmentRollover({
        repo,
        accountId,
        nowIso,
        channel: options.channel,
        externalUserId: options.externalUserId,
        onCancelBackgroundWork: options.onCancelBackgroundWork,
      });
      if (parsed.args.length > 0) {
        return {
          kind: "new_with_prompt",
          command: "new",
          initialPrompt: parsed.args,
          rollover,
        };
      }
      return {
        kind: "reply",
        command: "new",
        rollover,
        text: "已开启新一段话题。之前的对话记录已无损归档保留（随时可上翻查看，也可让我跨段检索），现在想看点什么？",
      };
    }

    case "compact": {
      let compaction: ForceCompactCueThreadResult;
      if (options.forceCompact) {
        compaction = await options.forceCompact();
      } else {
        compaction = await runMinimalDeterministicForceCompact(repo, accountId, nowIso);
      }
      return {
        kind: "reply",
        command: "compact",
        compaction,
        text: compaction.message,
      };
    }

    case "memory": {
      const memories = repo.listUserMemories ? await repo.listUserMemories(accountId) : [];
      const userDoc =
        options.brainDocs?.find((d) => d.id === "user") ??
        (await readUserBrainDocFallback(repo, accountId));
      return {
        kind: "reply",
        command: "memory",
        text: formatCueMemoriesDigest({
          memories,
          query: parsed.args || undefined,
          userBrainDoc: userDoc,
        }),
      };
    }

    case "skills": {
      const skills = options.skills ?? (await readSkillsFallback(repo, accountId));
      return {
        kind: "reply",
        command: "skills",
        text: formatCueSkillsDigest(skills),
      };
    }

    case "status": {
      const [boundary, thread, storages, activeRuns, memories] = await Promise.all([
        readCueSegmentBoundary(repo, accountId),
        repo.getMuseThread ? repo.getMuseThread(accountId) : Promise.resolve(null),
        repo.listConnectedStorages ? repo.listConnectedStorages(accountId) : Promise.resolve([]),
        repo.listActiveWorkflowRuns
          ? repo.listActiveWorkflowRuns({
              accountId,
              connectedStorageId: options.storageId ?? null,
            })
          : Promise.resolve([]),
        repo.listUserMemories ? repo.listUserMemories(accountId) : Promise.resolve([]),
      ]);

      const { effectiveThreadState } = resolveActiveSegmentThreadState(thread, boundary);
      const activeMessages = await listActiveWindowMuseMessages(repo, accountId, {
        after: boundary ? { createdAt: boundary.createdAt, id: boundary.id } : null,
        maxMessages: 500,
      });

      const drives = storages
        .filter((s) => Boolean(STORAGE_PROVIDER_LABELS[s.provider]))
        .map((s) => ({
          id: s.id,
          label: s.label?.trim() || STORAGE_PROVIDER_LABELS[s.provider] || s.provider,
          status: (s.status === "frozen" ? "frozen" : "active") as "active" | "frozen",
          frozenReason: typeof s.frozenReason === "string" ? s.frozenReason : null,
        }));

      const modelLabel = options.modelLabel || (await resolveFallbackModelLabel(repo, accountId));

      return {
        kind: "reply",
        command: "status",
        text: formatCueStatusDigest({
          modelLabel,
          drives,
          activeQueueCount: activeRuns.length,
          segmentMessageCount: activeMessages.length,
          compactedCount: effectiveThreadState?.compactedCount ?? 0,
          hasRollingSummary: Boolean(effectiveThreadState?.summary?.trim()),
          hasArchivedSegments: Boolean(boundary),
          memoriesCount: memories.length,
        }),
      };
    }

    case "retry": {
      const boundary = await readCueSegmentBoundary(repo, accountId);
      const activeMessages = await listActiveWindowMuseMessages(repo, accountId, {
        after: boundary ? { createdAt: boundary.createdAt, id: boundary.id } : null,
        maxMessages: 40,
      });
      const lastMsg = activeMessages[activeMessages.length - 1] ?? null;
      if (!lastMsg) {
        return {
          kind: "retry",
          command: "retry",
          hasMissingAssistantReply: false,
          lastUserMessage: null,
          lastAssistantMessage: null,
          text: "当前新话题还没有可重试的对话。",
        };
      }
      if (lastMsg.role === "user") {
        return {
          kind: "retry",
          command: "retry",
          hasMissingAssistantReply: true,
          lastUserMessage: lastMsg,
          lastAssistantMessage: null,
          text: "正在重新生成上一轮未完成的回复…",
        };
      }
      const prevUser = [...activeMessages].reverse().find((m) => m.role === "user") ?? null;
      return {
        kind: "retry",
        command: "retry",
        hasMissingAssistantReply: false,
        lastUserMessage: prevUser,
        lastAssistantMessage: lastMsg,
        text: "上一轮对话已正常回复完毕；如需换个思路重聊，可直接发送新消息或用 `/new` 开启新话题。",
      };
    }
  }
}

async function resolveFallbackModelLabel(
  repo: Pick<WorkflowRepository, "getAccountSetting">,
  accountId: string,
): Promise<string> {
  const customModel = await repo.getAccountSetting(accountId, "llm_model_id").catch(() => null);
  if (customModel?.trim()) return customModel.trim();
  return "内置默认模型";
}

async function runMinimalDeterministicForceCompact(
  repo: ExecuteCueSlashCommandOptions["repo"],
  accountId: string,
  nowIso: string,
): Promise<ForceCompactCueThreadResult> {
  if (!repo.listMuseMessages || !repo.getMuseThread || !repo.upsertMuseThread) {
    return {
      compacted: false,
      foldedCount: 0,
      remainingCount: 0,
      thread: null,
      message: "当前新话题消息较少，无需浓缩。",
    };
  }
  const [boundary, existing] = await Promise.all([
    readCueSegmentBoundary(repo, accountId),
    repo.getMuseThread(accountId),
  ]);
  const { effectiveThreadState, effectiveAfter } = resolveActiveSegmentThreadState(existing, boundary);
  const uncompacted = await listActiveWindowMuseMessages(repo, accountId, {
    after: effectiveAfter,
    maxMessages: 400,
  });

  if (uncompacted.length <= DEFAULT_MIN_RECENT_MESSAGES) {
    return {
      compacted: false,
      foldedCount: 0,
      remainingCount: uncompacted.length,
      thread: effectiveThreadState,
      message: "当前新话题消息较少，无需浓缩。",
    };
  }

  let cutIdx = uncompacted.length - DEFAULT_MIN_RECENT_MESSAGES;
  while (cutIdx > 0 && uncompacted[cutIdx]?.role !== "user") {
    cutIdx -= 1;
  }
  if (cutIdx <= 0) {
    return {
      compacted: false,
      foldedCount: 0,
      remainingCount: uncompacted.length,
      thread: effectiveThreadState,
      message: "当前新话题消息较少，无需浓缩。",
    };
  }

  const delta = uncompacted.slice(0, cutIdx);
  const bullets = delta
    .filter((m) => m.role === "user")
    .slice(-6)
    .map((m) => {
      try {
        const parsed = JSON.parse(m.partsJson) as Array<{ type?: string; text?: string }>;
        const txt = Array.isArray(parsed)
          ? parsed
              .filter((p) => p?.type === "text" && typeof p.text === "string")
              .map((p) => p.text!.trim())
              .join(" ")
          : "";
        return txt ? `- 用户：${txt.slice(0, 120)}` : "";
      } catch {
        return "";
      }
    })
    .filter(Boolean);

  const nextSummary = [
    effectiveThreadState?.summary?.trim() ?? "",
    bullets.length > 0 ? ["【早期对话要点】", ...bullets].join("\n") : "",
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 1800);

  const lastFolded = delta[delta.length - 1]!;
  const updated: MuseThreadRecord = {
    accountId,
    summary: nextSummary,
    compactedThroughId: lastFolded.id,
    compactedThroughCreatedAt: lastFolded.createdAt,
    compactedCount: (effectiveThreadState?.compactedCount ?? 0) + delta.length,
    lastPromptTokens: 0,
    updatedAt: nowIso,
  };
  await repo.upsertMuseThread(updated);
  return {
    compacted: true,
    foldedCount: delta.length,
    remainingCount: uncompacted.length - cutIdx,
    thread: updated,
    message: `已将 ${delta.length} 条对话浓缩进摘要（保留最近 ${uncompacted.length - cutIdx} 条消息）。`,
  };
}
