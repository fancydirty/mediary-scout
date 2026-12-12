"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useChat } from "@ai-sdk/react";
import {
  DefaultChatTransport,
  createIdGenerator,
  lastAssistantMessageIsCompleteWithApprovalResponses,
  type UIMessage,
} from "ai";
import { Streamdown } from "streamdown";
import { useStickToBottom } from "use-stick-to-bottom";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Brain,
  Check,
  ChevronDown,
  ChevronUp,
  FileText,
  Film,
  History,
  LayoutGrid,
  Loader2,
  PanelRight,
  Plus,
  RefreshCw,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  X,
  XCircle,
} from "lucide-react";
import type { CueLookupResult } from "@media-track/workflow/sync";
import type { UserMemoryRecord } from "@media-track/workflow";
import type {
  CueAttentionItem,
  CueHistoryActionResponse,
  CueHistoryResponse,
  CueRecapItem,
} from "../../app/api/cue/history/route";
import type { CueBrainDocRecord } from "../../lib/cue/brain-files";
import type {
  AskUserChoiceInput,
  AskUserChoiceOption,
  AskUserChoiceOutput,
} from "../../lib/cue/cue-tools";
import {
  CUE_APPROVAL_TOOL_NAMES,
  type CueApprovalToolName,
  type CueChoiceCardItem,
  type CueChoiceCardPayload,
  type CueCollectionProposalPayload,
  type CueConfirmCardInput,
  type CueUIMessage,
  type CueWorkspaceFileRecord,
} from "../../lib/cue/shared";
import { isDemoModeClient } from "../../lib/demo-mode";
import { CUE_ATTACHMENT_URL_RE } from "../../lib/cue/attachments-shared";
import { mergeCueHistoryMessages } from "../../lib/cue/live-history-merge";
import { CUE_UNVERIFIED_MEDIA, findAdjacentCueToolStepBlock, summarizeCueToolResult } from "../../lib/cue/tool-step-blocks";
import { loadCueHistoryWindow, shouldReplaceCueHistoryWindow, withdrawCueTurn } from "../../lib/cue/withdraw-client";
import {
  compareCueMessageCursors,
  filterCueSlashCommands,
  formatCueHelpDigest,
  formatCueMemoriesDigest,
  formatCueStatusDigest,
  formatUnknownCueSlashCommandHint,
  parseCueSlashCommand,
  type CueSegmentBoundary,
  type CueSegmentMarker,
  type CueSlashCommandName,
  type CueSlashCommandSpec,
} from "../../lib/cue/slash-commands";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { Button } from "../ui/button";
import { useCinemaOverlay } from "../cinema-overlay-context";
import {
  CueApprovalDeck,
  LegacyConfirmationBadge,
  type ApprovalDecisionOverrides,
  type PendingApprovalCardItem,
} from "./cue-approval-deck";
import {
  CueCompanionInspector,
  fetchCueWorkspaceFiles,
  type CompanionInspectorTab,
} from "./cue-companion-inspector";
import {
  CueAttachmentTray,
  extractClipboardImageFiles,
  useCueComposerAttachments,
} from "./cue-composer-attachments";
import { CueMessageAttachments } from "./cue-message-attachments";

const FEED_COLLECTIONS_API = "/api/feed/collections";

const TOOL_LABELS: Record<string, { running: string; done: string }> = {
  queryLibrary: { running: "正在查看你的片库与观看记录…", done: "查看片库与观看记录" },
  searchTmdb: { running: "正在核对全网影视资料…", done: "核对全网影视资料" },
  searchPastConversations: { running: "正在回想更早的对话记录…", done: "检索过往对话记录" },
  webSearchMedia: { running: "正在联网核实片名与线索…", done: "联网核实片名与线索" },
  readWebPage: { running: "正在读取网页正文细节…", done: "读取网页正文细节" },
  inspectDrivesAndQueue: { running: "正在巡检网盘与后台队列…", done: "巡检网盘与后台队列" },
  proposeCollection: { running: "正在为你编排专属片单…", done: "起草专属片单提案" },
  saveUserMemory: { running: "正在记住你的观影偏好…", done: "记住观影偏好" },
  deleteUserMemory: { running: "正在更新你的观影偏好…", done: "更新观影偏好" },
  viewCueFile: { running: "正在查阅记忆档案…", done: "查阅记忆档案" },
  manageCueFile: { running: "正在整理记忆档案…", done: "更新记忆档案" },
  updateCueProfile: { running: "正在更新影伴档案…", done: "更新影伴档案" },
  updateMuseProfile: { running: "正在更新影伴档案…", done: "更新影伴档案" },
  updateAcquisitionPreferences: { running: "正在更新找片选源偏好…", done: "更新找片选源偏好" },
  presentMediaChoices: { running: "正在整理候选片单…", done: "整理候选片单" },
  askUserChoice: { running: "正在准备互动选项…", done: "互动单选" },
  checkEpisodeResources: { running: "正在查片源…", done: "核对片源" },
  acquireMovie: { running: "正在核实这部电影…", done: "处理获取电影" },
  acquireSeries: { running: "正在核实追更信息…", done: "处理全剧追更" },
  replaceSource: { running: "正在核实换源目标…", done: "处理换源请求" },
  fetchSubtitles: { running: "正在准备配字幕确认…", done: "处理字幕导入" },
  mountUploadedSubtitle: { running: "正在准备字幕挂载确认…", done: "处理字幕挂载" },
};

const ONBOARDING_PROMPTS = [
  "花 30 秒聊聊我的观影口味、避雷和字幕习惯",
  "今晚只有两个小时，帮我从片库挑一部高分电影",
  "检查一下我所有网盘和后台队列有没有异常",
  "帮我挑一份「周末陪家人看」的高分轻松片单",
];

const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;

function toShanghaiParts(ms: number) {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hours: shifted.getUTCHours(),
    minutes: shifted.getUTCMinutes(),
    dayStartMs: Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()),
  };
}

function formatCalendarDayLabel(iso: string | undefined, referenceNowMs: number): string {
  if (!iso) return "今天";
  const parsedMs = Date.parse(iso);
  if (!Number.isFinite(parsedMs)) return "今天";
  const msg = toShanghaiParts(parsedMs);
  const ref = toShanghaiParts(referenceNowMs);
  const diffDays = Math.round((ref.dayStartMs - msg.dayStartMs) / 86_400_000);
  const hh = String(msg.hours).padStart(2, "0");
  const mm = String(msg.minutes).padStart(2, "0");
  if (diffDays <= 0) return `今天 ${hh}:${mm}`;
  if (diffDays === 1) {
    const isEvening = msg.hours >= 18 || msg.hours < 5;
    return `${isEvening ? "昨晚" : "昨天"} ${hh}:${mm}`;
  }
  if (msg.year === ref.year) {
    return `${msg.month}月${msg.day}日 ${hh}:${mm}`;
  }
  return `${msg.year}年${msg.month}月${msg.day}日`;
}

function calendarDayBucket(iso?: string): string {
  if (!iso) return "today";
  const parsedMs = Date.parse(iso);
  if (!Number.isFinite(parsedMs)) return "today";
  const msg = toShanghaiParts(parsedMs);
  return `${msg.year}-${msg.month}-${msg.day}`;
}

function formatSegmentRolloverLabel(rolledAtIso: string | undefined, referenceNowMs: number): string {
  if (!rolledAtIso) return "新话题";
  const parsedMs = Date.parse(rolledAtIso);
  if (!Number.isFinite(parsedMs)) return "新话题";
  const msg = toShanghaiParts(parsedMs);
  const ref = toShanghaiParts(referenceNowMs);
  const diffDays = Math.round((ref.dayStartMs - msg.dayStartMs) / 86_400_000);
  const hh = String(msg.hours).padStart(2, "0");
  const mm = String(msg.minutes).padStart(2, "0");
  if (diffDays <= 0) return `新话题 · ${hh}:${mm}`;
  if (diffDays === 1) return `新话题 · 昨天 ${hh}:${mm}`;
  return `新话题 · ${msg.month}月${msg.day}日 ${hh}:${mm}`;
}

interface AttachedMediaContext {
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  year?: number;
}

function readAttachedMediaContext(params: Pick<URLSearchParams, "get">): AttachedMediaContext | null {
  const match = /^(\d+):(movie|tv|anime)$/.exec(params.get("media") ?? "");
  const tmdbId = Number(match?.[1]);
  if (!match || !Number.isSafeInteger(tmdbId) || tmdbId <= 0) return null;
  const mediaType = match[2] as AttachedMediaContext["mediaType"];
  const title = params.get("title")?.trim().slice(0, 160) || `TMDB #${tmdbId}`;
  const yearParam = params.get("year") ?? "";
  return { tmdbId, mediaType, title, ...(/^[1-9]\d{3}$/.test(yearParam) ? { year: Number(yearParam) } : {}) };
}

function canWithdrawCueMessage(message: CueUIMessage, boundary: CueSegmentBoundary | null): boolean {
  if (message.role !== "user" || message.id === boundary?.id) return false;
  const createdAt = message.metadata?.createdAt;
  // Only newly submitted client messages lack a server timestamp.
  return !boundary || !createdAt || compareCueMessageCursors({ createdAt, id: message.id }, boundary) > 0;
}

function localCueUserMessageId(id: string): string | undefined {
  return /^muse_u_[\da-f]{10}_(muse_u_[\w-]{16})$/.exec(id)?.[1];
}

function getWithdrawnMessageText(message: CueUIMessage): string {
  return message.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
    .replace(/^\[上下文关联影片[：:][^\]\r\n]*\][ \t]*(?:\r?\n[ \t]*){1,2}/, "");
}

interface LocalSlashNotice {
  id: string;
  title: string;
  text: string;
}

function summarizeToolResult(name: string, output: unknown): string | null {
  if (!output || typeof output !== "object") return null;
  const out = output as Record<string, unknown>;
  if (name === "readWebPage" && typeof out.content === "string" && out.content.length > 0 &&
      typeof out.title === "string" && out.title.trim()) {
    return `已读取「${out.title.trim().slice(0, 20)}」`;
  }
  return summarizeCueToolResult(name, output);
}

function setIfStructurallyChanged<T>(setter: (next: T | ((previous: T) => T)) => void, next: T): void {
  setter((previous) => (JSON.stringify(previous) === JSON.stringify(next) ? previous : next));
}

const generateClientUserMessageId = createIdGenerator({
  prefix: "muse_u",
  separator: "_",
  size: 16,
});

function formatCueErrorMessage(err: Error): string {
  const raw = (err?.message ?? "").trim();
  if (!raw) return "服务暂时波动，请稍后重试。";
  if (raw.startsWith("{") && raw.endsWith("}")) {
    try {
      const parsed = JSON.parse(raw) as { error?: unknown; message?: unknown };
      if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
      if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
    } catch {
      // fall through
    }
  }
  if (/^<!doctype|<html/i.test(raw) || raw.length > 220) {
    return "与模型服务的连接暂时中断，请点击重试。";
  }
  return raw;
}

export function CueChatClient({
  storageId,
  initialHistory,
  initialNowIso,
  initialInput = "",
}: {
  storageId?: string | undefined;
  initialHistory: CueHistoryResponse;
  initialNowIso?: string | undefined;
  initialInput?: string | undefined;
}) {
  const referenceNowMs = useMemo(() => {
    const parsed = initialNowIso ? Date.parse(initialNowIso) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : Date.now();
  }, [initialNowIso]);
  const searchParams = useSearchParams();
  const { openMediaSheet, refreshActivity, showToast } = useCinemaOverlay();
  const isDemo = initialHistory.isDemo || isDemoModeClient();
  const [attachedMediaContext, setAttachedMediaContext] = useState(() => readAttachedMediaContext(searchParams));
  const [input, setInput] = useState(attachedMediaContext ? "" : initialInput);
  const [recaps, setRecaps] = useState<CueRecapItem[]>(initialHistory.recaps);
  const [memories, setMemories] = useState<UserMemoryRecord[]>(initialHistory.memories);
  const [brainDocs, setBrainDocs] = useState<CueBrainDocRecord[]>(initialHistory.brainDocs ?? []);
  const [workspaceFiles, setWorkspaceFiles] = useState<CueWorkspaceFileRecord[]>(initialHistory.workspaceFiles ?? []);
  const [drives, setDrives] = useState<CueHistoryResponse["drives"]>(initialHistory.drives);
  const [activeQueueCount, setActiveQueueCount] = useState<number>(initialHistory.activeQueueCount);
  const [attentionItems, setAttentionItems] = useState<CueAttentionItem[]>(initialHistory.attentionItems);
  const [undoneMemoryKeys, setUndoneMemoryKeys] = useState<Record<string, boolean>>({});
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<CompanionInspectorTab>("brain");
  const [focusedFilePath, setFocusedFilePath] = useState<string | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [compactedCount, setCompactedCount] = useState(initialHistory.compactedCount);
  const [rollingSummary, setRollingSummary] = useState<string | null>(initialHistory.rollingSummary);
  const [hasMore, setHasMore] = useState(initialHistory.hasMore);
  const [nextBeforeCursor, setNextBeforeCursor] = useState(initialHistory.nextBeforeCursor);
  const [segmentMarkers, setSegmentMarkers] = useState<CueSegmentMarker[]>(
    initialHistory.segmentMarkers ?? [],
  );
  const [hasArchivedSegments, setHasArchivedSegments] = useState<boolean>(
    Boolean(initialHistory.hasArchivedSegments),
  );
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0);
  const [slashDismissedInput, setSlashDismissedInput] = useState<string | null>(null);
  const [slashBusy, setSlashBusy] = useState(false);
  const [localNotices, setLocalNotices] = useState<LocalSlashNotice[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [unseenCount, setUnseenCount] = useState(0);

  const [segmentBoundary, setSegmentBoundary] = useState(initialHistory.segmentBoundary ?? null);
  const lastSegmentBoundaryIdRef = useRef<string | null>(initialHistory.segmentBoundary?.id ?? null);
  const threadEpochRef = useRef(initialHistory.threadEpoch);
  const historyReloadRequiredRef = useRef(false);
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  const withdrawInFlightRef = useRef(false);
  const withdrawStoppedStreamRef = useRef(false);
  const historyRevisionRef = useRef(0);
  const workspaceRevisionRef = useRef(0);
  const topicChangeInFlightRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const composerAttachments = useCueComposerAttachments({
    isDemo,
    onToast: showToast,
  });
  const readyAttachmentCount = useMemo(
    () => composerAttachments.items.filter((it) => it.status === "ready").length,
    [composerAttachments.items],
  );
  const seenAssistantIdsRef = useRef<Set<string>>(
    new Set(initialHistory.messages.filter((m) => m.role === "assistant").map((m) => m.id)),
  );
  const pendingApprovalOverridesRef = useRef<Map<string, ApprovalDecisionOverrides>>(new Map());
  const pendingClientToolOutputIdsRef = useRef<Set<string>>(new Set());
  const storageIdRef = useRef<string | undefined>(storageId);
  storageIdRef.current = storageId;
  const isDemoRef = useRef<boolean>(isDemo);
  isDemoRef.current = isDemo;
  const compactionRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusRef = useRef<"submitted" | "streaming" | "ready" | "error">("ready");
  const setMessagesRef = useRef<((updater: (previous: CueUIMessage[]) => CueUIMessage[]) => void) | null>(null);
  const historyPollInFlightRef = useRef(false);

  // Open desktop Inspector automatically on wide screens (`>= 1240px`) unless user previously collapsed it
  useEffect(() => {
    try {
      const saved =
        window.localStorage.getItem("m2_cue_inspector_open") ??
        window.localStorage.getItem("m2_muse_inspector_open");
      if (saved === "1" && window.innerWidth >= 1024) {
        setInspectorOpen(true);
      } else if (saved === null && window.innerWidth >= 1240) {
        setInspectorOpen(true);
      }
    } catch {
      // ignore
    }
    const panelParam = searchParams.get("panel");
    if (panelParam === "brain" || panelParam === "activity" || panelParam === "attention") {
      setInspectorTab(panelParam);
      setInspectorOpen(true);
      const url = new URL(window.location.href);
      url.searchParams.delete("panel");
      window.history.replaceState(window.history.state, "", url);
    }
  }, [searchParams]);

  const setInspectorVisible = useCallback((next: boolean) => {
    setInspectorOpen(next);
    try {
      if (window.innerWidth >= 1024) {
        window.localStorage.setItem("m2_cue_inspector_open", next ? "1" : "0");
      }
    } catch {
      // ignore
    }
  }, []);

  const openInspectorTo = useCallback(
    (tab: CompanionInspectorTab) => {
      setInspectorTab(tab);
      setInspectorVisible(true);
    },
    [setInspectorVisible],
  );

  const openWorkspaceFile = useCallback((path?: string) => {
    openInspectorTo("brain");
    setFocusedFilePath(path ?? null);
  }, [openInspectorTo]);
  const handleFocusedFilePath = useCallback(() => setFocusedFilePath(null), []);
  const updateWorkspaceFiles = useCallback((files: CueWorkspaceFileRecord[]) => {
    // Bump only workspace revision so in-flight pagination (`loadOlderMessages`) stays intact,
    // while stale background history polls skip overwriting newer workspace tokens.
    workspaceRevisionRef.current += 1;
    setIfStructurallyChanged(setWorkspaceFiles, files);
  }, []);

  useEffect(() => {
    return () => {
      if (compactionRefreshTimerRef.current) {
        clearTimeout(compactionRefreshTimerRef.current);
      }
    };
  }, []);

  const { scrollRef, contentRef, isAtBottom, scrollToBottom } = useStickToBottom({
    resize: "instant",
    initial: "instant",
  });

  // Auto-resize single-row composer textarea smoothly up to 168px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(168, Math.max(34, el.scrollHeight))}px`;
  }, [input]);

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: "/api/cue/chat",
        prepareSendMessagesRequest: ({ messages: outgoing, trigger, body }) => {
          const currentStorageId = storageIdRef.current;
          const base = currentStorageId ? { storageId: currentStorageId } : {};
          const media = body?.mediaContext ? { mediaContext: body.mediaContext } : {};
          if (isDemoRef.current) {
            return { body: { ...base, ...media, messages: outgoing } };
          }
          if (trigger === "regenerate-message") {
            const lastAssistant = [...outgoing].reverse().find((m) => m.role === "assistant");
            return {
              body: {
                ...base,
                mode: "regenerate",
                ...(lastAssistant?.id ? { messageId: lastAssistant.id } : {}),
              },
            };
          }
          const last = outgoing[outgoing.length - 1];
          if (last?.role === "assistant") {
            const approvals: Array<{
              id: string;
              approved: boolean;
              reason?: string;
              overrides?: ApprovalDecisionOverrides;
            }> = [];
            const toolOutputs: Array<{
              toolCallId: string;
              toolName: "askUserChoice";
              output: AskUserChoiceOutput;
            }> = [];
            for (const part of last.parts) {
              const p = part as {
                type?: string;
                toolCallId?: string;
                toolName?: string;
                state?: string;
                output?: AskUserChoiceOutput;
                approval?: { id?: string; approved?: boolean; reason?: string };
              };
              const name = p.toolName ?? (typeof p.type === "string" ? p.type.replace(/^tool-/, "") : "");
              if (
                typeof p.type === "string" &&
                p.type.startsWith("tool-") &&
                p.state === "approval-responded" &&
                p.approval?.id &&
                typeof p.approval.approved === "boolean"
              ) {
                const overrides = pendingApprovalOverridesRef.current.get(p.approval.id);
                approvals.push({
                  id: p.approval.id,
                  approved: p.approval.approved,
                  ...(p.approval.reason ? { reason: p.approval.reason } : {}),
                  ...(overrides ? { overrides } : {}),
                });
              } else if (
                name === "askUserChoice" &&
                p.state === "output-available" &&
                typeof p.toolCallId === "string" &&
                pendingClientToolOutputIdsRef.current.has(p.toolCallId) &&
                p.output &&
                typeof p.output === "object"
              ) {
                toolOutputs.push({
                  toolCallId: p.toolCallId,
                  toolName: "askUserChoice",
                  output: p.output,
                });
              }
            }
            if (approvals.length > 0 || toolOutputs.length > 0) {
              return {
                body: {
                  ...base,
                  mode: approvals.length > 0 ? "approval" : "tool_output",
                  messageId: last.id,
                  ...(approvals.length > 0 ? { approvals } : {}),
                  ...(toolOutputs.length > 0 ? { toolOutputs } : {}),
                },
              };
            }
          }
          if (last?.role === "user") {
            return {
              body: {
                ...base,
                ...media,
                mode: "message",
                message: last,
              },
            };
          }
          return { body: { ...base, messages: outgoing } };
        },
      }),
    [],
  );

  const replaceThreadWindow = useCallback((data: CueHistoryResponse) => {
    historyRevisionRef.current += 1;
    historyReloadRequiredRef.current = false;
    lastSegmentBoundaryIdRef.current = data.segmentBoundary?.id ?? null;
    if (data.threadEpoch !== undefined) threadEpochRef.current = data.threadEpoch;
    setSegmentBoundary(data.segmentBoundary ?? null);
    setLocalNotices([]);
    setHasArchivedSegments(Boolean(data.hasArchivedSegments));
    setHasMore(Boolean(data.hasMore));
    setNextBeforeCursor(data.nextBeforeCursor ?? null);
    if (Array.isArray(data.segmentMarkers)) setSegmentMarkers(data.segmentMarkers);
    if (Array.isArray(data.workspaceFiles)) setIfStructurallyChanged(setWorkspaceFiles, data.workspaceFiles);
    setCompactedCount(data.compactedCount);
    setRollingSummary(data.rollingSummary);
    seenAssistantIdsRef.current = new Set(data.messages.filter((msg) => msg.role === "assistant").map((msg) => msg.id));
    setUnseenCount(0);
    setMessagesRef.current?.(() => data.messages);
  }, []);

  const refreshThreadSnapshotSilently = useCallback(() => {
    if (
      isDemoRef.current ||
      document.visibilityState !== "visible" ||
      statusRef.current !== "ready" ||
      historyPollInFlightRef.current ||
      withdrawInFlightRef.current ||
      topicChangeInFlightRef.current
    ) return;
    const revision = historyRevisionRef.current;
    const wsRevision = workspaceRevisionRef.current;
    historyPollInFlightRef.current = true;
    void loadCueHistoryWindow(storageIdRef.current)
      .then((data) => {
        if (!data || statusRef.current !== "ready" || revision !== historyRevisionRef.current) return;
        if (historyReloadRequiredRef.current || shouldReplaceCueHistoryWindow({
          boundaryId: lastSegmentBoundaryIdRef.current, threadEpoch: threadEpochRef.current,
        }, data)) {
          replaceThreadWindow(data);
        } else {
          const canonicalUserAliases = new Set(data.messages.flatMap((message) => {
            const rawId = message.role === "user" ? localCueUserMessageId(message.id) : undefined;
            return rawId ? [rawId] : [];
          }));
          setMessagesRef.current?.((previous) => {
            if (statusRef.current !== "ready") return previous;
            // A persisted turn replaces its temporary useChat ID; otherwise a
            // single turn could appear twice and the duplicate could survive a withdraw.
            const merged = mergeCueHistoryMessages(previous, data.messages);
            return merged.some((msg) => canonicalUserAliases.has(msg.id))
              ? merged.filter((msg) => !canonicalUserAliases.has(msg.id))
              : merged;
          });
        }
        if (Array.isArray(data.segmentMarkers)) {
          setIfStructurallyChanged(setSegmentMarkers, data.segmentMarkers);
        }
        if (Array.isArray(data.workspaceFiles) && wsRevision === workspaceRevisionRef.current) {
          setIfStructurallyChanged(setWorkspaceFiles, data.workspaceFiles);
        }
        if (Array.isArray(data.memories)) setIfStructurallyChanged(setMemories, data.memories);
        if (Array.isArray(data.brainDocs)) setIfStructurallyChanged(setBrainDocs, data.brainDocs);
        if (Array.isArray(data.recaps)) setIfStructurallyChanged(setRecaps, data.recaps);
        if (Array.isArray(data.attentionItems)) setIfStructurallyChanged(setAttentionItems, data.attentionItems);
        if (Array.isArray(data.drives)) setIfStructurallyChanged(setDrives, data.drives);
        if (typeof data.activeQueueCount === "number") setActiveQueueCount((prev) => prev === data.activeQueueCount ? prev : data.activeQueueCount!);
        if (typeof data.compactedCount === "number") setCompactedCount((prev) => prev === data.compactedCount ? prev : data.compactedCount!);
        if (data.rollingSummary !== undefined) setRollingSummary((prev) => prev === data.rollingSummary ? prev : data.rollingSummary);
      })
      .catch(() => undefined)
      .finally(() => {
        historyPollInFlightRef.current = false;
      });
  }, [replaceThreadWindow]);

  const {
    messages,
    setMessages,
    sendMessage,
    addToolApprovalResponse,
    addToolOutput,
    stop,
    regenerate,
    clearError,
    status,
    error,
  } = useChat<CueUIMessage>({
    id: `cue:${initialHistory.accountId}:${storageId ?? "default"}`,
    generateId: generateClientUserMessageId,
    messages: initialHistory.messages,
    transport,
    experimental_throttle: 48,
    sendAutomaticallyWhen: ({ messages: currentMessages }) => {
      if (withdrawInFlightRef.current) return false;
      const last = currentMessages[currentMessages.length - 1];
      if (!last || last.role !== "assistant") return false;
      const lastStepStartIndex = last.parts.reduce(
        (lastIdx, part, idx) => (part.type === "step-start" ? idx : lastIdx),
        -1,
      );
      const stepParts = last.parts.slice(lastStepStartIndex + 1);
      const askParts = stepParts.filter((part) => {
        const p = part as { type?: string; toolName?: string };
        return p.type === "tool-askUserChoice" || (p.type === "dynamic-tool" && p.toolName === "askUserChoice");
      });
      const hasPendingAsk = askParts.some((part) => {
        const p = part as { state?: string };
        return p.state !== "output-available" && p.state !== "output-error";
      });
      const hasPendingApproval = stepParts.some((part) => {
        const p = part as { type?: string; state?: string };
        return (
          typeof p.type === "string" &&
          (p.type.startsWith("tool-") || p.type === "dynamic-tool") &&
          p.state === "approval-requested"
        );
      });
      if (hasPendingAsk || hasPendingApproval) return false;

      if (lastAssistantMessageIsCompleteWithApprovalResponses({ messages: currentMessages })) {
        return true;
      }
      if (pendingClientToolOutputIdsRef.current.size === 0 || askParts.length === 0) return false;
      return askParts.some((part) => {
        const p = part as { toolCallId?: string; state?: string };
        return (
          p.state === "output-available" &&
          typeof p.toolCallId === "string" &&
          pendingClientToolOutputIdsRef.current.has(p.toolCallId)
        );
      });
    },
    onFinish: ({ message }) => {
      pendingApprovalOverridesRef.current.clear();
      pendingClientToolOutputIdsRef.current.clear();
      if (withdrawStoppedStreamRef.current) {
        withdrawStoppedStreamRef.current = false;
        setMessagesRef.current?.((previous) => previous.filter((m) => m.id !== message.id));
        return;
      }
      statusRef.current = "ready";
      if (
        !isDemoRef.current &&
        message.parts.some(
          (p) =>
            p.type === "tool-manageCueFile" ||
            (p as { toolName?: string }).toolName === "manageCueFile",
        )
      ) {
        void fetchCueWorkspaceFiles().then(updateWorkspaceFiles).catch(() => undefined);
      }
      refreshActivity();
      refreshThreadSnapshotSilently();
      if (compactionRefreshTimerRef.current) {
        clearTimeout(compactionRefreshTimerRef.current);
      }
      compactionRefreshTimerRef.current = setTimeout(() => {
        compactionRefreshTimerRef.current = null;
        refreshThreadSnapshotSilently();
      }, 4000);
    },
  });

  statusRef.current = status;
  setMessagesRef.current = setMessages;
  const isBusy = status === "submitted" || status === "streaming";

  useEffect(() => {
    if (isDemo) return;
    const pollIfReady = () => {
      if (document.visibilityState === "visible" && statusRef.current === "ready") {
        refreshThreadSnapshotSilently();
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") pollIfReady();
    };
    window.addEventListener("focus", pollIfReady);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const timer = window.setInterval(pollIfReady, 3500);
    pollIfReady();
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", pollIfReady);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [isDemo, refreshThreadSnapshotSilently]);

  // Track off-screen incoming assistant messages for the accent scroll-to-bottom pill
  useEffect(() => {
    let newlyArrived = 0;
    for (const msg of messages) {
      if (msg.role === "assistant" && !seenAssistantIdsRef.current.has(msg.id)) {
        seenAssistantIdsRef.current.add(msg.id);
        newlyArrived += 1;
      }
    }
    if (isAtBottom) {
      setUnseenCount(0);
    } else if (newlyArrived > 0) {
      setUnseenCount((c) => c + newlyArrived);
    }
  }, [isAtBottom, messages]);

  useEffect(function consumeCueComposerLink() {
    const url = new URL(window.location.href);
    const hasMedia = url.searchParams.has("media");
    const ask = url.searchParams.get("ask");
    if (!hasMedia && ask === null) return;
    if (hasMedia) {
      const media = readAttachedMediaContext(url.searchParams);
      if (media) {
        setAttachedMediaContext(media);
        setInput("");
        textareaRef.current?.focus();
      }
      for (const key of ["media", "title", "year"]) url.searchParams.delete(key);
    } else if (ask?.trim()) {
      // A legacy link may suggest a draft, never send it without the user.
      setInput((previous) => previous || ask.trim());
    }
    url.searchParams.delete("ask");
    window.history.replaceState(window.history.state, "", url);
  }, [searchParams]);

  const appendLocalNotice = useCallback(
    (title: string, text: string) => {
      const id = `slash_notice_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      setLocalNotices((prev) => [...prev.slice(-5), { id, title, text }]);
      void scrollToBottom();
    },
    [scrollToBottom],
  );

  const dismissLocalNotice = useCallback((id: string) => {
    setLocalNotices((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const hasUnfinishedApprovalOnLastAssistant = useMemo(() => {
    const last = messages[messages.length - 1];
    if (last?.role !== "assistant") return false;
    return last.parts.some((part) => {
      const p = part as { type?: string; toolName?: string; toolCallId?: string; state?: string };
      if (typeof p.type === "string" && p.type.startsWith("tool-") && p.state === "approval-responded") {
        return true;
      }
      if (
        (p.type === "tool-askUserChoice" || (p.type === "dynamic-tool" && p.toolName === "askUserChoice")) &&
        p.state === "output-available" &&
        typeof p.toolCallId === "string" &&
        pendingClientToolOutputIdsRef.current.has(p.toolCallId)
      ) {
        return true;
      }
      return false;
    });
  }, [messages]);

  const executeSlashFromClient = useCallback(
    async (command: CueSlashCommandName, rawArgs = "", options?: { preserveComposer?: boolean }) => {
      if (withdrawInFlightRef.current || topicChangeInFlightRef.current || slashBusy) return;
      const args = rawArgs.trim();
      if (!options?.preserveComposer) {
        setInput("");
        setSlashDismissedInput(null);
        setSlashSelectedIndex(0);
      }
      clearError();

      if (command === "help") {
        appendLocalNotice("/help · 快捷指令说明", formatCueHelpDigest());
        return;
      }

      if (command === "retry") {
        if (isBusy) return;
        if (messages.length === 0) {
          appendLocalNotice("/retry", "当前新话题还没有可重试的回复。");
          return;
        }
        statusRef.current = "submitted";
        if (hasUnfinishedApprovalOnLastAssistant) {
          void sendMessage();
        } else {
          void regenerate();
        }
        return;
      }

      if (command === "memory") {
        if (!args) {
          openWorkspaceFile("MEMORY.md");
          return;
        }
        if (isDemo) {
          const digest = formatCueMemoriesDigest({
            memories,
            query: args,
            userBrainDoc: brainDocs.find((d) => d.id === "user") ?? null,
          });
          appendLocalNotice(`/memory ${args}`, digest);
          return;
        }
        setSlashBusy(true);
        try {
          const res = await fetch("/api/cue/history", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              action: "memory",
              arg: args,
              ...(storageId ? { storageId } : {}),
            }),
          });
          if (!res.ok) throw new Error("memory lookup failed");
          const data = (await res.json()) as CueHistoryActionResponse;
          appendLocalNotice(`/memory ${args}`, data.text);
        } catch {
          showToast("查询记忆失败，请稍后重试");
        } finally {
          setSlashBusy(false);
        }
        return;
      }

      if (command === "status") {
        if (isDemo) {
          appendLocalNotice(
            "/status · 系统快照",
            formatCueStatusDigest({
              modelLabel: initialHistory.modelLabel || "演示模式",
              drives,
              activeQueueCount,
              segmentMessageCount: messages.length,
              compactedCount,
              hasRollingSummary: Boolean(rollingSummary),
              hasArchivedSegments,
              memoriesCount: memories.length,
            }),
          );
          return;
        }
        setSlashBusy(true);
        try {
          const res = await fetch("/api/cue/history", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              action: "status",
              ...(storageId ? { storageId } : {}),
            }),
          });
          if (!res.ok) {
            showToast("获取系统状态失败，请稍后重试");
            return;
          }
          const data = (await res.json()) as CueHistoryActionResponse;
          appendLocalNotice("/status · 系统与网盘状态快照", data.text);
        } catch {
          showToast("获取系统状态失败，请检查网络连接");
        } finally {
          setSlashBusy(false);
        }
        return;
      }

      if (command === "compact") {
        if (isDemo) {
          appendLocalNotice(
            "/compact · 上下文浓缩",
            "演示模式暂不执行真实上下文浓缩；自部署后可随时用 `/compact` 将较早对话提炼进长期摘要。",
          );
          return;
        }
        if (isBusy || slashBusy) return;
        setSlashBusy(true);
        try {
          const res = await fetch("/api/cue/history", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              action: "compact",
              ...(storageId ? { storageId } : {}),
            }),
          });
          if (!res.ok) {
            showToast("浓缩上下文失败，请稍后重试");
            return;
          }
          const data = (await res.json()) as CueHistoryActionResponse;
          if (typeof data.compactedCount === "number") {
            setCompactedCount(data.compactedCount);
          }
          if (data.rollingSummary !== undefined) {
            setRollingSummary(data.rollingSummary ?? null);
          }
          appendLocalNotice("/compact · 上下文浓缩", data.text);
        } catch {
          showToast("浓缩上下文失败，请检查网络连接");
        } finally {
          setSlashBusy(false);
        }
        return;
      }

      if (command === "new") {
        if (isDemo) {
          if (isBusy) await stop();
          setLocalNotices([]);
          setSummaryOpen(false);
          setMessages([]);
          setCompactedCount(0);
          setRollingSummary(null);
          if (args) {
            statusRef.current = "submitted";
            void sendMessage({ text: args });
            void scrollToBottom();
          } else {
            showToast("演示模式下已开启新话题");
          }
          return;
        }

        topicChangeInFlightRef.current = true;
        historyRevisionRef.current += 1;
        setSlashBusy(true);
        try {
          if (isBusy) await stop();
          const res = await fetch("/api/cue/history", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              action: "new_segment",
              ...(storageId ? { storageId } : {}),
            }),
          });
          if (!res.ok) {
            showToast("开启新话题失败，请稍后重试");
            return;
          }
          const data = (await res.json()) as CueHistoryActionResponse;
          lastSegmentBoundaryIdRef.current = data.segmentBoundary?.id ?? null;
          setLocalNotices([]);
          setSummaryOpen(false);
          setSegmentBoundary(data.segmentBoundary ?? null);
          setMessages([]);
          setCompactedCount(0);
          setRollingSummary(null);
          if (Array.isArray(data.segmentMarkers)) {
            setSegmentMarkers(data.segmentMarkers);
          }
          const hasArch = Boolean(data.hasArchivedSegments);
          setHasArchivedSegments(hasArch);
          setHasMore(hasArch);
          setNextBeforeCursor(data.nextBeforeCursor ?? null);

          if (args) {
            statusRef.current = "submitted";
            void sendMessage({ text: args });
            void scrollToBottom();
          } else {
            showToast("已开启新话题，旧对话已无损归档保留");
          }
        } catch {
          showToast("开启新话题失败，请检查网络连接");
        } finally {
          topicChangeInFlightRef.current = false;
          setSlashBusy(false);
        }
      }
    },
    [
      activeQueueCount,
      appendLocalNotice,
      brainDocs,
      clearError,
      compactedCount,
      drives,
      hasArchivedSegments,
      hasUnfinishedApprovalOnLastAssistant,
      initialHistory.modelLabel,
      isBusy,
      isDemo,
      memories,
      messages.length,
      openWorkspaceFile,
      regenerate,
      rollingSummary,
      scrollToBottom,
      sendMessage,
      setMessages,
      showToast,
      slashBusy,
      stop,
      storageId,
      updateWorkspaceFiles,
      workspaceFiles,
    ],
  );

  const submitText = useCallback(
    (text: string) => {
      if (isBusy || slashBusy || withdrawInFlightRef.current) return;
      if (composerAttachments.hasUploading) {
        showToast("附件上传中…");
        return;
      }
      const clean = text.trim();
      const files = composerAttachments.takeReadyParts();
      if (!clean && files.length === 0) return;

      if (files.length === 0 && clean) {
        const parsedSlash = parseCueSlashCommand(clean);
        if (parsedSlash) {
          setInput("");
          setSlashDismissedInput(null);
          setSlashSelectedIndex(0);
          if (parsedSlash.kind === "unknown") {
            appendLocalNotice(
              `/${parsedSlash.rawCommand}`,
              formatUnknownCueSlashCommandHint(parsedSlash.rawCommand),
            );
            return;
          }
          void executeSlashFromClient(parsedSlash.command, parsedSlash.args);
          return;
        }
      }

      clearError();
      setInput("");
      setSlashDismissedInput(null);
      statusRef.current = "submitted";
      const options = attachedMediaContext ? { body: { mediaContext: attachedMediaContext } } : undefined;
      void sendMessage(clean ? { text: clean, files } : { files }, options);
      setAttachedMediaContext(null);
      void scrollToBottom();
    },
    [
      appendLocalNotice,
      attachedMediaContext,
      clearError,
      composerAttachments,
      executeSlashFromClient,
      isBusy,
      scrollToBottom,
      sendMessage,
      showToast,
      slashBusy,
    ],
  );

  const submitDirectPrompt = useCallback(
    (prompt: string) => {
      const clean = prompt.trim();
      if (!clean || isBusy || withdrawInFlightRef.current) return;
      clearError();
      statusRef.current = "submitted";
      void sendMessage({ text: clean });
      void scrollToBottom();
    },
    [clearError, isBusy, scrollToBottom, sendMessage],
  );

  const loadOlderMessages = useCallback(async () => {
    if (!hasMore || !nextBeforeCursor || loadingOlder || withdrawInFlightRef.current) return;
    const revision = historyRevisionRef.current;
    setLoadingOlder(true);
    try {
      const qs = new URLSearchParams({
        beforeCreatedAt: nextBeforeCursor.createdAt,
        beforeId: nextBeforeCursor.id,
        limit: "40",
      });
      if (storageId) qs.set("w", storageId);
      const res = await fetch(`/api/cue/history?${qs.toString()}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as CueHistoryResponse;
      if (revision !== historyRevisionRef.current) return;
      if (data.messages.length > 0) {
        for (const older of data.messages) {
          if (older.role === "assistant") {
            seenAssistantIdsRef.current.add(older.id);
          }
        }
        setMessages((prev) => {
          const existingIds = new Set(prev.map((m) => m.id));
          const olderUnique = data.messages.filter((m) => !existingIds.has(m.id));
          return olderUnique.length > 0 ? [...olderUnique, ...prev] : prev;
        });
      }
      if (Array.isArray(data.segmentMarkers)) {
        setSegmentMarkers(data.segmentMarkers);
      }
      setHasMore(data.hasMore);
      setNextBeforeCursor(data.nextBeforeCursor);
    } catch {
      showToast("加载更早对话失败，请稍后重试");
    } finally {
      setLoadingOlder(false);
    }
  }, [hasMore, loadingOlder, nextBeforeCursor, setMessages, showToast, storageId]);

  const handleClearHistory = useCallback(async (keepMemories: boolean) => {
    if (withdrawInFlightRef.current || topicChangeInFlightRef.current || slashBusy) {
      throw new Error("请等待当前对话操作结束后再清空记录。");
    }
    topicChangeInFlightRef.current = true;
    historyRevisionRef.current += 1;
    setSlashBusy(true);
    try {
      if (isBusy) await stop();
      const qs = new URLSearchParams({ keepMemories: String(keepMemories) });
      if (storageId) qs.set("w", storageId);
      const res = await fetch(`/api/cue/history?${qs}`, { method: "DELETE" });
      if (!res.ok) throw new Error("清空聊天记录失败，请稍后重试。");

      lastSegmentBoundaryIdRef.current = null;
      setSegmentBoundary(null);
      setMessages([]);
      setLocalNotices([]);
      setSummaryOpen(false);
      setCompactedCount(0);
      setRollingSummary(null);
      setSegmentMarkers([]);
      setHasArchivedSegments(false);
      setHasMore(false);
      setNextBeforeCursor(null);
      setUnseenCount(0);
      seenAssistantIdsRef.current.clear();
      setUndoneMemoryKeys({});
      if (!keepMemories) {
        setMemories([]);
        try {
          updateWorkspaceFiles(await fetchCueWorkspaceFiles());
        } catch {
          updateWorkspaceFiles(workspaceFiles.filter((f) => f.kind !== "memory" && f.path !== "MEMORY.md"));
          showToast("聊天已清空，未能刷新记忆档案。");
          return;
        }
      }
      showToast(keepMemories ? "已清空聊天记录，档案已保留" : "已清空聊天记录与观影记忆");
    } finally {
      topicChangeInFlightRef.current = false;
      setSlashBusy(false);
    }
  }, [isBusy, setMessages, showToast, slashBusy, stop, storageId, updateWorkspaceFiles]);

  const handleWithdrawMessage = useCallback(async (messageId: string) => {
    if (withdrawInFlightRef.current || slashBusy) return;
    const target = messages.find((msg) => msg.id === messageId);
    if (!target || !canWithdrawCueMessage(target, segmentBoundary)) return;
    withdrawInFlightRef.current = true;
    historyRevisionRef.current += 1;
    setWithdrawBusy(true);
    if (isBusy) {
      withdrawStoppedStreamRef.current = true;
      void stop();
    }

    const restoredText = getWithdrawnMessageText(target);
    clearError();
    setInput(restoredText);
    setSlashDismissedInput(null);
    setSlashSelectedIndex(0);
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      textarea?.focus();
      textarea?.setSelectionRange(restoredText.length, restoredText.length);
    });
    const truncateLocalTail = () => setMessages((previous) => {
      const idx = previous.findIndex((msg) => msg.id === messageId);
      return idx >= 0 ? previous.slice(0, idx) : previous;
    });

    try {
      const result = isDemo ? { withdrawn: true, history: null } : await withdrawCueTurn(messageId, storageId);
      if (result.history) {
        withdrawStoppedStreamRef.current = false;
        replaceThreadWindow(result.history);
      } else if (!isDemo) {
        // Never restore a captured array: a failed request may already have deleted rows.
        historyReloadRequiredRef.current = true;
      }
      if (!result.withdrawn) {
        showToast("未确认撤回，编辑内容已保留，请查看最新对话");
        return;
      }
      if (!result.history) truncateLocalTail();
      showToast(target.parts.some((part) => part.type === "file")
        ? "已撤回至输入框，重发前请重新添加附件"
        : "已撤回至输入框，可直接修改重发");
    } finally {
      withdrawInFlightRef.current = false;
      setWithdrawBusy(false);
    }
  }, [clearError, isBusy, isDemo, messages, replaceThreadWindow, segmentBoundary, setMessages, showToast, slashBusy, stop, storageId]);

  const handleDeleteMessage = useCallback(
    async (messageId: string) => {
      if (withdrawInFlightRef.current) return;
      if (isDemo) {
        setMessages((prev) => prev.filter((m) => m.id !== messageId));
        return;
      }
      try {
        const res = await fetch(`/api/cue/history?messageId=${encodeURIComponent(messageId)}`, {
          method: "DELETE",
        });
        if (!res.ok) {
          showToast("删除消息失败");
          return;
        }
        setMessages((prev) => prev.filter((m) => m.id !== messageId));
      } catch {
        showToast("删除消息失败，请检查网络连接");
      }
    },
    [isDemo, setMessages, showToast],
  );

  const handleUndoMemory = useCallback(
    async (key: string) => {
      if (isDemo) {
        setMemories((prev) => prev.filter((m) => m.key !== key));
        setUndoneMemoryKeys((prev) => ({ ...prev, [key]: true }));
        showToast("演示模式已撤销该条记忆");
        return;
      }
      try {
        const res = await fetch(`/api/cue/memories?key=${encodeURIComponent(key)}`, { method: "DELETE" });
        if (res.ok) {
          setMemories((prev) => prev.filter((m) => m.key !== key));
          setUndoneMemoryKeys((prev) => ({ ...prev, [key]: true }));
          showToast("已撤销该条记忆");
        }
      } catch {
        showToast("撤销失败");
      }
    },
    [isDemo, showToast],
  );

  const livePresence = useMemo(() => {
    const lastMsg = messages[messages.length - 1];
    if (isBusy && lastMsg?.role === "assistant") {
      for (let i = lastMsg.parts.length - 1; i >= 0; i -= 1) {
        const p = lastMsg.parts[i] as { type?: string; toolName?: string; state?: string };
        if (p.type?.startsWith("tool-") && (p.state === "input-streaming" || p.state === "input-available")) {
          const name = p.toolName ?? p.type.replace(/^tool-/, "");
          if (name === "proposeCollection") {
            return { tone: "accent" as const, label: "正在编排专属片单…" };
          }
          return { tone: "accent" as const, label: TOOL_LABELS[name]?.running ?? "正在核对片库…" };
        }
      }
      return { tone: "accent" as const, label: "正在组织回复…" };
    }
    if (isBusy) {
      if (status === "submitted") {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const hasImageInLastUser = Boolean(
          lastUser?.parts.some((p) => {
            const rec = p as { type?: unknown; mediaType?: unknown; url?: unknown };
            return (
              rec.type === "file" &&
              typeof rec.url === "string" &&
              CUE_ATTACHMENT_URL_RE.test(rec.url) &&
              typeof rec.mediaType === "string" &&
              rec.mediaType.toLowerCase().startsWith("image/")
            );
          }),
        );
        if (hasImageInLastUser) {
          return { tone: "accent" as const, label: "正在识别图片…" };
        }
      }
      return { tone: "accent" as const, label: "正在思考…" };
    }
    if (lastMsg?.role === "assistant") {
      const pendingCount = lastMsg.parts.filter((part) => {
        const p = part as { type?: string; state?: string };
        return p.type?.startsWith("tool-") && p.state === "approval-requested";
      }).length;
      if (pendingCount > 0) {
        return { tone: "warn" as const, label: `待你确认 ${pendingCount} 项` };
      }
      const waitingChoice = lastMsg.parts.some((part) => {
        const p = part as { type?: string; toolName?: string; state?: string };
        return (
          (p.type === "tool-askUserChoice" || (p.type === "dynamic-tool" && p.toolName === "askUserChoice")) &&
          p.state === "input-available"
        );
      });
      if (waitingChoice) {
        return { tone: "accent" as const, label: "等你挑一个选项" };
      }
    }
    if (activeQueueCount > 0) {
      return {
        tone: "ok" as const,
        label: `后台寻找 ${activeQueueCount} 部影片`,
      };
    }
    return {
      tone: "ok" as const,
      label: compactedCount > 0 ? `已整理 ${compactedCount} 条更早对话` : "",
    };
  }, [activeQueueCount, compactedCount, isBusy, messages, status]);

  const filteredSlashCommands = useMemo(() => {
    if (composerAttachments.items.length > 0) return [];
    return filterCueSlashCommands(input);
  }, [composerAttachments.items.length, input]);

  const isSlashPaletteOpen =
    composerAttachments.items.length === 0 &&
    input.startsWith("/") &&
    !input.includes("\n") &&
    input !== slashDismissedInput &&
    filteredSlashCommands.length > 0;

  const activeSlashIndex =
    filteredSlashCommands.length > 0
      ? Math.min(slashSelectedIndex, filteredSlashCommands.length - 1)
      : 0;

  const hasExpandedArchivedMessages = useMemo(() => {
    const latestMarker = segmentMarkers[segmentMarkers.length - 1];
    if (!latestMarker || messages.length === 0) return false;
    return messages.some((m) => {
      if (m.id === latestMarker.afterMessageId) return true;
      const createdAt = m.metadata?.createdAt;
      if (!createdAt) return false;
      return (
        compareCueMessageCursors(
          { createdAt, id: m.id },
          { createdAt: latestMarker.createdAt, id: latestMarker.afterMessageId },
        ) <= 0
      );
    });
  }, [messages, segmentMarkers]);

  const timelineRows = useMemo(() => {
    const dividerAfterByMsgId = new Map<string, string>();
    if (segmentMarkers.length > 0 && messages.length > 0) {
      const msgIndexById = new Map(messages.map((m, idx) => [m.id, idx]));
      for (const marker of segmentMarkers) {
        const label = formatSegmentRolloverLabel(marker.rolledAt, referenceNowMs);
        if (msgIndexById.has(marker.afterMessageId)) {
          dividerAfterByMsgId.set(marker.afterMessageId, label);
          continue;
        }
        // Fallback when the exact boundary message was deleted via single-message delete
        let anchorId: string | null = null;
        for (const m of messages) {
          const createdAt = m.metadata?.createdAt;
          if (!createdAt) continue;
          const cmp = compareCueMessageCursors(
            { createdAt, id: m.id },
            { createdAt: marker.createdAt, id: marker.afterMessageId },
          );
          if (cmp <= 0) {
            anchorId = m.id;
          } else {
            break;
          }
        }
        if (anchorId) {
          dividerAfterByMsgId.set(anchorId, label);
        }
      }
    }

    let lastBucket = "";
    return messages.map((msg, idx) => {
      const bucket = calendarDayBucket(msg.metadata?.createdAt);
      const showDayDivider = bucket !== lastBucket;
      lastBucket = bucket;
      const dayLabel = formatCalendarDayLabel(msg.metadata?.createdAt, referenceNowMs);
      const isHistoricalAssistant =
        msg.role === "assistant" && messages.slice(idx + 1).some((later) => later.role === "user");
      const segmentAfterLabel = dividerAfterByMsgId.get(msg.id) ?? null;
      return { msg, idx, dayLabel, showDayDivider, isHistoricalAssistant, segmentAfterLabel };
    });
  }, [messages, referenceNowMs, segmentMarkers]);

  const inspectorBadgeCount = attentionItems.length + activeQueueCount;

  return (
    <MotionConfig reducedMotion="user">
      <div className="flex min-h-0 w-full flex-1 overflow-hidden">
        {/* Main Calm Companion Chat Stage */}
        <div className="relative flex min-w-0 flex-1 flex-col">
          {/* UI-2: Floating Glass Companion Pills over Top Gradient Scrim (ZERO double border line below CinemaShell) */}
          <div className="pointer-events-none absolute inset-x-0 top-0 z-20 bg-[linear-gradient(to_bottom,var(--m2-paper)_0%,color-mix(in_srgb,var(--m2-paper)_86%,transparent)_58%,transparent_100%)] pt-3 pb-6">
            <div className="mx-auto flex w-full max-w-[780px] items-center justify-between gap-2 px-[var(--m2-page-gutter)]">
              <div className="flex min-w-0 flex-1 items-center">
                <button
                  type="button"
                  onClick={() => openInspectorTo(attentionItems.length > 0 ? "attention" : "brain")}
                  className="pointer-events-auto inline-flex h-9 min-w-0 max-w-[min(100%,340px)] cursor-pointer items-center gap-2 rounded-full border border-[var(--m2-rule-subtle)] bg-[color-mix(in_srgb,var(--m2-paper-1)_88%,transparent)] pr-3.5 pl-1.5 text-xs shadow-[0_8px_24px_rgba(0,0,0,0.28)] backdrop-blur-md transition-colors hover:bg-[var(--m2-paper-2)]"
                >
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[radial-gradient(circle_at_30%_25%,var(--m2-accent),var(--m2-paper-3)_80%)]">
                    <Sparkles size={11} className="text-[var(--m2-accent-ink)]" aria-hidden="true" />
                  </span>
                  <span className="shrink-0 font-semibold text-[var(--m2-ink)]">影伴</span>
                  {livePresence.label ? (
                    <>
                      <span
                        className={`h-[6px] w-[6px] shrink-0 rounded-full ${
                          livePresence.tone === "warn"
                            ? "bg-[var(--m2-warn)]"
                            : livePresence.tone === "accent"
                              ? "animate-pulse bg-[var(--m2-accent)]"
                              : "bg-[var(--m2-ok)]"
                        }`}
                        aria-hidden="true"
                      />
                      <span className="truncate text-[var(--m2-ink-2)]">{livePresence.label}</span>
                    </>
                  ) : null}
                </button>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {messages.length > 0 ? (
                  <button
                    type="button"
                    aria-label="开启新话题"
                    title="开启新话题 (/new)"
                    data-testid="cue-new-topic-button"
                    disabled={slashBusy}
                    onClick={() => void executeSlashFromClient("new", "", { preserveComposer: true })}
                    className="pointer-events-auto inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--m2-rule-subtle)] bg-[color-mix(in_srgb,var(--m2-paper-1)_88%,transparent)] px-3 text-xs font-medium text-[var(--m2-ink-2)] shadow-[0_8px_24px_rgba(0,0,0,0.28)] backdrop-blur-md transition-colors hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)] disabled:cursor-wait disabled:opacity-60"
                  >
                    <Plus size={13} aria-hidden="true" />
                    <span>新话题</span>
                  </button>
                ) : null}

                <button
                  type="button"
                  aria-label={inspectorOpen ? "收起影伴档案面板" : "打开影伴档案面板"}
                  onClick={() => setInspectorVisible(!inspectorOpen)}
                  className={`pointer-events-auto relative inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--m2-rule-subtle)] px-3 text-xs font-medium shadow-[0_8px_24px_rgba(0,0,0,0.28)] backdrop-blur-md transition-colors ${
                    inspectorOpen
                      ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                      : "bg-[color-mix(in_srgb,var(--m2-paper-1)_88%,transparent)] text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
                  }`}
                >
                  <PanelRight size={14} aria-hidden="true" />
                  <span className="hidden sm:inline">档案</span>
                  {inspectorBadgeCount > 0 ? (
                    <span className="m2-tabular inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[var(--m2-warn)] px-1 text-[10px] font-semibold text-[var(--m2-accent-ink)]">
                      {inspectorBadgeCount}
                    </span>
                  ) : null}
                </button>
              </div>
            </div>
          </div>

          {/* Scrollable Single Lifelong Timeline */}
          <div ref={scrollRef} className="relative min-h-0 min-w-0 max-w-full flex-1 overflow-x-hidden overflow-y-auto">
            <div
              ref={contentRef}
              className="mx-auto flex min-w-0 w-full max-w-[780px] flex-col gap-4 px-[var(--m2-page-gutter)] pt-14 pb-6"
            >
              {/* Upward History / Archived Segment Expansion */}
              {hasMore ? (
                <div className="flex justify-center pt-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid={
                      hasArchivedSegments && !hasExpandedArchivedMessages
                        ? "cue-expand-archived-segment"
                        : "cue-load-older-messages"
                    }
                    disabled={loadingOlder || slashBusy}
                    onClick={() => void loadOlderMessages()}
                  >
                    {loadingOlder ? (
                      <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                    ) : (
                      <History size={13} aria-hidden="true" />
                    )}
                    {hasArchivedSegments && !hasExpandedArchivedMessages
                      ? "查看上一轮对话记录"
                      : "加载更早对话"}
                  </Button>
                </div>
              ) : null}

              {/* Compaction Boundary Marker */}
              {compactedCount > 0 ? (
                <div className="rounded-[18px] bg-[var(--m2-paper-1)]/80 px-4 py-2.5 text-xs text-[var(--m2-ink-3)]">
                  <button
                    type="button"
                    onClick={() => setSummaryOpen((v) => !v)}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 text-left text-[var(--m2-ink-2)]"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Sparkles size={12} className="text-[var(--m2-accent-text)]" aria-hidden="true" />
                      更早 {compactedCount} 条对话已浓缩进长期摘要
                    </span>
                    {rollingSummary ? (
                      <span className="inline-flex items-center gap-1 text-[11px] text-[var(--m2-ink-3)]">
                        {summaryOpen ? "收起摘要" : "查看摘要"}
                        {summaryOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                      </span>
                    ) : null}
                  </button>
                  {summaryOpen && rollingSummary ? (
                    <div className="mt-2.5 whitespace-pre-wrap border-t border-[var(--m2-rule-subtle)] pt-2.5 leading-relaxed text-[var(--m2-ink-2)]">
                      {rollingSummary}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Zero-Hallucination First-Run Onboarding (Shown ONLY when timeline & local notices are empty!) */}
              {messages.length === 0 && localNotices.length === 0 ? (
                <div className="my-auto flex flex-col gap-5 py-6">
                  <TimelineDivider label="今天" />
                  <div className="rounded-[24px] bg-[var(--m2-paper-1)] px-6 py-6">
                    <div className="mb-2 inline-flex items-center gap-2 text-xs font-medium text-[var(--m2-accent-text)]">
                      <Sparkles size={14} aria-hidden="true" />
                      你的私人影院搭子已就位
                    </div>
                    <p className="m-0 max-w-[58ch] text-[15px] leading-[1.68] text-[var(--m2-ink)]">
                      告诉我今晚想看什么心情的电影、只记得零碎剧情的剧集，或者让我替你检查网盘状态、挑一份专属「活体片单」。
                    </p>
                    <p className="m-0 mt-2 text-xs leading-relaxed text-[var(--m2-ink-3)]">
                      <span className="hidden sm:inline">
                        确定片名想直接下也可以随时按 <span className="m2-kbd">⌘K</span>；
                      </span>
                      <span className="sm:hidden">确定片名想直接下可点右上角搜索；</span>
                      随时点左上角「影伴」或右上角「档案」可以查看、编辑我的性格与观影记忆库。
                    </p>

                    <div className="mt-4 flex flex-wrap gap-2">
                      {ONBOARDING_PROMPTS.map((prompt) => (
                        <button
                          key={prompt}
                          type="button"
                          disabled={isBusy}
                          onClick={() => submitDirectPrompt(prompt)}
                          className="cursor-pointer rounded-full bg-[var(--m2-paper-2)] px-3.5 py-2 text-left text-xs text-[var(--m2-ink-2)] transition-colors hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)] disabled:opacity-50"
                        >
                          {prompt}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              ) : null}

              {timelineRows.map(
                ({ msg, idx, dayLabel, showDayDivider, isHistoricalAssistant, segmentAfterLabel }) => {
                  const isLatestAssistant = idx === messages.length - 1 && msg.role === "assistant";
                  return (
                    <div key={msg.id} className="flex min-w-0 max-w-full flex-col gap-2.5">
                      {showDayDivider ? <TimelineDivider label={dayLabel} /> : null}
                      <CueMessageBubble
                        message={msg}
                        storageId={storageId}
                        drives={drives}
                        undoneMemoryKeys={undoneMemoryKeys}
                        isHistoricalAssistant={isHistoricalAssistant}
                        isStreamingThis={isBusy && isLatestAssistant}
                        isLatestAssistant={isLatestAssistant && !isBusy && !withdrawBusy && !slashBusy}
                        busy={isBusy || withdrawBusy || slashBusy}
                        isDemo={isDemo}
                        onApprove={(item, overrides) => {
                          statusRef.current = "submitted";
                          if (overrides) {
                            pendingApprovalOverridesRef.current.set(item.approvalId, overrides);
                          }
                          void addToolApprovalResponse({
                            id: item.approvalId,
                            approved: true,
                          });
                        }}
                        onReject={(item, reason) => {
                          statusRef.current = "submitted";
                          void addToolApprovalResponse({
                            id: item.approvalId,
                            approved: false,
                            reason: reason ?? "用户选择暂不执行该操作",
                          });
                        }}
                        onRetryInterrupted={() => {
                          clearError();
                          statusRef.current = "submitted";
                          void sendMessage();
                        }}
                        onSelectUserChoice={(toolCallId, option) => {
                          if (isBusy) return;
                          clearError();
                          pendingClientToolOutputIdsRef.current.add(toolCallId);
                          statusRef.current = "submitted";
                          const output: AskUserChoiceOutput = {
                            selectedId: option.id,
                            selectedLabel: option.label,
                            ...(option.tmdbId !== undefined ? { tmdbId: option.tmdbId } : {}),
                            ...(option.mediaType !== undefined ? { mediaType: option.mediaType } : {}),
                          };
                          void addToolOutput({
                            tool: "askUserChoice",
                            toolCallId,
                            output,
                          });
                        }}
                        onRetryUserChoice={(toolCallId) => {
                          if (isBusy) return;
                          clearError();
                          statusRef.current = "submitted";
                          pendingClientToolOutputIdsRef.current.add(toolCallId);
                          void sendMessage();
                        }}
                        onRequestFromChoice={(choice) => {
                          submitDirectPrompt(
                            `帮我把《${choice.title}》（${choice.year}，${
                              choice.mediaType === "movie" ? "电影" : "剧集"
                            }）加入获取队列，先给我发确认卡`,
                          );
                        }}
                        onUndoMemory={handleUndoMemory}
                        onOpenBrain={() => openWorkspaceFile()}
                        onOpenWorkspaceFile={openWorkspaceFile}
                        onRegenerate={() => {
                          if (slashBusy || topicChangeInFlightRef.current) return;
                          clearError();
                          statusRef.current = "submitted";
                          void regenerate();
                        }}
                        onDelete={() => void handleDeleteMessage(msg.id)}
                        onWithdraw={canWithdrawCueMessage(msg, segmentBoundary) ? () => void handleWithdrawMessage(msg.id) : undefined}
                        withdrawDisabled={withdrawBusy || slashBusy}
                        onToast={showToast}
                      />
                      {segmentAfterLabel ? <SegmentBoundaryDivider label={segmentAfterLabel} /> : null}
                    </div>
                  );
                },
              )}

              {localNotices.map((notice) => (
                <div
                  key={notice.id}
                  data-testid="cue-slash-notice"
                  className="flex max-w-[min(92%,640px)] flex-col gap-2 rounded-[22px] bg-[var(--m2-paper-1)] px-4 py-3.5 text-[14px] leading-[1.64] text-[var(--m2-ink)] shadow-[var(--m2-shadow-subtle)]"
                >
                  <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-[var(--m2-accent-text)]">
                    <span className="inline-flex items-center gap-1.5">
                      <Sparkles size={12} aria-hidden="true" />
                      {notice.title}
                    </span>
                    <button
                      type="button"
                      aria-label="关闭提示"
                      onClick={() => dismissLocalNotice(notice.id)}
                      className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] transition-colors hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </div>
                  <div className="[&_code]:rounded-[6px] [&_code]:bg-[var(--m2-paper-2)] [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:text-[12px] [&_li]:my-1 [&_p]:my-1.5 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_strong]:font-semibold [&_strong]:text-[var(--m2-ink)] [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5">
                    <Streamdown mode="static">{notice.text}</Streamdown>
                  </div>
                </div>
              ))}

              {isBusy ? (
                <div className="inline-flex items-center gap-2 px-1 text-xs text-[var(--m2-ink-3)]">
                  <Loader2 size={13} className="animate-spin text-[var(--m2-accent-text)]" aria-hidden="true" />
                  {livePresence.label}
                </div>
              ) : null}

              {error ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] bg-[var(--m2-danger-soft)] px-4 py-3 text-xs text-[var(--m2-danger)]">
                  <span>对话暂时中断：{formatCueErrorMessage(error)}</span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      clearError();
                      statusRef.current = "submitted";
                      if (hasUnfinishedApprovalOnLastAssistant) {
                        void sendMessage();
                      } else {
                        void regenerate();
                      }
                    }}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    {hasUnfinishedApprovalOnLastAssistant ? "重试执行" : "重试"}
                  </Button>
                </div>
              ) : null}
            </div>

            {/* Floating Stick-To-Bottom Pill with Live Unread Count & Spring Motion */}
            <AnimatePresence>
              {!isAtBottom && messages.length > 2 ? (
                <motion.div
                  key="cue-scroll-pill"
                  initial={{ opacity: 0, y: 10, scale: 0.94 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 8, scale: 0.94 }}
                  transition={{ type: "spring", stiffness: 420, damping: 30 }}
                  className="pointer-events-none sticky bottom-3 flex justify-center"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setUnseenCount(0);
                      void scrollToBottom();
                    }}
                    className={`pointer-events-auto inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3.5 text-xs font-medium shadow-xl backdrop-blur-2xl transition-colors ${
                      unseenCount > 0
                        ? "bg-[var(--m2-accent)] text-[var(--m2-accent-ink)] hover:bg-[var(--m2-accent-hover)]"
                        : "bg-[var(--m2-paper-2)]/90 text-[var(--m2-ink)] hover:bg-[var(--m2-paper-3)]"
                    }`}
                  >
                    <span>{unseenCount > 0 ? `${unseenCount} 条新消息` : "回到底部"}</span>
                    <ArrowDown size={13} aria-hidden="true" />
                  </button>
                </motion.div>
              ) : null}
            </AnimatePresence>
          </div>

          {/* Slim Single-Row Frosted Glass Composer + Floating "/" Command Palette + Tucked Background Approval Cap */}
          <div className="relative mx-auto w-full max-w-[780px] shrink-0 px-[var(--m2-page-gutter)] pt-1.5 pb-2.5 md:pb-[calc(12px+env(safe-area-inset-bottom))]">
            {isSlashPaletteOpen ? (
              <CueSlashCommandPalette
                commands={filteredSlashCommands}
                activeIndex={activeSlashIndex}
                onHoverIndex={setSlashSelectedIndex}
                onSelectCommand={(cmd) => {
                  void executeSlashFromClient(cmd.name, "");
                }}
              />
            ) : null}

            {attentionItems.length > 0 ? (
              <div className="mx-3 -mb-6 flex items-center justify-between gap-3 rounded-t-[24px] border border-b-0 border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-4 pt-2.5 pb-8 text-xs">
                <span className="inline-flex min-w-0 items-center gap-2 truncate text-[var(--m2-ink-2)]">
                  <AlertTriangle size={13} className="shrink-0 text-[var(--m2-warn)]" aria-hidden="true" />
                  <span className="truncate">有 {attentionItems.length} 项后台网盘/片源事项待处理</span>
                </span>
                <button
                  type="button"
                  onClick={() => openInspectorTo("attention")}
                  className="shrink-0 cursor-pointer font-medium text-[var(--m2-accent-text)] hover:underline"
                >
                  查看
                </button>
              </div>
            ) : null}

            <form
              onSubmit={(e) => {
                e.preventDefault();
                submitText(input);
              }}
              onDragEnter={(e) => {
                const hasFiles = Array.from(e.dataTransfer?.types ?? []).includes("Files");
                if (!hasFiles) return;
                e.preventDefault();
                dragDepthRef.current += 1;
                setIsDraggingFiles(true);
              }}
              onDragOver={(e) => {
                const hasFiles = Array.from(e.dataTransfer?.types ?? []).includes("Files");
                if (!hasFiles) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "copy";
              }}
              onDragLeave={(e) => {
                const hasFiles = Array.from(e.dataTransfer?.types ?? []).includes("Files");
                if (!hasFiles) return;
                e.preventDefault();
                dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                if (dragDepthRef.current === 0) {
                  setIsDraggingFiles(false);
                }
              }}
              onDrop={(e) => {
                const hasFiles = Array.from(e.dataTransfer?.types ?? []).includes("Files");
                if (!hasFiles) return;
                e.preventDefault();
                dragDepthRef.current = 0;
                setIsDraggingFiles(false);
                const dropped = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
                if (dropped.length > 0) {
                  composerAttachments.addFiles(dropped);
                }
              }}
              className={`relative z-10 flex flex-col gap-1.5 rounded-[28px] bg-[var(--m2-paper-2)]/90 px-2.5 py-2 shadow-[0_10px_36px_rgba(0,0,0,0.34)] backdrop-blur-2xl transition-[box-shadow,background-color] duration-150 ${
                isDraggingFiles
                  ? "bg-[var(--m2-paper-2)] ring-2 ring-[var(--m2-accent)]"
                  : "focus-within:bg-[var(--m2-paper-2)] focus-within:ring-1 focus-within:ring-[var(--m2-rule-strong)]"
              }`}
            >
              {isDraggingFiles ? (
                <div className="px-2 pt-0.5 text-xs font-medium text-[var(--m2-accent-text)]">
                  松开即可添加图片或字幕
                </div>
              ) : null}

              {attachedMediaContext ? (
                <div
                  data-testid="cue-media-context-chip"
                  className="ml-1 inline-flex max-w-[calc(100%-0.5rem)] items-center gap-1.5 self-start rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] pl-2.5 text-xs text-[var(--m2-ink)]"
                >
                  <Film size={13} className="shrink-0 text-[var(--m2-accent-text)]" aria-hidden="true" />
                  <span className="truncate" title={attachedMediaContext.title}>{attachedMediaContext.title}</span>
                  {attachedMediaContext.year ? (
                    <span className="shrink-0 text-[var(--m2-ink-2)]">({attachedMediaContext.year})</span>
                  ) : null}
                  <button
                    type="button"
                    aria-label="移除关联影片"
                    onClick={() => {
                      setAttachedMediaContext(null);
                      textareaRef.current?.focus();
                    }}
                    className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-full text-[var(--m2-ink-2)] transition-colors hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
              ) : null}

              <CueAttachmentTray
                items={composerAttachments.items}
                onRemove={composerAttachments.remove}
              />

              {composerAttachments.hasUploading ? (
                <div className="px-2 text-[11px] text-[var(--m2-ink-3)]">附件上传中…</div>
              ) : null}

              <div className="flex w-full items-end gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept="image/jpeg,image/png,image/webp,.srt,.ass,.ssa,.vtt"
                  tabIndex={-1}
                  aria-hidden="true"
                  className="sr-only"
                  onChange={(e) => {
                    const selected = e.target.files ? Array.from(e.target.files) : [];
                    e.target.value = "";
                    if (selected.length > 0) {
                      composerAttachments.addFiles(selected);
                    }
                  }}
                />

                <button
                  type="button"
                  aria-label="添加图片或字幕文件"
                  title="添加图片或字幕文件"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-2)] transition-colors hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
                >
                  <Plus size={17} aria-hidden="true" />
                </button>

                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={input}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setInput(nextVal);
                    setSlashSelectedIndex(0);
                    if (slashDismissedInput !== null && nextVal !== slashDismissedInput) {
                      setSlashDismissedInput(null);
                    }
                  }}
                  onPaste={(e) => {
                    const pastedImages = extractClipboardImageFiles(e.clipboardData);
                    if (pastedImages.length > 0) {
                      e.preventDefault();
                      composerAttachments.addFiles(pastedImages);
                    }
                  }}
                  onKeyDown={(e) => {
                    // Critical Chinese/CJK IME composition guard: Enter while selecting Hanzi must NOT submit!
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (isSlashPaletteOpen && filteredSlashCommands.length > 0) {
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        setSlashSelectedIndex((prev) => (prev + 1) % filteredSlashCommands.length);
                        return;
                      }
                      if (e.key === "ArrowUp") {
                        e.preventDefault();
                        setSlashSelectedIndex(
                          (prev) =>
                            (prev - 1 + filteredSlashCommands.length) %
                            filteredSlashCommands.length,
                        );
                        return;
                      }
                      if (e.key === "Tab") {
                        e.preventDefault();
                        const picked = filteredSlashCommands[activeSlashIndex];
                        if (picked) {
                          setInput(`${picked.command} `);
                          setSlashDismissedInput(null);
                          setSlashSelectedIndex(0);
                        }
                        return;
                      }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setSlashDismissedInput(input);
                        return;
                      }
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        const picked = filteredSlashCommands[activeSlashIndex];
                        if (picked) {
                          void executeSlashFromClient(picked.name, "");
                        }
                        return;
                      }
                    }
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      submitText(input);
                    }
                  }}
                  placeholder={attachedMediaContext
                    ? `围绕《${attachedMediaContext.title}》想让影伴做什么？（如：找 4K 源、补中英字幕…）`
                    : "发消息给影伴，输入 / 唤起快捷指令…"}
                  aria-label="发消息给影伴"
                  aria-expanded={isSlashPaletteOpen ? true : undefined}
                  aria-controls={isSlashPaletteOpen ? "cue-slash-listbox" : undefined}
                  aria-activedescendant={
                    isSlashPaletteOpen && filteredSlashCommands[activeSlashIndex]
                      ? `cue-slash-opt-${filteredSlashCommands[activeSlashIndex]!.name}`
                      : undefined
                  }
                  className="m2-no-outline max-h-[168px] min-h-[34px] flex-1 resize-none border-0 bg-transparent py-1.5 text-[15px] leading-[22px] text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)]"
                />

                {isBusy ? (
                  <button
                    type="button"
                    onClick={() => void stop()}
                    aria-label="停止生成"
                    className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--m2-paper-3)] text-[var(--m2-ink)] transition-colors hover:bg-[var(--m2-paper-active)]"
                  >
                    <Square size={12} fill="currentColor" aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={
                      (!input.trim() && readyAttachmentCount === 0) ||
                      composerAttachments.hasUploading || withdrawBusy
                    }
                    title={composerAttachments.hasUploading ? "附件上传中…" : "发送消息"}
                    aria-label="发送消息"
                    className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--m2-cta-bg)] text-[var(--m2-cta-ink)] transition-colors duration-150 hover:bg-[var(--m2-cta-hover)] active:bg-[var(--m2-cta-active)] disabled:cursor-not-allowed disabled:border disabled:border-[var(--m2-rule)] disabled:bg-[var(--m2-paper-3)] disabled:text-[var(--m2-ink-2)] disabled:opacity-100"
                  >
                    <ArrowUp size={16} strokeWidth={2.2} aria-hidden="true" />
                  </button>
                )}
              </div>
            </form>
          </div>
        </div>

        {/* Unified Collapsible Companion Inspector */}
        <CueCompanionInspector
          open={inspectorOpen}
          onOpenChange={setInspectorVisible}
          activeTab={inspectorTab}
          onTabChange={setInspectorTab}
          livePresence={livePresence}
          modelLabel={initialHistory.modelLabel}
          activeQueueCount={activeQueueCount}
          recaps={recaps}
          attentionItems={attentionItems}
          memories={memories}
          brainDocs={brainDocs}
          workspaceFiles={workspaceFiles}
          onWorkspaceFilesChange={updateWorkspaceFiles}
          focusedFilePath={focusedFilePath}
          onFocusedFilePathHandled={handleFocusedFilePath}
          onRequestClearHistory={isDemo ? undefined : handleClearHistory}
          isDemo={isDemo}
          busy={isBusy || slashBusy}
          onAttentionItemRetried={(id) => {
            setAttentionItems((prev) => prev.filter((item) => item.id !== id));
            refreshActivity();
          }}
          onSubmitPrompt={submitDirectPrompt}
          onOpenMedia={openMediaSheet}
          onToast={showToast}
        />

      </div>
    </MotionConfig>
  );
}
export { CueChatClient as MuseChatClient };

export function CueSlashCommandPalette({
  commands,
  activeIndex,
  onHoverIndex,
  onSelectCommand,
}: {
  commands: readonly CueSlashCommandSpec[];
  activeIndex: number;
  onHoverIndex: (idx: number) => void;
  onSelectCommand: (cmd: CueSlashCommandSpec) => void;
}) {
  return (
    <div
      id="cue-slash-listbox"
      role="listbox"
      aria-label="快捷斜杠指令"
      data-testid="cue-slash-palette"
      className="mb-2 overflow-hidden rounded-[22px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)]/95 p-1.5 shadow-[var(--m2-shadow-overlay)] backdrop-blur-2xl"
    >
      {commands.map((cmd, idx) => {
        const selected = idx === activeIndex;
        return (
          <button
            key={cmd.name}
            id={`cue-slash-opt-${cmd.name}`}
            type="button"
            role="option"
            aria-selected={selected}
            onMouseEnter={() => onHoverIndex(idx)}
            onMouseDown={(e) => {
              // Keep textarea focus while triggering immediate command selection
              e.preventDefault();
            }}
            onClick={() => onSelectCommand(cmd)}
            className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[14px] px-3 py-2 text-left transition-colors ${
              selected
                ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-3)]/60 hover:text-[var(--m2-ink)]"
            }`}
          >
            <div className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2.5">
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="font-mono text-[13px] font-semibold text-[var(--m2-accent-text)]">
                  {cmd.command}
                </span>
                {cmd.aliases.length > 0 ? (
                  <span className="font-mono text-[11px] text-[var(--m2-ink-3)]">
                    /{cmd.aliases[0]}
                  </span>
                ) : null}
                <span className="text-xs font-medium text-[var(--m2-ink)]">{cmd.label}</span>
              </div>
              <span className="truncate text-xs text-[var(--m2-ink-3)]">{cmd.description}</span>
            </div>
            {selected ? (
              <span className="hidden shrink-0 text-[11px] text-[var(--m2-ink-3)] sm:inline">
                {cmd.acceptsArgs ? "Tab 补全 · ↵ 执行" : "↵ 执行"}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/** Borderless centered timestamp caption */
function TimelineDivider({ label }: { label: string }) {
  return (
    <div className="py-2 text-center text-xs font-medium text-[var(--m2-ink-3)]">
      {label}
    </div>
  );
}

/** Non-destructive segment rollover hairline divider (`── 新话题 · HH:mm ──`) */
function SegmentBoundaryDivider({ label }: { label: string }) {
  return (
    <div
      data-testid="cue-segment-divider"
      className="my-2 flex items-center justify-center gap-3 py-1.5 text-[11px] font-medium text-[var(--m2-ink-3)] select-none"
    >
      <span className="h-px max-w-[72px] flex-1 bg-[var(--m2-rule-subtle)]" aria-hidden="true" />
      <span>{label}</span>
      <span className="h-px max-w-[72px] flex-1 bg-[var(--m2-rule-subtle)]" aria-hidden="true" />
    </div>
  );
}

function lookupLine(result: CueLookupResult) {
  const status = {
    found: `找到 ${result.count} 个候选`,
    empty: "未找到匹配资源",
    unconfigured: "未接入搜索源",
    unavailable: "暂时查不到资源状态",
    offline: "主设备离线",
    inconclusive: "候选尚未核实完",
    unknown_episode: "未核实到播出信息",
  }[result.status];
  return [
    result.aired ? "已播" : "未播",
    result.playable ? "可以播放" : result.obtained ? "在库，暂不可播" : "未入库",
    status,
  ].join(" · ");
}

function CueReceipt({ title, line, activity, storageId }: {
  title?: string | undefined; line: string; activity?: boolean; storageId?: string | undefined;
}) {
  const { dismissMediaSheetForNavigation } = useCinemaOverlay();
  return (
    <div role="status" className="flex w-fit max-w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl bg-[var(--m2-paper-2)]/80 px-4 py-3 text-[13px] leading-relaxed">
      <div className="min-w-0">
        {title ? <strong className="mb-0.5 block font-medium">{title}</strong> : null}
        <span className="text-[var(--m2-ink-2)]">{line}</span>
      </div>
      {activity ? (
        <Link href={storageId ? `/feed?w=${encodeURIComponent(storageId)}` : "/feed"}
          onNavigate={dismissMediaSheetForNavigation} className="whitespace-nowrap font-medium text-[var(--m2-accent-text)] hover:underline">
          查看动态
        </Link>
      ) : null}
    </div>
  );
}

export function CueMessageBubble({
  message,
  storageId,
  drives,
  undoneMemoryKeys,
  isHistoricalAssistant,
  isStreamingThis,
  isLatestAssistant,
  busy,
  isDemo,
  onApprove,
  onReject,
  onRetryInterrupted,
  onSelectUserChoice,
  onRetryUserChoice,
  onRequestFromChoice,
  onUndoMemory,
  onOpenBrain,
  onOpenWorkspaceFile,
  onRegenerate,
  onDelete,
  onWithdraw,
  withdrawDisabled,
  onToast,
}: {
  message: CueUIMessage;
  storageId?: string | undefined;
  drives: CueHistoryResponse["drives"];
  undoneMemoryKeys: Record<string, boolean>;
  isHistoricalAssistant: boolean;
  isStreamingThis: boolean;
  isLatestAssistant: boolean;
  busy: boolean;
  isDemo: boolean;
  onApprove: (item: PendingApprovalCardItem, overrides?: ApprovalDecisionOverrides) => void;
  onReject: (item: PendingApprovalCardItem, reason?: string) => void;
  onRetryInterrupted: () => void;
  onSelectUserChoice: (toolCallId: string, option: AskUserChoiceOption) => void;
  onRetryUserChoice: (toolCallId: string) => void;
  onRequestFromChoice: (choice: CueChoiceCardItem) => void;
  onUndoMemory: (key: string) => void;
  onOpenBrain: () => void;
  onOpenWorkspaceFile?: ((path?: string) => void) | undefined;
  onRegenerate: () => void;
  onDelete: () => void;
  onWithdraw?: (() => void) | undefined;
  withdrawDisabled?: boolean;
  onToast: (msg: string) => void;
}) {
  const channel = message.metadata?.channel;
  const channelBadge =
    channel === "wechat" ? "来自微信" : channel === "telegram" ? "来自 Telegram" : null;

  if (message.role === "user") {
    const text = message.parts
      .filter((p): p is Extract<UIMessage["parts"][number], { type: "text" }> => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    return (
      <div className="group/msg flex max-w-[min(85%,520px)] flex-col items-end gap-1.5 self-end">
        {channelBadge ? (
          <span className="px-2 text-[11px] text-[var(--m2-ink-3)]">{channelBadge}</span>
        ) : null}
        <CueMessageAttachments parts={message.parts} />
        {text.trim().length > 0 ? (
          <div className="rounded-[22px] rounded-br-[6px] bg-[var(--m2-accent)] px-[15px] py-[11px] text-[15px] leading-[1.52] font-medium whitespace-pre-wrap text-[var(--m2-accent-ink)] shadow-[0_6px_20px_-10px_rgba(0,0,0,0.45)]">
            {text}
          </div>
        ) : null}
        <div className="flex items-center gap-1 pr-1 opacity-75 transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/msg:opacity-100 focus-within:opacity-100">
          {onWithdraw ? (
            <button
              type="button"
              aria-label="撤回此条消息至输入框"
              title="撤回此条消息及后续对话"
              onClick={onWithdraw}
              disabled={withdrawDisabled}
              className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] text-[var(--m2-ink-3)] transition-colors hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-accent-text)] disabled:cursor-not-allowed disabled:opacity-50 sm:h-7 sm:px-2"
            >
              <Undo2 size={11} aria-hidden="true" />
              撤回
            </button>
          ) : null}
          <button
            type="button"
            aria-label="删除此条消息"
            onClick={onDelete}
            className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-danger)] sm:h-7 sm:px-2"
          >
            <Trash2 size={11} aria-hidden="true" />
            删除
          </button>
        </div>
      </div>
    );
  }

  const toolSteps: Array<{
    id: string;
    label: string;
    detail: string | null;
    status: "running" | "done" | "error";
  }> = [];
  const choiceCards: Array<{ id: string; payload: CueChoiceCardPayload }> = [];
  const userChoiceCards: Array<{
    toolCallId: string;
    state: string;
    input: AskUserChoiceInput;
    output?: AskUserChoiceOutput | undefined;
    needsContinuationRetry?: boolean;
  }> = [];
  const approvalCards: PendingApprovalCardItem[] = [];
  const legacyConfirms: Array<{
    id: string;
    input: CueConfirmCardInput;
    output?: { confirmed?: boolean; ok?: boolean; message?: string } | undefined;
  }> = [];
  const memoryEvents: Array<{
    id: string;
    kind: "saved" | "deleted";
    key: string;
    content?: string;
  }> = [];
  const profileEvents: Array<{
    id: string;
    filename: string;
    title: string;
    changeSummary: string;
    isMemory?: boolean | undefined;
    deleted?: boolean | undefined;
  }> = [];
  const collectionProposals: Array<{
    id: string;
    ready: boolean;
    payload: CueCollectionProposalPayload;
  }> = [];
  const textBlocks: string[] = [];
  type OrderedBlock =
    | { kind: "text"; index: number }
    | { kind: "toolSteps"; steps: typeof toolSteps }
    | { kind: "userChoice"; index: number }
    | { kind: "choice"; index: number }
    | { kind: "receipt"; line: string; title?: string; activity?: boolean }
    | { kind: "approval"; items: PendingApprovalCardItem[] }
    | { kind: "profileEvent"; index: number }
    | { kind: "memoryEvent"; index: number }
    | { kind: "collectionProposal"; index: number }
    | { kind: "legacyConfirm"; index: number }
    | { kind: "stepBoundary" };
  const orderedBlocks: OrderedBlock[] = [];
  const appendToolStep = (step: (typeof toolSteps)[number]) => {
    toolSteps.push(step);
    const previous = findAdjacentCueToolStepBlock(orderedBlocks);
    if (previous?.kind === "toolSteps") previous.steps.push(step);
    else orderedBlocks.push({ kind: "toolSteps", steps: [step] });
  };
  const appendApprovalCard = (card: PendingApprovalCardItem) => {
    approvalCards.push(card);
    const previous = orderedBlocks[orderedBlocks.length - 1];
    if (previous?.kind === "approval") previous.items.push(card);
    else orderedBlocks.push({ kind: "approval", items: [card] });
  };

  for (let partIndex = 0; partIndex < message.parts.length; partIndex += 1) {
    const part = message.parts[partIndex]!;
    if (part.type === "step-start") {
      orderedBlocks.push({ kind: "stepBoundary" });
      continue;
    }
    if (part.type === "text" && part.text.trim()) {
      textBlocks.push(part.text);
      orderedBlocks.push({ kind: "text", index: textBlocks.length - 1 });
      continue;
    }
    if (part.type.startsWith("tool-") || part.type === "dynamic-tool") {
      const p = part as {
        type: string;
        toolCallId?: string;
        toolName?: string;
        state?: string;
        output?: unknown;
        input?: unknown;
        approval?: { id: string; approved?: boolean; reason?: string };
        errorText?: string;
      };
      const name = p.toolName ?? p.type.replace(/^tool-/, "");
      const callId = p.toolCallId ?? `${name}-${partIndex}`;

      if (name === "checkEpisodeResources" && p.state === "output-available") {
        const result = p.output as (CueLookupResult & { message?: string }) | undefined;
        if (result?.episodeNumber && result.seasonNumber) {
          orderedBlocks.push({ kind: "receipt", title: `第 ${result.seasonNumber} 季第 ${result.episodeNumber} 集`, line: lookupLine(result) });
        } else {
          orderedBlocks.push({ kind: "receipt", line: result?.message ?? "暂时没查到这集的资源状态。" });
        }
        continue;
      }
      if (!p.approval && ["acquireMovie", "acquireSeries", "replaceSource"].includes(name) && p.state === "output-available") {
        const result = p.output as { ok?: boolean; status?: string; message?: string } | undefined;
        if (result?.message && result.status !== CUE_UNVERIFIED_MEDIA) {
          orderedBlocks.push({
            kind: "receipt", line: result.message,
            activity: ["queued", "already_queued", "dispatched_to_peer", "already_running_on_peer", "already_running", "queued_waiting_for_peer"].includes(result.status ?? ""),
          });
          continue;
        }
      }
      if (CUE_APPROVAL_TOOL_NAMES.has(name) &&
          (p.output as { status?: string } | undefined)?.status !== CUE_UNVERIFIED_MEDIA) {
        const inp = p.input as PendingApprovalCardItem["input"] | undefined;
        const isReadyApprovalState =
          (p.state === "approval-requested" && Boolean(p.approval?.id)) ||
          p.state === "approval-responded" ||
          p.state === "output-available" ||
          p.state === "output-denied" ||
          p.state === "output-error";
        if (inp && inp.title && inp.tmdbId && isReadyApprovalState) {
          appendApprovalCard({
            toolCallId: callId,
            approvalId: p.approval?.id ?? callId,
            toolName: name as CueApprovalToolName,
            state: p.state as PendingApprovalCardItem["state"],
            input: {
              ...inp,
              reason: inp.reason ?? "确认后将立即执行此操作",
            },
            output: p.output as { ok?: boolean; message?: string } | undefined,
            approval: p.approval,
            errorText: p.errorText,
          });
          continue;
        }
      }

      if (name === "askUserChoice") {
        const inp = p.input as Partial<AskUserChoiceInput> | undefined;
        const opts = Array.isArray(inp?.options)
          ? inp.options.filter(
              (o): o is AskUserChoiceOption =>
                Boolean(o && typeof o.id === "string" && typeof o.label === "string"),
            )
          : [];
        if (inp?.question && opts.length > 0 && p.toolCallId) {
          const hasFollowupPart = message.parts.slice(partIndex + 1).some((later) => {
            const lp = later as { type?: string; toolName?: string; text?: string };
            if (lp.type === "step-start") return true;
            if (lp.type === "text" && typeof lp.text === "string" && lp.text.trim().length > 0) return true;
            if (typeof lp.type === "string" && lp.type.startsWith("tool-") && lp.type !== "tool-askUserChoice") {
              return true;
            }
            if (lp.type === "dynamic-tool" && lp.toolName !== "askUserChoice") return true;
            return false;
          });
          userChoiceCards.push({
            toolCallId: p.toolCallId,
            state: p.state ?? "input-available",
            input: { question: inp.question, options: opts },
            output:
              p.state === "output-available"
                ? (p.output as AskUserChoiceOutput | undefined)
                : undefined,
            needsContinuationRetry:
              p.state === "output-available" && !hasFollowupPart && isLatestAssistant && !isHistoricalAssistant,
          });
          orderedBlocks.push({ kind: "userChoice", index: userChoiceCards.length - 1 });
        }
        continue;
      }

      if (name === "presentMediaChoices") {
        const candidate = (p.output ?? p.input) as Partial<CueChoiceCardPayload> | undefined;
        if (candidate && Array.isArray(candidate.choices) && candidate.choices.length > 0) {
          choiceCards.push({
            id: callId,
            payload: {
              question: candidate.question ?? "选一部看看？",
              note: candidate.note ?? "",
              choices: candidate.choices,
            },
          });
          orderedBlocks.push({ kind: "choice", index: choiceCards.length - 1 });
        }
        continue;
      }

      if (name === "proposeCollection") {
        const isReady = p.state === "output-available";
        const rawOut = p.output as { blocked?: boolean; reason?: string } | undefined;
        if (isReady && rawOut?.blocked) {
          appendToolStep({
            id: callId,
            label: "起草片单提案未生效",
            detail: rawOut.reason ?? "被安全策略拦截",
            status: "error",
          });
          continue;
        }
        const cand = (p.output ?? p.input) as Partial<CueCollectionProposalPayload> | undefined;
        if (cand && cand.title && Array.isArray(cand.items) && cand.items.length > 0) {
          collectionProposals.push({
            id: callId,
            ready: isReady,
            payload: {
              title: cand.title,
              description: cand.description ?? "",
              items: cand.items,
            },
          });
          orderedBlocks.push({ kind: "collectionProposal", index: collectionProposals.length - 1 });
        }
        continue;
      }

      if ((name === "manageCueFile" || name === "updateAcquisitionPreferences") && p.state === "output-available") {
        const out = p.output as {
          ok?: boolean;
          saved?: boolean;
          blocked?: boolean;
          reason?: string;
          message?: string;
          summary?: string;
          path?: string;
          kind?: CueWorkspaceFileRecord["kind"];
          op?: string;
          title?: string;
          changeSummary?: string;
        } | undefined;
        if (name === "manageCueFile" && out?.ok === true && !out.blocked && typeof out.path === "string" && out.path) {
          profileEvents.push({
            id: callId,
            filename: out.path,
            title: out.title || out.path,
            changeSummary: out.changeSummary || `已更新 ${out.path}`,
            isMemory: out.path === "MEMORY.md" || out.kind === "memory",
            deleted: out.op === "delete",
          });
          orderedBlocks.push({ kind: "profileEvent", index: profileEvents.length - 1 });
        } else if (name === "updateAcquisitionPreferences" && out?.ok === true && !out.blocked) {
          profileEvents.push({
            id: callId,
            filename: "MEMORY.md",
            title: "记忆索引",
            changeSummary: out.summary || out.message || "已同步选源与语言偏好",
            isMemory: true,
          });
          orderedBlocks.push({ kind: "profileEvent", index: profileEvents.length - 1 });
        } else {
          const reason = out?.message || out?.reason;
          const errorByCode: Record<string, string> = {
            stale_token: "文件已有新版，请重新查阅后再修改。",
            locked: "记忆档案已锁定，不会被自动改写。",
            invalid_path: "文件路径不正确。",
            not_found: "找不到这份档案。",
          };
          appendToolStep({
            id: callId,
            label: "更新影伴档案未生效",
            detail: reason && /\p{Script=Han}/u.test(reason) ? reason : (errorByCode[reason ?? ""] ?? "这次修改未写入档案。"),
            status: "error",
          });
        }
        continue;
      }

      if ((name === "updateCueProfile" || name === "updateMuseProfile") && p.state === "output-available") {
        const out = p.output as {
          ok?: boolean;
          blocked?: boolean;
          reason?: string;
          filename?: string;
          title?: string;
          changeSummary?: string;
        } | undefined;
        if (out?.ok !== false && !out?.blocked && out?.title) {
          profileEvents.push({
            id: callId,
            filename: out.filename ?? "",
            title: out.title,
            changeSummary: out.changeSummary ?? "已保存更改",
          });
          orderedBlocks.push({ kind: "profileEvent", index: profileEvents.length - 1 });
        } else {
          appendToolStep({
            id: callId,
            label: "更新影伴档案未生效",
            detail: out?.reason ?? "被安全策略拦截",
            status: "error",
          });
        }
        continue;
      }

      if (name === "saveUserMemory" && p.state === "output-available") {
        const out = p.output as { ok?: boolean; blocked?: boolean; reason?: string; key?: string; content?: string } | undefined;
        if (out?.ok !== false && !out?.blocked && out?.key && out.content) {
          memoryEvents.push({ id: callId, kind: "saved", key: out.key, content: out.content });
          orderedBlocks.push({ kind: "memoryEvent", index: memoryEvents.length - 1 });
        } else {
          appendToolStep({
            id: callId,
            label: "保存偏好记忆未生效",
            detail: out?.reason ?? "被安全策略拦截",
            status: "error",
          });
        }
        continue;
      }

      if (name === "deleteUserMemory" && p.state === "output-available") {
        const out = p.output as { ok?: boolean; blocked?: boolean; reason?: string; key?: string; content?: string | null } | undefined;
        if (out?.ok !== false && !out?.blocked && out?.key) {
          memoryEvents.push({
            id: callId,
            kind: "deleted",
            key: out.key,
            ...(typeof out.content === "string" && out.content.trim() ? { content: out.content.trim() } : {}),
          });
          orderedBlocks.push({ kind: "memoryEvent", index: memoryEvents.length - 1 });
        } else {
          appendToolStep({
            id: callId,
            label: "删除偏好记忆未生效",
            detail: out?.reason ?? "被安全策略拦截",
            status: "error",
          });
        }
        continue;
      }

      // Skip retired historical space tools silently without dead `/spaces` links
      if (name === "proposeSpace" || name === "upsertSpace") {
        continue;
      }

      if (name === "requestUserConfirmation") {
        const req = p.input as Partial<CueConfirmCardInput> | undefined;
        if (req && req.title && req.action && req.tmdbId) {
          legacyConfirms.push({
            id: callId,
            input: {
              action: req.action,
              tmdbId: req.tmdbId,
              mediaType: req.mediaType ?? "movie",
              title: req.title,
              year: req.year,
              posterPath: req.posterPath ?? null,
              reason: req.reason ?? "确认后执行",
            },
            output:
              p.state === "output-available"
                ? (p.output as { confirmed?: boolean; ok?: boolean; message?: string } | undefined)
                : undefined,
          });
          orderedBlocks.push({ kind: "legacyConfirm", index: legacyConfirms.length - 1 });
        }
        continue;
      }

      const softReadFailed =
        name === "viewCueFile" &&
        p.state === "output-available" &&
        (p.output as { ok?: boolean } | undefined)?.ok === false;
      const stepStatus: "running" | "done" | "error" =
        p.state === "output-error" || softReadFailed
          ? "error"
          : p.state === "output-available"
            ? "done"
            : "running";
      const labels = TOOL_LABELS[name] ?? { running: "正在核对信息…", done: "完成一步核对" };
      appendToolStep({
        id: callId,
        label: stepStatus === "running" ? labels.running : labels.done,
        detail:
          stepStatus === "error"
            ? (softReadFailed ? "未找到影伴档案" : (p.errorText ?? "调用失败"))
            : stepStatus === "done"
              ? summarizeToolResult(name, p.output)
              : null,
        status: stepStatus,
      });
    }
  }

  if (!isStreamingThis && !orderedBlocks.some((b) => b.kind !== "stepBoundary")) {
    return null;
  }

  return (
    <div className="group/msg flex flex-col items-start gap-2.5">
      {channelBadge ? (
        <span className="px-2 text-[11px] text-[var(--m2-ink-3)]">{channelBadge} · 影伴回复</span>
      ) : null}

      {orderedBlocks.map((block, blockIndex) => {
        switch (block.kind) {
          case "text":
            return (
              <div
                key={`text-${blockIndex}`}
                className="max-w-[min(92%,640px)] rounded-[22px] rounded-bl-[6px] bg-[var(--m2-paper-1)] px-[16px] py-[12px] text-[15px] leading-[1.64] text-[var(--m2-ink)] [&_a]:text-[var(--m2-accent-text)] [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:border-[var(--m2-rule)] [&_blockquote]:pl-3 [&_blockquote]:text-[var(--m2-ink-2)] [&_li]:my-1 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-2 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_strong]:font-semibold [&_strong]:text-[var(--m2-ink)] [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5"
              >
                <Streamdown mode={isStreamingThis ? "streaming" : "static"} isAnimating={isStreamingThis}>
                  {textBlocks[block.index]}
                </Streamdown>
              </div>
            );
          case "receipt":
            return <CueReceipt key={`receipt-${blockIndex}`} {...block} storageId={storageId} />;
          case "toolSteps":
            return <AgentStepsDisclosure key={`steps-${blockIndex}`} steps={block.steps} />;
          case "userChoice": {
            const card = userChoiceCards[block.index]!;
            return (
              <CueUserChoiceCard
                key={card.toolCallId}
                toolCallId={card.toolCallId}
                state={card.state}
                input={card.input}
                output={card.output}
                isHistorical={isHistoricalAssistant}
                busy={busy}
                needsContinuationRetry={Boolean(card.needsContinuationRetry)}
                onSelect={(option) => onSelectUserChoice(card.toolCallId, option)}
                onRetryContinuation={() => onRetryUserChoice(card.toolCallId)}
              />
            );
          }
          case "choice": {
            const card = choiceCards[block.index]!;
            return (
              <CueChoiceCard
                key={card.id}
                payload={card.payload}
                busy={busy}
                onRequestFromChoice={onRequestFromChoice}
              />
            );
          }
          case "profileEvent": {
            const ev = profileEvents[block.index]!;
            const Icon = ev.isMemory ? Brain : FileText;
            const mentionsPath = ev.filename && ev.changeSummary.includes(ev.filename);
            const label = mentionsPath
              ? `${ev.changeSummary}${ev.title === ev.filename || ev.changeSummary.includes(ev.title) ? "" : ` · ${ev.title}`}`
              : `${ev.deleted ? "已删除" : "已更新"} ${ev.title}${ev.filename && ev.filename !== ev.title ? ` (${ev.filename})` : ""}`;
            const path = !ev.deleted && /^(?:SOUL\.md|MEMORY\.md|memories\/[a-z0-9][a-z0-9-]{1,47}\.md)$/.test(ev.filename) ? ev.filename : undefined;
            return (
              <button
                key={ev.id}
                type="button"
                onClick={() => onOpenWorkspaceFile ? onOpenWorkspaceFile(path) : onOpenBrain()}
                className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full bg-[var(--m2-paper-2)] px-3 py-1.5 text-left text-xs text-[var(--m2-ink-2)] transition-colors hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
                title={ev.changeSummary}
              >
                <Icon size={13} className="shrink-0 text-[var(--m2-accent-text)]" aria-hidden="true" />
                <span className="min-w-0 break-words">{label}</span>
              </button>
            );
          }
          case "memoryEvent": {
            const ev = memoryEvents[block.index]!;
            return (
              <span key={ev.id} className="inline-flex items-center gap-1.5 rounded-full bg-[var(--m2-paper-2)] px-3 py-1.5 text-xs text-[var(--m2-ink-2)]">
                <Brain size={11} className="text-[var(--m2-accent-text)]" aria-hidden="true" />
                {ev.kind === "saved" ? (
                  <>
                    <span>已记住：{ev.content}</span>
                    {undoneMemoryKeys[ev.key] ? (
                      <span className="ml-1 text-[11px] text-[var(--m2-ink-3)]">已撤销</span>
                    ) : (
                      <button type="button" onClick={() => onUndoMemory(ev.key)} className="ml-1 inline-flex cursor-pointer items-center gap-0.5 text-[11px] text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]">
                        <Undo2 size={10} aria-hidden="true" />撤销
                      </button>
                    )}
                  </>
                ) : <span>{ev.content ? `已忘掉旧偏好：${ev.content}` : "已忘掉一条旧偏好"}</span>}
              </span>
            );
          }
          case "collectionProposal": {
            const proposal = collectionProposals[block.index]!;
            return (
              <CollectionProposalCard
                key={proposal.id}
                proposal={proposal.payload}
                ready={proposal.ready}
                storageId={storageId}
                isDemo={isDemo}
                onToast={onToast}
              />
            );
          }
          case "legacyConfirm": {
            const confirm = legacyConfirms[block.index]!;
            return <LegacyConfirmationBadge key={confirm.id} input={confirm.input} output={confirm.output} />;
          }
          case "stepBoundary":
            return null;
          case "approval":
            return (
              <div key={`approval-${blockIndex}`} className="w-full">
                <CueApprovalDeck
                  items={block.items}
                  isHistoricalMessage={isHistoricalAssistant}
                  isActiveStream={isStreamingThis}
                  drives={drives}
                  defaultStorageId={storageId}
                  disabled={busy}
                  onApprove={onApprove}
                  onReject={onReject}
                  onRetryInterrupted={onRetryInterrupted}
                />
              </div>
            );
        }
      })}

      {/* Touch-friendly subtle message footer actions */}
      {!isStreamingThis ? (
        <div className="flex items-center gap-1.5 pl-1 opacity-75 transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/msg:opacity-100 focus-within:opacity-100">
          {isLatestAssistant ? (
            <button
              type="button"
              onClick={onRegenerate}
              className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)] sm:h-7"
            >
              <RefreshCw size={11} aria-hidden="true" />
              重新生成
            </button>
          ) : null}
          <button
            type="button"
            onClick={onDelete}
            className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-danger)] sm:h-7"
          >
            <Trash2 size={11} aria-hidden="true" />
            删除
          </button>
        </div>
      ) : null}
    </div>
  );
}
export { CueMessageBubble as MuseMessageBubble };

/** Interactive `CollectionProposalCard`: living collection proposal → 1-click save to `/api/feed/collections` → `/feed` link */
function CollectionProposalCard({
  proposal,
  ready,
  storageId,
  isDemo,
  onToast,
}: {
  proposal: CueCollectionProposalPayload;
  ready: boolean;
  storageId?: string | undefined;
  isDemo: boolean;
  onToast: (msg: string) => void;
}) {
  const { openMediaSheet } = useCinemaOverlay();
  const [phase, setPhase] = useState<"proposed" | "saving" | "saved">("proposed");

  const handleSave = async () => {
    if (!ready || phase !== "proposed") return;
    if (isDemo) {
      setPhase("saved");
      onToast(`演示模式已预览保存片单「${proposal.title}」`);
      return;
    }
    setPhase("saving");
    try {
      const res = await fetch(FEED_COLLECTIONS_API, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: proposal.title,
          description: proposal.description,
          items: proposal.items,
          ...(storageId ? { storageId } : {}),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        message?: string;
      };
      if (!res.ok || json.ok === false) {
        setPhase("proposed");
        onToast(json.error ?? json.message ?? "保存片单失败，请稍后重试");
        return;
      }
      setPhase("saved");
      onToast(`已将「${proposal.title}」保存到动态页活体片单`);
    } catch {
      setPhase("proposed");
      onToast("保存片单失败，请检查网络连接");
    }
  };

  const feedHref = storageId ? `/feed?w=${encodeURIComponent(storageId)}` : "/feed";

  return (
    <div className="w-full max-w-[580px] rounded-[22px] border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] p-5 shadow-[var(--m2-shadow-subtle)]">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--m2-accent-text)]">
            <LayoutGrid size={12} aria-hidden="true" />
            {phase === "saved" ? "已收入活体片单" : ready ? "专属片单提案" : "正在编排片单提案…"}
          </div>
          <div className="mt-1 text-[16px] font-semibold text-[var(--m2-ink)]">{proposal.title}</div>
          {proposal.description ? (
            <p className="m-0 mt-1 text-xs leading-relaxed text-[var(--m2-ink-2)]">{proposal.description}</p>
          ) : null}
        </div>
        <span className="m2-tabular shrink-0 rounded-full bg-[var(--m2-paper-2)] px-2.5 py-1 text-[11px] text-[var(--m2-ink-3)]">
          {proposal.items.length} 部
        </span>
      </div>

      <div className="mt-3.5 flex flex-col divide-y divide-[var(--m2-rule-subtle)]">
        {proposal.items.slice(0, 8).map((item) => {
          const poster = item.posterPath ? tmdbImageUrl(item.posterPath, "w342") : null;
          return (
            <button
              key={`${item.mediaType}-${item.tmdbId}`}
              type="button"
              onClick={() => openMediaSheet({ tmdbId: item.tmdbId, mediaType: item.mediaType })}
              className="flex w-full cursor-pointer items-center gap-3 py-2.5 text-left transition-colors first:pt-0 last:pb-0 hover:opacity-90"
            >
              {poster ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={poster}
                  alt={item.title}
                  className="h-12 w-8 shrink-0 rounded-[5px] bg-[var(--m2-paper-2)] object-cover"
                />
              ) : (
                <div className="flex h-12 w-8 shrink-0 items-center justify-center rounded-[5px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
                  <Film size={13} aria-hidden="true" />
                </div>
              )}
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-1.5">
                  <span className="truncate text-[13px] font-medium text-[var(--m2-ink)]">{item.title}</span>
                  {item.year ? (
                    <span className="m2-tabular shrink-0 text-[11px] text-[var(--m2-ink-3)]">{item.year}</span>
                  ) : null}
                </div>
                {item.note ? (
                  <div className="mt-0.5 truncate text-xs text-[var(--m2-ink-2)]">{item.note}</div>
                ) : null}
              </div>
            </button>
          );
        })}
      </div>

      <div className="mt-4 flex items-center justify-end gap-2 border-t border-[var(--m2-rule-subtle)] pt-3.5">
        {phase === "saved" ? (
          <Link
            href={feedHref}
            className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--m2-cta-bg)] px-4 text-xs font-semibold text-[var(--m2-cta-ink)] hover:bg-[var(--m2-cta-hover)]"
          >
            前往动态查看 →
          </Link>
        ) : (
          <Button
            variant="primary"
            size="sm"
            disabled={!ready || phase === "saving"}
            onClick={() => void handleSave()}
            className="h-9 px-4"
          >
            {phase === "saving" ? (
              <>
                <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                正在保存…
              </>
            ) : !ready ? (
              <>
                <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                影伴编排中…
              </>
            ) : (
              <>
                <Sparkles size={13} aria-hidden="true" />
                保存片单
              </>
            )}
          </Button>
        )}
      </div>
    </div>
  );
}

function AgentStepsDisclosure({
  steps,
}: {
  steps: Array<{ id: string; label: string; detail: string | null; status: "running" | "done" | "error" }>;
}) {
  const [open, setOpen] = useState(false);
  const runningStep = steps.find((s) => s.status === "running");
  const hasError = steps.some((s) => s.status === "error");
  const doneCount = steps.filter((s) => s.status === "done").length;

  const summaryLabel = runningStep
    ? runningStep.label
    : hasError
      ? `已核对 ${doneCount}/${steps.length} 步（部分步骤未完成）`
      : `已完成 ${steps.length} 步核对`;

  return (
    <div className="max-w-[460px] rounded-[16px] bg-[var(--m2-paper-1)]/75 px-3.5 py-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center justify-between gap-3 text-xs font-medium text-[var(--m2-ink-2)]"
      >
        <span className="inline-flex items-center gap-2">
          {runningStep ? (
            <Loader2 size={13} className="animate-spin text-[var(--m2-accent-text)]" aria-hidden="true" />
          ) : hasError ? (
            <XCircle size={13} className="text-[var(--m2-danger)]" aria-hidden="true" />
          ) : (
            <Check size={13} className="text-[var(--m2-ok)]" aria-hidden="true" />
          )}
          {summaryLabel}
        </span>
        {open ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
      </button>
      {open ? (
        <ul className="mt-2.5 flex list-none flex-col gap-2 border-t border-[var(--m2-rule-subtle)] p-0 pt-2.5">
          {steps.map((step) => (
            <li key={step.id} className="flex items-center justify-between gap-2 text-xs text-[var(--m2-ink-2)]">
              <span className="inline-flex items-center gap-2">
                {step.status === "running" ? (
                  <Loader2 size={12} className="shrink-0 animate-spin text-[var(--m2-accent-text)]" aria-hidden="true" />
                ) : step.status === "error" ? (
                  <XCircle size={12} className="shrink-0 text-[var(--m2-danger)]" aria-hidden="true" />
                ) : (
                  <Check size={12} className="shrink-0 text-[var(--m2-ok)]" aria-hidden="true" />
                )}
                <span>{step.label}</span>
              </span>
              {step.detail ? (
                <span className="shrink-0 text-[11px] text-[var(--m2-ink-3)]">{step.detail}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function CueUserChoiceCard({
  state,
  input,
  output,
  isHistorical,
  busy,
  needsContinuationRetry,
  onSelect,
  onRetryContinuation,
}: {
  toolCallId: string;
  state: string;
  input: AskUserChoiceInput;
  output?: AskUserChoiceOutput | undefined;
  isHistorical: boolean;
  busy: boolean;
  needsContinuationRetry?: boolean;
  onSelect: (option: AskUserChoiceOption) => void;
  onRetryContinuation?: () => void;
}) {
  const answered = state === "output-available" && Boolean(output?.selectedId);
  const canInteract = state === "input-available" && !isHistorical && !busy;
  const skipped = !answered && isHistorical;
  const [focusedIdx, setFocusedIdx] = useState(0);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  return (
    <div
      className="w-full max-w-[580px] rounded-[22px] border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] p-5 shadow-[var(--m2-shadow-subtle)]"
      role="radiogroup"
      aria-label={input.question}
    >
      <div className="mb-3.5 flex items-center justify-between gap-3">
        <h2 className="m-0 text-[15px] font-semibold text-[var(--m2-ink)]">{input.question}</h2>
        {answered || skipped ? (
          <span className="m2-tabular shrink-0 text-xs text-[var(--m2-ink-3)]">
            {answered ? "已选择" : "已跳过"}
          </span>
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5">
        {input.options.map((opt, idx) => {
          const isPicked = answered && output?.selectedId === opt.id;
          const poster = opt.posterPath ? tmdbImageUrl(opt.posterPath, "w342") : null;
          return (
            <button
              key={opt.id}
              ref={(el) => {
                optionRefs.current[idx] = el;
              }}
              type="button"
              role="radio"
              aria-checked={isPicked || (canInteract && idx === focusedIdx)}
              tabIndex={canInteract ? (idx === focusedIdx ? 0 : -1) : -1}
              disabled={!canInteract}
              onClick={() => onSelect(opt)}
              onKeyDown={(e) => {
                if (!canInteract || input.options.length === 0) return;
                if (e.key === "ArrowDown" || e.key === "ArrowRight") {
                  e.preventDefault();
                  const next = (idx + 1) % input.options.length;
                  setFocusedIdx(next);
                  optionRefs.current[next]?.focus();
                } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
                  e.preventDefault();
                  const prev = (idx - 1 + input.options.length) % input.options.length;
                  setFocusedIdx(prev);
                  optionRefs.current[prev]?.focus();
                }
              }}
              className={`flex w-full items-center gap-3 rounded-[14px] border p-3 text-left transition-[background-color,border-color,opacity] duration-150 ${
                isPicked
                  ? "border-[var(--m2-accent)]/50 bg-[var(--m2-accent-soft)]"
                  : canInteract
                    ? "cursor-pointer border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)]/60 hover:border-[var(--m2-rule-strong)] hover:bg-[var(--m2-paper-2)]"
                    : "border-transparent bg-[var(--m2-paper)]/40 opacity-55"
              }`}
            >
              {poster ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={poster}
                  alt={opt.label}
                  className="h-[52px] w-[36px] shrink-0 rounded-[6px] bg-[var(--m2-paper-2)] object-cover"
                />
              ) : null}

              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-semibold text-[var(--m2-ink)]">{opt.label}</div>
                {opt.description ? (
                  <div className="mt-0.5 line-clamp-2 text-xs text-[var(--m2-ink-2)]">{opt.description}</div>
                ) : null}
              </div>

              {isPicked ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--m2-accent)] px-2.5 py-1 text-[11px] font-semibold text-[var(--m2-accent-ink)]">
                  <Check size={11} aria-hidden="true" />
                  已选
                </span>
              ) : canInteract ? (
                <span className="shrink-0 text-xs font-medium text-[var(--m2-accent-text)]">选择</span>
              ) : null}
            </button>
          );
        })}
      </div>

      {needsContinuationRetry && !busy && onRetryContinuation ? (
        <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--m2-rule-subtle)] pt-3 text-xs text-[var(--m2-ink-2)]">
          <span>上次续流中断，你的选择已保留。</span>
          <button
            type="button"
            onClick={onRetryContinuation}
            className="cursor-pointer rounded-full bg-[var(--m2-paper-2)] px-3 py-1 font-medium text-[var(--m2-ink)] hover:bg-[var(--m2-paper-3)]"
          >
            继续生成回复
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function CueChoiceCard({
  payload,
  busy,
  onRequestFromChoice,
}: {
  payload: CueChoiceCardPayload;
  busy: boolean;
  onRequestFromChoice: (choice: CueChoiceCardItem) => void;
}) {
  const { openMediaSheet } = useCinemaOverlay();
  const [selectedIdx, setSelectedIdx] = useState(0);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const selected: CueChoiceCardItem | undefined = payload.choices[selectedIdx] ?? payload.choices[0];

  const handlePrimaryAction = () => {
    if (!selected) return;
    if (selected.inLibrary) {
      openMediaSheet({ tmdbId: selected.tmdbId, mediaType: selected.mediaType, autoPlay: true });
      return;
    }
    onRequestFromChoice(selected);
  };

  return (
    <div
      className="w-full max-w-[580px] rounded-[22px] border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] p-5"
      role="radiogroup"
      aria-label={payload.question}
    >
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 className="m-0 text-[15px] font-semibold text-[var(--m2-ink)]">{payload.question}</h2>
      </div>

      <div className="mb-4 flex flex-col gap-1">
        {payload.choices.map((item, idx) => {
          const checked = idx === selectedIdx;
          const poster = tmdbImageUrl(item.posterPath, "w342");
          return (
            <button
              key={`${item.mediaType}-${item.tmdbId}`}
              ref={(el) => {
                optionRefs.current[idx] = el;
              }}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={checked ? 0 : -1}
              onClick={() => setSelectedIdx(idx)}
              onKeyDown={(e) => {
                if (payload.choices.length === 0) return;
                if (e.key === "ArrowDown" || e.key === "ArrowRight") {
                  e.preventDefault();
                  const next = (idx + 1) % payload.choices.length;
                  setSelectedIdx(next);
                  optionRefs.current[next]?.focus();
                } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
                  e.preventDefault();
                  const prev = (idx - 1 + payload.choices.length) % payload.choices.length;
                  setSelectedIdx(prev);
                  optionRefs.current[prev]?.focus();
                }
              }}
              className={`grid w-full cursor-pointer grid-cols-[auto_40px_minmax(0,1fr)] items-center gap-3 rounded-[14px] border p-3 text-left transition-[background-color,border-color] duration-150 sm:grid-cols-[auto_40px_minmax(0,1fr)_auto] ${
                checked
                  ? "border-[var(--m2-rule-strong)] bg-[var(--m2-paper-2)]"
                  : "border-transparent hover:bg-[var(--m2-paper-2)]"
              }`}
            >
              <span
                className={`inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px] ${
                  checked ? "border-[var(--m2-accent)]" : "border-[var(--m2-rule-strong)]"
                }`}
                aria-hidden="true"
              >
                <span
                  className={`h-2 w-2 rounded-full bg-[var(--m2-accent)] transition-opacity duration-150 ${
                    checked ? "opacity-100" : "opacity-0"
                  }`}
                />
              </span>

              {poster ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={poster}
                  alt={item.title}
                  className="h-[58px] w-[40px] rounded-[6px] bg-[var(--m2-paper-2)] object-cover"
                />
              ) : (
                <div className="flex h-[58px] w-[40px] items-center justify-center rounded-[6px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
                  <Film size={15} aria-hidden="true" />
                </div>
              )}

              <div className="min-w-0">
                <div className="flex items-baseline gap-1.5">
                  <span className="truncate text-[13px] font-semibold text-[var(--m2-ink)]">{item.title}</span>
                  {item.meta ? (
                    <span className="m2-tabular shrink-0 text-[11px] text-[var(--m2-ink-3)] sm:hidden">
                      {item.meta}
                    </span>
                  ) : null}
                </div>
                <div className="mt-0.5 line-clamp-2 text-xs text-[var(--m2-ink-2)]">{item.subtitle}</div>
              </div>

              <span className="m2-tabular hidden whitespace-nowrap text-xs text-[var(--m2-ink-3)] sm:inline">
                {item.meta}
              </span>
            </button>
          );
        })}
      </div>

      <div className="flex items-center justify-end border-t border-[var(--m2-rule-subtle)] pt-3.5">
        <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:items-center">
          {selected ? (
            <Button
              variant="secondary"
              size="sm"
              className="h-9 w-full justify-center sm:h-8 sm:w-auto"
              onClick={() => openMediaSheet({ tmdbId: selected.tmdbId, mediaType: selected.mediaType })}
            >
              看详情
            </Button>
          ) : null}
          <Button
            variant="primary"
            size="sm"
            disabled={!selected?.inLibrary && busy}
            className="h-9 w-full justify-center sm:h-8 sm:w-auto"
            onClick={handlePrimaryAction}
          >
            {selected?.inLibrary ? "立即播放" : "让影伴发起获取"}
          </Button>
        </div>
      </div>
    </div>
  );
}
