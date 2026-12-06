"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { AnimatePresence, motion } from "motion/react";
import {
  Activity, AlertTriangle, Brain, Check, ChevronRight, Copy, ExternalLink,
  FileText, Film, Heart, Loader2, Lock, Plus, RefreshCw, ShieldAlert, Sparkles, Unlock, X,
} from "lucide-react";
import type { UserMemoryRecord } from "@media-track/workflow";
import type { CueAttentionItem, CueRecapItem } from "../../app/api/cue/history/route";
import {
  CUE_MEMORY_IMPORT_PROMPT,
  MAX_CUE_BRAIN_DOC_CHARS,
  type CueBrainDocRecord,
  type CueWorkspaceFileRecord,
} from "../../lib/cue/shared";
import { MUSE_BRAIN_DOC_SPECS } from "../../lib/cue/workspace-templates";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { useIsDesktop } from "../../lib/use-is-desktop";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "../ui/drawer";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { CueMarkdown } from "./cue-markdown";

export type CompanionInspectorTab = "activity" | "attention" | "brain";
type FileRecord = CueWorkspaceFileRecord;
type Overlay = { kind: "file"; path: string } | { kind: "create" } | { kind: "import" | "clear" };
const WORKSPACE_API = "/api/cue/workspace";
const FILE_SLUG = /^[a-z0-9][a-z0-9-]{1,47}$/;
const FIELD_CLASS = "w-full rounded-xl border border-[var(--m2-rule)] bg-[var(--m2-paper)] px-3 py-2 text-sm text-[var(--m2-ink)] focus-visible:outline-2 focus-visible:outline-[var(--m2-accent)]";
const ACTIONS_CLASS = "flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-[var(--m2-rule-subtle)] px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]";

function formatStamp(iso: string | null): string {
  if (!iso) return "默认模板";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "已自定义";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const year = String(date.getFullYear()).slice(-2);
  return `${month}.${day}.${year}`;
}

const FILE_ERRORS: Record<string, string> = {
  already_exists: "该文件名已存在，请换一个标识。",
  stale_token: "文件已被更新。请复制你的草稿，返回阅读，再重新编辑最新版本。",
  locked: "文件已锁定，请先解锁。",
  file_limit: "这个目录的文件数已达上限。",
  index_full: "记忆总纲没有空间添加这份专题索引，请先整理总纲。",
  invalid_metadata: "请检查标题和触发说明。",
  invalid_selection_preference: "记忆总纲中的选源规则格式有误，请检查后重试。",
  injection_blocked: "档案含有不允许的控制指令，未写入。",
  do_not_capture: "这段内容不能写入影伴档案。",
  too_long: "内容超过文件字数上限。",
  too_short: "请输入 Markdown 正文。",
  not_found: "这份文件已不存在。",
};

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.ok === false) {
    const code = data?.error ?? data?.reason;
    const message = typeof code === "string" ? (FILE_ERRORS[code] ?? (/\p{Script=Han}/u.test(code) ? code : null)) : null;
    throw new Error(message ?? "操作未完成，请稍后重试。");
  }
  return data as T;
}

function jsonRequest(method: "PUT" | "POST", body: object): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export async function fetchCueWorkspaceFiles(signal?: AbortSignal): Promise<FileRecord[]> {
  const data = await requestJson<{ files?: FileRecord[] }>(WORKSPACE_API, { cache: "no-store", signal: signal ?? null });
  if (!Array.isArray(data.files)) throw new Error("读取工作区失败，请稍后重试。");
  return data.files;
}

export interface CueCompanionInspectorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeTab: CompanionInspectorTab;
  onTabChange: (tab: CompanionInspectorTab) => void;
  livePresence: { tone: "ok" | "accent" | "warn"; label: string };
  modelLabel?: string | undefined;
  activeQueueCount: number;
  recaps: CueRecapItem[];
  attentionItems: CueAttentionItem[];
  workspaceFiles?: FileRecord[] | undefined;
  onWorkspaceFilesChange?: ((next: FileRecord[]) => void) | undefined;
  focusedFilePath?: string | null | undefined;
  onFocusedFilePathHandled?: (() => void) | undefined;
  onRequestClearHistory?: ((keepMemories: boolean) => Promise<void> | void) | undefined;
  memories?: UserMemoryRecord[] | undefined;
  brainDocs?: CueBrainDocRecord[] | undefined;
  isDemo: boolean;
  busy: boolean;
  onMemoriesChange?: ((next: UserMemoryRecord[]) => void) | undefined;
  onBrainDocsChange?: ((next: CueBrainDocRecord[]) => void) | undefined;
  onAttentionItemRetried?: ((itemId: string) => void) | undefined;
  onSubmitPrompt: (prompt: string) => void;
  onOpenMedia: (target: { tmdbId: number; mediaType?: "movie" | "tv" | "anime" }) => void;
  onToast: (msg: string) => void;
}
export type MuseCompanionInspectorProps = CueCompanionInspectorProps;

function legacyFiles({ brainDocs, memories }: CueCompanionInspectorProps): FileRecord[] {
  const soul = brainDocs?.find((file) => file.id === "soul");
  const user = brainDocs?.find((file) => file.id === "user");
  const customUser =
    user?.content?.trim() && user.content.trim() !== MUSE_BRAIN_DOC_SPECS.user.defaultContent.trim()
      ? user.content.trim()
      : "";
  const avoidLines = memories?.filter((entry) => /^avoid:/.test(entry.key)).map((entry) => `- ${entry.content}`) ?? [];
  const langLines = memories?.filter((entry) => /^language:/.test(entry.key)).map((entry) => `- ${entry.content}`) ?? [];
  const tasteLines = memories?.filter((entry) => /^taste:/.test(entry.key)).map((entry) => `- ${entry.content}`) ?? [];
  const base = { builtin: true, locked: false, deletable: false, resettable: true, readToken: "", summary: "", updatedAt: null };
  const hasTaste = Boolean(customUser || tasteLines.length > 0);
  const out: FileRecord[] = [
    { ...base, kind: "root", path: "SOUL.md", slug: "soul", title: "影伴性格", subtitle: "语气风格与审美立场", content: soul?.content ?? "", updatedAt: soul?.updatedAt ?? null, maxChars: MAX_CUE_BRAIN_DOC_CHARS },
    {
      ...base,
      kind: "root",
      path: "MEMORY.md",
      slug: "memory",
      title: "记忆索引",
      subtitle: "核心底线、选源规则与专题目录",
      content: [
        "# 记忆索引",
        ...(avoidLines.length > 0 ? ["## 明确避雷", ...avoidLines] : []),
        ...(langLines.length > 0 ? ["## 选源、字幕与免打扰规则", ...langLines] : []),
        ...(hasTaste ? ["## 专题记忆索引", "- [观影口味与常驻偏好](memories/taste-profile.md) — 常驻偏爱的导演、题材风格与观影习惯"] : []),
      ].join("\n\n"),
      updatedAt: user?.updatedAt ?? null,
      maxChars: 4800,
    },
  ];
  if (hasTaste) {
    out.push({
      ...base,
      builtin: false,
      deletable: true,
      resettable: false,
      kind: "memory",
      path: "memories/taste-profile.md",
      slug: "taste-profile",
      title: "观影口味与常驻偏好",
      subtitle: "常驻偏爱的导演、题材风格与观影习惯",
      summary: "常驻偏爱的导演、题材风格与观影习惯",
      content: ["# 观影口味与常驻偏好", customUser, ...tasteLines].filter(Boolean).join("\n\n"),
      updatedAt: user?.updatedAt ?? null,
      maxChars: 6000,
    });
  }
  return out;
}

export function CueCompanionInspector(props: CueCompanionInspectorProps) {
  const {
    open, onOpenChange, activeTab, onTabChange, livePresence, modelLabel, activeQueueCount, recaps,
    attentionItems, workspaceFiles, onWorkspaceFilesChange, focusedFilePath, onFocusedFilePathHandled,
    onRequestClearHistory, isDemo, busy, onAttentionItemRetried, onSubmitPrompt, onOpenMedia, onToast,
  } = props;
  const [localFiles, setLocalFiles] = useState<FileRecord[] | null>(null);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [loadError, setLoadError] = useState("");
  const [loadRetry, setLoadRetry] = useState(0);
  const [retryingRunIds, setRetryingRunIds] = useState<Record<string, boolean>>({});
  const [retriedItemIds, setRetriedItemIds] = useState<Record<string, boolean>>({});
  const isDesktop = useIsDesktop(1024);
  const useLocalFiles = workspaceFiles === undefined || !onWorkspaceFilesChange;
  const records = (useLocalFiles ? localFiles ?? workspaceFiles : workspaceFiles) ?? null;
  const files = (records === null || (isDemo && records.length === 0)) ? legacyFiles(props) : records;
  const needsFiles = !records?.length;
  const refreshFiles = useCallback(async (signal?: AbortSignal) => {
    const next = await fetchCueWorkspaceFiles(signal);
    if (!signal?.aborted) {
      if (useLocalFiles) setLocalFiles(next);
      onWorkspaceFilesChange?.(next);
    }
    return next;
  }, [onWorkspaceFilesChange, useLocalFiles]);

  useEffect(() => {
    if (!open || isDemo || !needsFiles || focusedFilePath) return;
    const controller = new AbortController();
    void refreshFiles(controller.signal).then(() => {
      if (!controller.signal.aborted) setLoadError("");
    }).catch(() => {
      if (!controller.signal.aborted) setLoadError("工作区暂时无法读取。");
    });
    return () => controller.abort();
  }, [open, isDemo, needsFiles, focusedFilePath, refreshFiles, loadRetry]);

  // Tool chips can arrive before the next history poll, including newly created files.
  useEffect(() => {
    if (!open || !focusedFilePath) return;
    const path = focusedFilePath;
    if (isDemo) {
      setOverlay({ kind: "file", path });
      onFocusedFilePathHandled?.();
      return;
    }
    const controller = new AbortController();
    void refreshFiles(controller.signal).then((next) => {
      if (controller.signal.aborted) return;
      if (next.some((file) => file.path === path)) setOverlay({ kind: "file", path });
      else onToast(`工作区中已没有 ${path}`);
    }).catch(() => {
      if (!controller.signal.aborted) {
        setOverlay({ kind: "file", path });
        onToast("未能刷新工作区，显示本地档案。");
      }
    }).finally(() => {
      if (!controller.signal.aborted) onFocusedFilePathHandled?.();
    });
    return () => controller.abort();
  }, [open, isDemo, focusedFilePath, onFocusedFilePathHandled, onToast, refreshFiles]);

  const closeOverlay = () => setOverlay(null);
  const openFile = (path: string) => setOverlay({ kind: "file", path });

  const handleRetryFailedRun = async (item: CueAttentionItem) => {
    const runId = item.workflowRunId?.trim();
    if (!runId || retryingRunIds[runId] || retriedItemIds[item.id]) return;
    if (isDemo) {
      setRetriedItemIds((prev) => ({ ...prev, [item.id]: true }));
      onAttentionItemRetried?.(item.id);
      onToast(`演示模式已模拟重试「${item.title}」`);
      return;
    }
    setRetryingRunIds((prev) => ({ ...prev, [runId]: true }));
    try {
      const res = await fetch("/api/activity/retry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        status?: "retried" | "not_retriable";
        error?: string;
        message?: string;
      };
      if (!res.ok) {
        onToast(json.error ?? "重试失败，请稍后再试");
        return;
      }
      if (json.status === "retried") {
        setRetriedItemIds((prev) => ({ ...prev, [item.id]: true }));
        onAttentionItemRetried?.(item.id);
        onToast(`已将《${item.title}》重新加入找片队列`);
      } else {
        onToast(json.message ?? "该任务已处理或不支持直接重试，可让影伴换源");
      }
    } catch {
      onToast("重试请求失败，请检查网络连接");
    } finally {
      setRetryingRunIds((prev) => ({ ...prev, [runId]: false }));
    }
  };

  const activeFile = overlay?.kind === "file" ? files.find((f) => f.path === overlay.path) : undefined;
  const passportCards = [
    { path: "SOUL.md", title: "影伴性格", subtitle: "语气风格与审美立场", icon: Heart, bg: "var(--m2-passport-soul-bg)" },
    { path: "MEMORY.md", title: "记忆索引", subtitle: "底线、选源规则与专题目录", icon: Brain, bg: "var(--m2-passport-memory-bg)" },
  ];

  const inspectorBody = (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center justify-between gap-3 px-5 pt-4 pb-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[radial-gradient(circle_at_30%_25%,var(--m2-accent),var(--m2-paper-3)_78%)]">
            <Sparkles size={16} className="text-[var(--m2-accent-ink)]" aria-hidden="true" />
            {livePresence.label ? (
              <span aria-hidden="true" className={`absolute -right-0.5 -bottom-0.5 h-3 w-3 rounded-full border-2 border-[var(--m2-paper-1)] ${
                livePresence.tone === "warn" ? "bg-[var(--m2-warn)]" : livePresence.tone === "accent" ? "bg-[var(--m2-accent)]" : "bg-[var(--m2-ok)]"
              }`} />
            ) : null}
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-[var(--m2-ink)]">影伴工作区</div>
            <p className="m-0 mt-0.5 truncate text-xs text-[var(--m2-ink-3)]">{livePresence.label || modelLabel || "Markdown 认知档案"}</p>
          </div>
        </div>
        <Button type="button" variant="ghost" size="sm" aria-label="收起影伴面板" onClick={() => onOpenChange(false)}>
          <X size={15} aria-hidden="true" />
        </Button>
      </div>

      <Tabs value={activeTab} onValueChange={(next) => onTabChange(next as CompanionInspectorTab)} className="flex min-h-0 flex-1 flex-col">
        <div className="shrink-0 px-5 pb-3">
          <TabsList className="grid w-full grid-cols-3 gap-1" aria-label="影伴面板切换">
            <TabsTrigger value="brain" className="px-2"><Brain size={13} aria-hidden="true" />影伴档案</TabsTrigger>
            <TabsTrigger value="activity" className="px-2"><Activity size={13} aria-hidden="true" />动态队列</TabsTrigger>
            <TabsTrigger value="attention" className="px-2">
              <ShieldAlert size={13} aria-hidden="true" />待确认
              {attentionItems.length > 0 ? (
                <span className="m2-tabular inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--m2-warn)] px-1 text-[10px] font-semibold text-[var(--m2-accent-ink)]">{attentionItems.length}</span>
              ) : null}
            </TabsTrigger>
          </TabsList>
        </div>

        <div data-vaul-no-drag className="min-h-0 flex-1 overflow-y-auto px-5 pb-6">
          <TabsContent value="brain" className="m-0 flex flex-col gap-5">
            <div className="grid grid-cols-2 gap-2.5">
              {passportCards.map(({ path, title, subtitle, icon: Icon, bg }) => {
                const file = files.find((item) => item.path === path);
                return (
                  <button key={path} type="button" disabled={!file} onClick={() => openFile(path)}
                    className="flex min-h-28 min-w-0 cursor-pointer flex-col justify-between gap-3 rounded-2xl p-3.5 text-left transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-60"
                    style={{ background: bg }}>
                    <span className="flex items-start justify-between gap-1 text-sm font-semibold text-[var(--m2-passport-ink)]">
                      {title}<Icon size={14} className="shrink-0 text-[var(--m2-passport-ink-2)]" aria-hidden="true" />
                    </span>
                    <span>
                      <span className="block text-xs leading-snug text-[var(--m2-passport-ink-2)]">{subtitle}</span>
                      <span className="mt-1.5 block font-mono text-[10px] text-[var(--m2-passport-ink-3)]">{path}{file ? ` · ${formatStamp(file.updatedAt)}` : ""}</span>
                    </span>
                  </button>
                );
              })}
            </div>
            {!isDemo && needsFiles ? (
              <div role="status" className="flex items-center justify-between gap-2 text-xs text-[var(--m2-ink-3)]">
                {loadError || "正在读取工作区…"}
                {loadError ? <Button variant="ghost" size="sm" onClick={() => setLoadRetry((n) => n + 1)}>重试</Button> : null}
              </div>
            ) : null}
            <WorkspaceMemoriesFolder files={files.filter((f) => f.kind === "memory")} onOpen={openFile}
              canCreate={!isDemo && !needsFiles} onCreate={() => setOverlay({ kind: "create" })} />
            <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-[var(--m2-rule-subtle)] pt-2">
              <Button variant="ghost" size="sm" onClick={() => setOverlay({ kind: "import" })}>导入外部记忆…</Button>
              {onRequestClearHistory ? (
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => setOverlay({ kind: "clear" })}>清空聊天记录…</Button>
              ) : null}
            </div>
          </TabsContent>

          <TabsContent value="activity" className="m-0">
            <div className="flex flex-col gap-3">
              <div className="rounded-[16px] bg-[var(--m2-paper-2)]/70 px-4 py-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-[var(--m2-ink)]">后台找片与转存队列</span>
                  <span className="m2-tabular rounded-full bg-[var(--m2-paper-3)] px-2 py-0.5 text-[11px] text-[var(--m2-ink-2)]">
                    {activeQueueCount > 0 ? `${activeQueueCount} 项进行中` : "空闲"}
                  </span>
                </div>
                <p className="m-0 mt-1 text-[11px] leading-relaxed text-[var(--m2-ink-3)]">
                  {activeQueueCount > 0
                    ? "影伴正在后台同步片源并匹配字幕，完成后会自动更新你的片库。"
                    : "目前没有排队中的下载任务，随时可以让我找新片或巡检旧片源。"}
                </p>
              </div>

              <div className="px-1 text-[11px] font-semibold text-[var(--m2-ink-3)]">近期入库与巡检动态</div>
              {recaps.length === 0 ? (
                <div className="rounded-[16px] bg-[var(--m2-paper-2)]/40 px-4 py-6 text-center text-xs text-[var(--m2-ink-3)]">
                  近期暂无新的巡检或入库动态。
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {recaps.map((recap) => {
                    const thumb = tmdbImageUrl(recap.posterPath, "w342");
                    const isIssue = recap.kind === "transfer_failed" || recap.kind === "no_coverage";
                    return (
                      <div
                        key={recap.id}
                        className="flex flex-col gap-2.5 rounded-[16px] bg-[var(--m2-paper-2)]/65 p-3 text-xs"
                      >
                        <div className="flex items-center gap-3">
                          {thumb ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={thumb}
                              alt={recap.title}
                              className="h-11 w-8 shrink-0 rounded-[5px] bg-[var(--m2-paper-3)] object-cover"
                            />
                          ) : (
                            <div className="flex h-11 w-8 shrink-0 items-center justify-center rounded-[5px] bg-[var(--m2-paper-3)] text-[var(--m2-ink-3)]">
                              <Film size={13} aria-hidden="true" />
                            </div>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium text-[var(--m2-ink)]">{recap.title}</div>
                            <div className="mt-0.5 line-clamp-2 text-[11px] text-[var(--m2-ink-3)]">{recap.subtitle}</div>
                          </div>
                        </div>
                        <div className="flex items-center justify-end gap-1.5">
                          {isIssue ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={busy}
                              onClick={() => {
                                onOpenChange(false);
                                onSubmitPrompt(`《${recap.title}》上次没有收齐，帮我看看原因并换一个更稳的片源`);
                              }}
                            >
                              让影伴换源
                            </Button>
                          ) : null}
                          {recap.tmdbId ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                if (isDesktop === false) onOpenChange(false);
                                onOpenMedia({
                                  tmdbId: recap.tmdbId!,
                                  ...(recap.mediaType ? { mediaType: recap.mediaType } : {}),
                                });
                              }}
                            >
                              查看影片
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </TabsContent>

          <TabsContent value="attention" className="m-0">
            <div className="flex flex-col gap-2.5">
              {attentionItems.length === 0 ? (
                <div className="rounded-[16px] bg-[var(--m2-paper-2)]/40 px-4 py-8 text-center text-xs text-[var(--m2-ink-3)]">
                  网盘和后台任务一切正常，当前没有待你拍板的异常事项。
                </div>
              ) : (
                attentionItems.map((item) => {
                  const runId = item.workflowRunId?.trim() || "";
                  const isRetrying = Boolean(runId && retryingRunIds[runId]);
                  const isRetried = Boolean(retriedItemIds[item.id]);
                  const foreignHref =
                    item.actionHref ||
                    (runId ? `/foreign-work/${encodeURIComponent(runId)}` : null);

                  return (
                    <div
                      key={item.id}
                      className="flex flex-col gap-2.5 rounded-[16px] bg-[var(--m2-paper-2)]/75 p-3.5 text-xs"
                    >
                      <div className="flex items-start gap-2.5">
                        <AlertTriangle size={14} className="mt-0.5 shrink-0 text-[var(--m2-warn)]" aria-hidden="true" />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-[var(--m2-ink)]">{item.title}</div>
                          <div className="mt-0.5 leading-relaxed text-[var(--m2-ink-3)]">{item.detail}</div>
                        </div>
                      </div>

                      {item.kind === "drive_frozen" ? (
                        <div className="flex items-center gap-2">
                          <Link
                            href={item.actionHref || "/settings?tab=drives"}
                            onClick={() => {
                              if (isDesktop === false) onOpenChange(false);
                            }}
                            className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--m2-accent)] px-3 text-xs font-medium text-[var(--m2-accent-ink)] transition-opacity hover:opacity-90"
                          >
                            {item.actionLabel || "去重新绑定"}
                            <ExternalLink size={12} aria-hidden="true" />
                          </Link>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onClick={() => {
                              onOpenChange(false);
                              onSubmitPrompt(item.suggestedPrompt);
                            }}
                          >
                            交给影伴诊断
                          </Button>
                        </div>
                      ) : item.kind === "retriable_failed_run" && runId ? (
                        <div className="flex items-center gap-2">
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={isRetrying || isRetried}
                            className="flex-1 justify-center"
                            onClick={() => void handleRetryFailedRun(item)}
                          >
                            {isRetrying ? (
                              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                            ) : isRetried ? (
                              <Check size={13} aria-hidden="true" />
                            ) : (
                              <RefreshCw size={13} aria-hidden="true" />
                            )}
                            {isRetried ? "已重新入队" : item.actionLabel || "重试"}
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onClick={() => {
                              onOpenChange(false);
                              onSubmitPrompt(item.suggestedPrompt);
                            }}
                          >
                            让影伴换源
                          </Button>
                        </div>
                      ) : item.kind === "foreign_work_detected" && foreignHref ? (
                        <div className="flex items-center gap-2">
                          <Link
                            href={foreignHref}
                            onClick={() => {
                              if (isDesktop === false) onOpenChange(false);
                            }}
                            className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--m2-accent)] px-3 text-xs font-medium text-[var(--m2-accent-ink)] transition-opacity hover:opacity-90"
                          >
                            {item.actionLabel || "去核查处理"}
                            <ExternalLink size={12} aria-hidden="true" />
                          </Link>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onClick={() => {
                              onOpenChange(false);
                              onSubmitPrompt(item.suggestedPrompt);
                            }}
                          >
                            交给影伴诊断
                          </Button>
                        </div>
                      ) : (
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={busy}
                          className="h-9 w-full justify-center"
                          onClick={() => {
                            onOpenChange(false);
                            onSubmitPrompt(item.suggestedPrompt);
                          }}
                        >
                          让影伴换源
                        </Button>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );

  return (
    <>
      {/* Desktop Collapsible Right Inspector (`352px`) — mounted ONLY on `>= 1024px` with tactile spring */}
      <AnimatePresence initial={false}>
        {isDesktop === true && open ? (
          <motion.aside
            key="cue-desktop-inspector"
            initial={{ opacity: 0, x: 24 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 24 }}
            transition={{ type: "spring", stiffness: 360, damping: 32, mass: 0.8 }}
            aria-label="影伴状态与档案面板"
            className="flex h-full w-[352px] shrink-0 flex-col border-l border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]/60"
          >
            {inspectorBody}
          </motion.aside>
        ) : null}
      </AnimatePresence>

      {isDesktop === false && open && !overlay ? (
        <Drawer open onOpenChange={onOpenChange} noBodyStyles>
          <DrawerContent className="h-[82dvh] max-h-[82dvh] p-0">
            <DrawerTitle className="sr-only">影伴工作区</DrawerTitle>
            <DrawerDescription className="sr-only">查看动态队列、待确认事项和 Markdown 档案。</DrawerDescription>
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{inspectorBody}</div>
          </DrawerContent>
        </Drawer>
      ) : null}

      {open && overlay?.kind === "file" ? (
        activeFile ? (
          <WorkspaceFileEditorModal key={activeFile.path} file={activeFile} isDemo={isDemo}
            onRefresh={refreshFiles} onClose={closeOverlay} onOpenPath={openFile} onToast={onToast} />
        ) : (
          <MarkdownModal title="找不到文件" path={overlay.path} description="这份档案可能已被删除，或工作区尚未读取成功。" onClose={closeOverlay} />
        )
      ) : null}
      {open && overlay?.kind === "create" ? (
        <CreateWorkspaceFileModal onRefresh={refreshFiles} onClose={closeOverlay} onCreated={openFile} />
      ) : null}
      {open && overlay?.kind === "import" ? (
        <ImportMemoryModal isDemo={isDemo} onRefresh={refreshFiles} onClose={closeOverlay} onImported={() => openFile("MEMORY.md")} onToast={onToast} />
      ) : null}
      {open && overlay?.kind === "clear" && onRequestClearHistory ? (
        <ClearHistoryModal onConfirm={onRequestClearHistory} onClose={closeOverlay} />
      ) : null}
    </>
  );
}
export { CueCompanionInspector as MuseCompanionInspector };

function WorkspaceMemoriesFolder({ files, canCreate, onCreate, onOpen }: {
  files: FileRecord[];
  canCreate: boolean;
  onCreate: () => void;
  onOpen: (path: string) => void;
}) {
  return (
    <section aria-label="专题记忆">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h3 className="flex flex-wrap items-baseline gap-x-2 text-sm font-semibold text-[var(--m2-ink)]">
          专题记忆<code className="text-[11px] font-normal text-[var(--m2-ink-3)]">memories/</code>
        </h3>
        <Button variant="ghost" size="sm" disabled={!canCreate} onClick={onCreate} aria-label="新建专题记忆文件">
          <Plus size={13} aria-hidden="true" />新建
        </Button>
      </div>
      {files.length > 0 ? (
        <ul className="divide-y divide-[var(--m2-rule-subtle)]">
          {files.map((file) => (
            <li key={file.path}>
              <button type="button" onClick={() => onOpen(file.path)} className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2 py-2.5 text-left hover:bg-[var(--m2-paper-2)]">
                <FileText size={15} className="shrink-0 text-[var(--m2-ink-2)]" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-[13px] font-medium text-[var(--m2-ink)]">
                    <span className="truncate">{file.title}</span>
                    {file.locked ? <Lock size={12} role="img" aria-label="已锁定" className="shrink-0 text-[var(--m2-ink-3)]" /> : null}
                  </span>
                  {file.subtitle ? <span className="block truncate text-xs text-[var(--m2-ink-2)]" title={file.subtitle}>{file.subtitle}</span> : null}
                  <span className="block truncate font-mono text-[10px] text-[var(--m2-ink-3)]" title={file.path}>
                    {file.path}{file.updatedAt ? ` · ${formatStamp(file.updatedAt)}` : ""}
                  </span>
                </span>
                <ChevronRight size={13} className="shrink-0 text-[var(--m2-ink-3)]" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs leading-relaxed text-[var(--m2-ink-3)]">
          导演审美、家庭场景、待看片单与私人推荐规矩会由影伴拆分为独立 .md 存档，并在 MEMORY.md 自动维护索引。
        </p>
      )}
    </section>
  );
}

function MarkdownModal({ title, path, description, headingAction, compact, busy, onClose, children }: {
  title: string;
  path?: string;
  description: string;
  headingAction?: ReactNode;
  compact?: boolean;
  busy?: boolean;
  onClose: () => void;
  children?: ReactNode;
}) {
  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent className={`flex flex-col p-0 max-md:w-full ${compact ? "w-[min(460px,calc(100vw-24px))]" : "w-[min(680px,calc(100vw-24px))]"}`}>
        <div className="shrink-0 border-b border-[var(--m2-rule-subtle)] px-5 py-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <DialogTitle className="break-words text-base font-semibold text-[var(--m2-ink)]">{title}</DialogTitle>
              {path ? <code className="mt-1 inline-block max-w-full break-all rounded-full bg-[var(--m2-paper-2)] px-2 py-0.5 text-[11px] text-[var(--m2-ink-2)]">{path}</code> : null}
            </div>
            <div className="flex shrink-0 gap-1">
              {headingAction}
              <Button type="button" variant="ghost" size="sm" disabled={busy} aria-label="关闭" onClick={onClose}>
                <X size={16} aria-hidden="true" />
              </Button>
            </div>
          </div>
          <DialogDescription className="mt-2 text-xs leading-relaxed text-[var(--m2-ink-2)]">{description}</DialogDescription>
        </div>
        {children}
      </DialogContent>
    </Dialog>
  );
}

function useDialogTask() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const run = async (action: () => Promise<void>) => {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error && !(err instanceof TypeError) ? err.message : "请求失败，请检查网络后重试。");
    } finally {
      setPending(false);
    }
  };
  return { pending, error, clearError: () => setError(""), run };
}

function DialogError({ message }: { message: string }) {
  return message ? <p role="alert" className="my-2 text-xs leading-relaxed text-[var(--m2-danger)]">{message}</p> : null;
}

function TextField({ label, value, maxLength, required = true, onChange }: {
  label: string;
  value: string;
  maxLength: number;
  required?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label className="block text-xs font-medium text-[var(--m2-ink-2)]">
      {label}
      <input required={required} value={value} maxLength={maxLength} onChange={(e) => onChange(e.target.value)} className={`mt-1 ${FIELD_CLASS}`} />
    </label>
  );
}

function MarkdownField({ value, onChange, maxChars }: { value: string; onChange: (value: string) => void; maxChars: number }) {
  return (
    <label className="block text-xs font-medium text-[var(--m2-ink-2)]">
      Markdown 正文
      <textarea aria-label="Markdown 正文" value={value} onChange={(e) => onChange(e.target.value)} maxLength={maxChars} rows={9}
        className={`mt-1 min-h-36 resize-y font-mono leading-relaxed ${FIELD_CLASS}`} />
      <span className="m2-tabular block text-right text-[var(--m2-ink-3)]">{value.length} / {maxChars}</span>
    </label>
  );
}

type EditMode = "read" | "edit";
type Draft = { content: string; title: string; subtitle: string };

function MarkdownEditor({ title, subtitle, path, content, maxChars, description, version, editable = true,
  hasMetadata, initialMode = "read", onSave, onRemove, removalLabel, headingAction, onClose, onOpenPath, onRefreshVersion, syncError,
}: {
  title: string;
  subtitle: string;
  path: string;
  content: string;
  maxChars: number;
  description: string;
  version?: string;
  editable?: boolean;
  hasMetadata?: boolean;
  initialMode?: EditMode;
  onSave: (draft: Draft, version?: string) => Promise<void>;
  onRemove?: (() => Promise<void>) | undefined;
  removalLabel?: string;
  headingAction?: (disabled: boolean, run: ReturnType<typeof useDialogTask>["run"]) => ReactNode;
  onClose: () => void;
  onOpenPath?: ((path: string) => void) | undefined;
  onRefreshVersion?: (() => Promise<void>) | undefined;
  syncError?: string;
}) {
  const [mode, setMode] = useState<EditMode>(initialMode);
  const [draft, setDraft] = useState<Draft>({ content, title, subtitle });
  const [draftVersion, setDraftVersion] = useState(version);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const task = useDialogTask();
  const isEdit = mode === "edit";
  const dirty = isEdit && (draft.content !== content || draft.title !== title || draft.subtitle !== subtitle);
  const stale = isEdit && version !== draftVersion;
  const disabled = task.pending || Boolean(syncError);
  const updateDraft = (update: Partial<Draft>) => setDraft((prev) => ({ ...prev, ...update }));
  const resetDraft = () => {
    setDraft({ content, title, subtitle });
    setDraftVersion(version);
  };
  const changeMode = (next: EditMode) => {
    if (disabled) return;
    task.clearError();
    setConfirmRemove(false);
    if (next === "edit" && draftVersion !== version) {
      resetDraft();
    }
    setMode(next);
  };

  return (
    <MarkdownModal title={title} path={path} description={description} busy={task.pending} onClose={onClose}
      headingAction={headingAction?.(disabled || dirty, task.run)}>
      <Tabs value={mode} onValueChange={(value) => changeMode(value as EditMode)} className="flex min-h-0 flex-col">
        <div className="shrink-0 px-5 pt-3">
          <TabsList aria-label="档案阅读与编辑">
            <TabsTrigger value="read" disabled={disabled}>阅读</TabsTrigger>
            <TabsTrigger value="edit" disabled={disabled || !editable}>编辑</TabsTrigger>
          </TabsList>
          <DialogError message={syncError || (stale ? FILE_ERRORS.stale_token! : task.error)} />
          {onRefreshVersion ? (
            <Button variant="secondary" size="sm" disabled={task.pending} onClick={() => void task.run(async () => {
              await onRefreshVersion();
              setMode("read");
            })}>重新读取</Button>
          ) : null}
        </div>
        <TabsContent value="read" className="m-0 min-h-0 overflow-y-auto px-5 py-4">
          {content.trim() ? <CueMarkdown disabled={disabled} onOpenWorkspacePath={onOpenPath}>{content}</CueMarkdown> : <p className="text-sm text-[var(--m2-ink-3)]">这份档案还没有正文。</p>}
        </TabsContent>
        <TabsContent value="edit" className="m-0 min-h-0 flex-1">
          <form className="flex h-full min-h-0 flex-col" onSubmit={(e) => {
            e.preventDefault();
            if (!editable || disabled || stale || confirmRemove || !draft.content.trim() || (hasMetadata && !draft.title.trim())) return;
            void task.run(async () => {
              await onSave(draft, draftVersion);
              setMode("read");
            });
          }}>
            <div className="min-h-0 space-y-3 overflow-y-auto px-5 py-4">
              <fieldset disabled={!editable || disabled} className="min-w-0 space-y-3">
                {hasMetadata ? (
                  <>
                    <TextField label="标题" value={draft.title} maxLength={80} onChange={(next) => updateDraft({ title: next })} />
                    <TextField label="一句话触发说明" required={false} value={draft.subtitle} maxLength={100} onChange={(next) => updateDraft({ subtitle: next })} />
                  </>
                ) : null}
                <MarkdownField value={draft.content} onChange={(next) => updateDraft({ content: next })} maxChars={maxChars} />
              </fieldset>
              {!editable ? <p className="text-xs text-[var(--m2-ink-3)]">文件已锁定，请先解锁。</p> : null}
            </div>
            <div className={ACTIONS_CLASS}>
              {onRemove ? (
                <Button type="button" variant="ghost" size="sm" disabled={disabled || !editable || stale}
                  className="mr-auto text-[var(--m2-danger)]" onClick={() => {
                    if (!confirmRemove) setConfirmRemove(true);
                    else void task.run(async () => {
                      await onRemove();
                      setMode("read");
                      setConfirmRemove(false);
                    });
                  }}>{confirmRemove ? `确认${removalLabel}` : removalLabel}</Button>
              ) : null}
              <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => {
                if (confirmRemove) setConfirmRemove(false);
                else {
                  resetDraft();
                  changeMode("read");
                }
              }}>取消</Button>
              {!confirmRemove ? (
                <Button type="submit" variant="primary" size="sm" disabled={disabled || !editable || stale || !draft.content.trim() || (hasMetadata && !draft.title.trim())}>保存更改</Button>
              ) : null}
            </div>
          </form>
        </TabsContent>
      </Tabs>
    </MarkdownModal>
  );
}

function aboutWorkspaceFile(file: FileRecord) {
  if (file.path === "SOUL.md") return "常驻核心档案，决定影伴的说话语气与审美立场。默认仅在你明确要求时修改。";
  if (file.path === "MEMORY.md") return "常驻记忆索引表，维护核心避雷、选源免打扰规则与 memories/*.md 专题目录。点下方链接可直接跳至对应专题。";
  return "按需查阅的专题记忆文件，平时不占用对话上下文，锁定后影伴不会自动改写。";
}

type RefreshFiles = () => Promise<FileRecord[]>;

function WorkspaceFileEditorModal({ file, isDemo, onRefresh, onClose, onOpenPath, onToast }: {
  file: FileRecord;
  isDemo: boolean;
  onRefresh: RefreshFiles;
  onClose: () => void;
  onOpenPath: (path: string) => void;
  onToast: (message: string) => void;
}) {
  const [needsSync, setNeedsSync] = useState(false);
  const refreshVersion = async () => {
    const files = await onRefresh();
    setNeedsSync(false);
    if (!files.some((entry) => entry.path === file.path)) onClose();
  };
  const mutate = async (url: string, init: RequestInit, message: string) => {
    try {
      await requestJson(url, init);
    } catch (error) {
      if (error instanceof Error && error.message === FILE_ERRORS.stale_token) await onRefresh().catch(() => undefined);
      throw error;
    }
    try {
      await refreshVersion();
      onToast(message);
    } catch {
      setNeedsSync(true);
    }
  };
  const readonly = isDemo || !file.readToken;
  const canRemove = !readonly && (file.resettable || file.deletable);
  return (
    <MarkdownEditor title={file.title} subtitle={file.subtitle} path={file.path} content={file.content} maxChars={file.maxChars}
      description={`关于此文件 · ${aboutWorkspaceFile(file)}`} version={file.readToken}
      editable={!readonly && !file.locked} hasMetadata={file.kind !== "root"}
      syncError={needsSync ? "更改已写入，但未能读取最新文件。请重新读取后再编辑。" : ""}
      onRefreshVersion={needsSync ? refreshVersion : undefined}
      onClose={onClose}
      onOpenPath={onOpenPath}
      onSave={(draft, readToken) => mutate(WORKSPACE_API, jsonRequest("PUT", {
        path: file.path, readToken, content: draft.content,
        ...(file.kind === "root" ? {} : { title: draft.title.trim(), subtitle: draft.subtitle.trim() }),
      }), `已保存「${file.title}」`)}
      onRemove={canRemove ? () => mutate(`${WORKSPACE_API}?path=${encodeURIComponent(file.path)}${file.readToken ? `&readToken=${encodeURIComponent(file.readToken)}` : ""}`, { method: "DELETE" },
        file.resettable ? "已恢复默认模板" : "已删除文件") : undefined}
      removalLabel={file.resettable ? "恢复默认" : "删除文件"}
      headingAction={(disabled, run) => file.kind === "memory" ? (
        <Button type="button" variant="ghost" size="sm" disabled={disabled || readonly} aria-label={file.locked ? "解锁记忆" : "锁定记忆"}
          onClick={() => void run(() => mutate(WORKSPACE_API, jsonRequest("PUT", { path: file.path, readToken: file.readToken, locked: !file.locked }), file.locked ? "已解锁记忆" : "已锁定记忆"))}>
          {file.locked ? <Lock size={15} aria-hidden="true" /> : <Unlock size={15} aria-hidden="true" />}
        </Button>
      ) : null} />
  );
}

function CreateWorkspaceFileModal({ onRefresh, onClose, onCreated }: {
  onRefresh: RefreshFiles;
  onClose: () => void;
  onCreated: (path: string) => void;
}) {
  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [bodyOverride, setBodyOverride] = useState<string | null>(null);
  const [createdPath, setCreatedPath] = useState<string | null>(null);
  const task = useDialogTask();
  const maxChars = 6000;
  const content = bodyOverride ?? (title.trim() ? `# ${title.trim()}\n\n` : "");
  const path = `memories/${slug}.md`;
  const slugValid = FILE_SLUG.test(slug);
  const canCreate = slugValid && Boolean(title.trim() && subtitle.trim() && content.trim()) && content.length <= maxChars;
  return (
    <MarkdownModal title="新建专题记忆" path={slug ? path : "memories/"} busy={task.pending}
      description="用一句话写清这份专题记忆的摘要，系统会自动将其挂进 MEMORY.md 索引。" onClose={onClose}>
      <form className="flex min-h-0 flex-col" onSubmit={(e) => {
        e.preventDefault();
        if (!createdPath && !canCreate) return;
        void task.run(async () => {
          if (!createdPath) {
            await requestJson(WORKSPACE_API, jsonRequest("PUT", { path, op: "create", title: title.trim(), subtitle: subtitle.trim(), content }));
            setCreatedPath(path);
          }
          const files = await onRefresh().catch(() => { throw new Error("文件已新建，但未能读取工作区。请重新读取。"); });
          const savedPath = createdPath ?? path;
          if (!files.some((file) => file.path === savedPath)) throw new Error("工作区中已找不到新建的文件。");
          onCreated(savedPath);
        });
      }}>
        <div className="min-h-0 overflow-y-auto px-5 py-4">
          <fieldset disabled={task.pending || Boolean(createdPath)} className="min-w-0 space-y-3">
            <TextField label="文件名标识" value={slug} maxLength={48} onChange={(value) => {
              setSlug(value.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/^-+/, ""));
            }} />
            <p className="text-xs text-[var(--m2-ink-3)]">2–48 个小写字母、数字或连字符，以字母或数字开头。</p>
            <TextField label="标题" value={title} maxLength={80} onChange={setTitle} />
            <TextField label="一句话触发说明" value={subtitle} maxLength={100} onChange={setSubtitle} />
            <MarkdownField value={content} onChange={setBodyOverride} maxChars={maxChars} />
          </fieldset>
          <DialogError message={task.error} />
        </div>
        <div className={ACTIONS_CLASS}>
          <Button type="button" variant="ghost" size="sm" disabled={task.pending} onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" size="sm" disabled={task.pending || (!createdPath && !canCreate)}>{createdPath ? "重新读取" : "新建文件"}</Button>
        </div>
      </form>
    </MarkdownModal>
  );
}

function ImportMemoryModal({ isDemo, onRefresh, onClose, onImported, onToast }: {
  isDemo: boolean;
  onRefresh: RefreshFiles;
  onClose: () => void;
  onImported: () => void;
  onToast: (message: string) => void;
}) {
  const [rawText, setRawText] = useState("");
  const [imported, setImported] = useState(false);
  const task = useDialogTask();
  return (
    <MarkdownModal compact title="导入外部记忆" description="把这段提示词发给另一个助手，再将整理结果粘贴到这里。" busy={task.pending} onClose={onClose}>
      <form className="flex min-h-0 flex-col" onSubmit={(e) => {
        e.preventDefault();
        if (isDemo || rawText.trim().length < 2) return;
        void task.run(async () => {
          if (!imported) {
            await requestJson("/api/cue/memories/consolidate", jsonRequest("POST", { mode: "import", rawText: rawText.trim() }));
            setImported(true);
          }
          await onRefresh().catch(() => { throw new Error("记忆已导入，但未能读取工作区。请重新读取。"); });
          onToast("已整理进记忆索引");
          onImported();
        });
      }}>
        <div className="min-h-0 space-y-3 overflow-y-auto px-5 py-4">
          <div className="rounded-xl bg-[var(--m2-paper-2)] p-3 text-xs leading-relaxed text-[var(--m2-ink-2)]">
            <p className="whitespace-pre-wrap">{CUE_MEMORY_IMPORT_PROMPT}</p>
            <Button type="button" variant="ghost" size="sm" className="mt-2" onClick={() => void task.run(async () => {
              if (!navigator.clipboard?.writeText) {
                throw new Error("当前浏览器环境不支持自动复制，请手动选中上方提示词复制。");
              }
              await navigator.clipboard.writeText(CUE_MEMORY_IMPORT_PROMPT);
              onToast("已复制提示词");
            })}><Copy size={13} aria-hidden="true" />复制提示词</Button>
          </div>
          <label className="block text-xs font-medium text-[var(--m2-ink-2)]">
            粘贴整理结果
            <textarea rows={5} maxLength={6000} value={rawText} onChange={(e) => setRawText(e.target.value)}
              disabled={isDemo || imported || task.pending} className={`mt-1 resize-y ${FIELD_CLASS}`} />
          </label>
          {isDemo ? <p className="text-xs text-[var(--m2-ink-3)]">演示工作区为只读。</p> : null}
          <DialogError message={task.error} />
        </div>
        <div className={ACTIONS_CLASS}>
          <Button type="submit" variant="primary" size="sm" disabled={isDemo || task.pending || rawText.trim().length < 2}>{imported ? "重新读取" : "导入记忆"}</Button>
        </div>
      </form>
    </MarkdownModal>
  );
}

function ClearHistoryModal({ onConfirm, onClose }: {
  onConfirm: (keepMemories: boolean) => Promise<void> | void;
  onClose: () => void;
}) {
  const [keepMemories, setKeepMemories] = useState(true);
  const task = useDialogTask();
  return (
    <MarkdownModal compact title="清空聊天记录" description="当前聊天和已归档的对话都会永久删除，无法撤销。只想换个话题时，请用「新话题」。" busy={task.pending} onClose={onClose}>
      <div className="min-h-0 overflow-y-auto px-5 py-4 text-sm text-[var(--m2-ink-2)]">
        <label className="flex cursor-pointer items-start gap-2.5">
          <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--m2-accent)]" checked={keepMemories} disabled={task.pending}
            onChange={(e) => setKeepMemories(e.target.checked)} />
          保留全部 .md 记忆档案（推荐）
        </label>
        {!keepMemories ? <p className="mt-2 text-xs leading-relaxed">也会重置记忆索引并删除专题记忆；性格档案不会删除。</p> : null}
        <DialogError message={task.error} />
      </div>
      <div className={ACTIONS_CLASS}>
        <Button variant="ghost" size="sm" disabled={task.pending} onClick={onClose}>取消</Button>
        <Button variant="secondary" size="sm" className="text-[var(--m2-danger)]" disabled={task.pending}
          onClick={() => void task.run(async () => { await onConfirm(keepMemories); onClose(); })}>确认清空</Button>
      </div>
    </MarkdownModal>
  );
}

/** Feed preferences still use the legacy brain endpoint. Only the editor shell is shared. */
export function BrainDocEditorModal({ doc, isDemo, onClose, onSaved, onToast, initialMode = "read" }: {
  doc: CueBrainDocRecord;
  isDemo: boolean;
  onClose: () => void;
  onSaved: (updated: CueBrainDocRecord) => void;
  onToast: (msg: string) => void;
  initialMode?: EditMode;
}) {
  return (
    <MarkdownEditor key={doc.id} title={doc.title} subtitle={doc.subtitle} path={doc.filename} content={doc.content}
      maxChars={doc.id === "soul" ? MAX_CUE_BRAIN_DOC_CHARS : 6000} initialMode={initialMode} description={doc.subtitle} onClose={onClose}
      onSave={async ({ content }) => {
        const cleaned = content.trim();
        const updated = isDemo
          ? { ...doc, content: cleaned, isCustomized: true, updatedAt: new Date().toISOString() }
          : (await requestJson<{ doc: CueBrainDocRecord }>("/api/cue/brain", jsonRequest("PUT", { docId: doc.id, content: cleaned }))).doc;
        if (!updated) throw new Error("保存档案失败，请重试。");
        onSaved(updated);
        onToast(isDemo ? `演示模式已临时保存「${doc.title}」` : `已保存「${doc.title}」`);
      }}
      removalLabel="恢复默认"
      onRemove={!isDemo && doc.isCustomized ? async () => {
        const { doc: updated } = await requestJson<{ doc: CueBrainDocRecord }>(`/api/cue/brain?doc=${encodeURIComponent(doc.id)}`, { method: "DELETE" });
        if (!updated) throw new Error("恢复默认失败，请重试。");
        onSaved(updated);
        onToast("已恢复默认模板");
      } : undefined} />
  );
}
