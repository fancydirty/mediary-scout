"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AnimatePresence, motion } from "motion/react";
import {
  Activity,
  AlertTriangle,
  Bell,
  BookOpen,
  Brain,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  FileText,
  Film,
  Heart,
  Loader2,
  Lock,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Unlock,
  Upload,
  User,
  Wand2,
  X,
} from "lucide-react";
import type { UserMemoryRecord } from "@media-track/workflow";
import {
  SELECTION_PREFERENCE_MAX_LENGTH,
  SELECTION_PREFERENCE_PRESETS,
} from "@media-track/workflow/selection-preference";
import type { CueAttentionItem, CueRecapItem } from "../../app/api/cue/history/route";
import {
  CUE_MEMORY_IMPORT_PROMPT,
  MAX_CUE_SKILL_CHARS,
  type CueBrainDocId,
  type CueBrainDocRecord,
  type CueSkillRecord,
} from "../../lib/cue/shared";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { useIsDesktop } from "../../lib/use-is-desktop";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "../ui/drawer";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { CueMarkdown } from "./cue-markdown";

export type CompanionInspectorTab = "activity" | "attention" | "brain";

const CATEGORY_OPTIONS = [
  { prefix: "taste", label: "口味偏好" },
  { prefix: "avoid", label: "明确避雷" },
  { prefix: "language", label: "语言字幕" },
  { prefix: "device", label: "播放设备" },
] as const;

function categoryLabelFromKey(key: string): string {
  const prefix = key.split(":")[0]?.toLowerCase() ?? "";
  if (prefix === "taste") return "口味";
  if (prefix === "avoid") return "避雷";
  if (prefix === "language") return "语言字幕";
  if (prefix === "device") return "设备";
  return "偏好";
}

function formatStamp(iso: string | null): string {
  if (!iso) return "默认模板";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "已自定义";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const yy = String(d.getFullYear()).slice(-2);
  return `${mm}.${dd}.${yy}`;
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
  memories: UserMemoryRecord[];
  brainDocs: CueBrainDocRecord[];
  skills?: CueSkillRecord[] | undefined;
  isDemo: boolean;
  busy: boolean;
  onMemoriesChange: (next: UserMemoryRecord[]) => void;
  onBrainDocsChange: (next: CueBrainDocRecord[]) => void;
  onSkillsChange?: ((next: CueSkillRecord[]) => void) | undefined;
  onAttentionItemRetried?: ((itemId: string) => void) | undefined;
  onSubmitPrompt: (prompt: string) => void;
  onOpenMedia: (target: { tmdbId: number; mediaType?: "movie" | "tv" | "anime" }) => void;
  onToast: (msg: string) => void;
}
export type MuseCompanionInspectorProps = CueCompanionInspectorProps;

export function CueCompanionInspector(props: CueCompanionInspectorProps) {
  const {
    open,
    onOpenChange,
    activeTab,
    onTabChange,
    livePresence,
    activeQueueCount,
    recaps,
    attentionItems,
    memories,
    brainDocs,
    skills = [],
    isDemo,
    busy,
    onMemoriesChange,
    onBrainDocsChange,
    onSkillsChange,
    onAttentionItemRetried,
    onSubmitPrompt,
    onOpenMedia,
    onToast,
  } = props;

  const [editingDoc, setEditingDoc] = useState<CueBrainDocRecord | null>(null);
  const [editingSkill, setEditingSkill] = useState<CueSkillRecord | null>(null);
  const [memorySheetOpen, setMemorySheetOpen] = useState(false);
  const [prefsModalOpen, setPrefsModalOpen] = useState(false);
  const [retryingRunIds, setRetryingRunIds] = useState<Record<string, boolean>>({});
  const [retriedItemIds, setRetriedItemIds] = useState<Record<string, boolean>>({});
  const isDesktop = useIsDesktop(1024);

  useEffect(() => {
    if (!open || isDemo || skills.length > 0 || !onSkillsChange) return;
    const ctrl = new AbortController();
    void (async () => {
      try {
        const res = await fetch("/api/cue/skills", {
          cache: "no-store",
          signal: ctrl.signal,
        });
        const data = (await res.json().catch(() => ({}))) as { skills?: CueSkillRecord[] };
        if (!ctrl.signal.aborted && res.ok && Array.isArray(data.skills) && data.skills.length > 0) {
          onSkillsChange(data.skills);
        }
      } catch {
        // best-effort fallback when SSR already supplied skills
      }
    })();
    return () => ctrl.abort();
  }, [open, isDemo, skills.length, onSkillsChange]);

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
        onToast("该任务已处理或不支持直接重试，可让影伴换源");
      }
    } catch {
      onToast("重试请求失败，请检查网络连接");
    } finally {
      setRetryingRunIds((prev) => ({ ...prev, [runId]: false }));
    }
  };

  const soulDoc = brainDocs.find((d) => d.id === "soul") ?? null;
  const secondaryDocs = brainDocs.filter((d) => d.id !== "soul");

  const inspectorBody = (
    <div className="flex h-full flex-col">
      {/* Companion Identity Header */}
      <div className="flex shrink-0 items-center justify-between gap-3 px-5 pt-4 pb-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[radial-gradient(circle_at_30%_25%,var(--m2-accent),var(--m2-paper-3)_78%)] shadow-[0_6px_18px_rgba(0,0,0,0.35)]">
            <Sparkles size={16} className="text-[var(--m2-accent-ink)]" aria-hidden="true" />
            <span
              className={`absolute -right-0.5 -bottom-0.5 h-3 w-3 rounded-full border-2 border-[var(--m2-paper-1)] ${
                livePresence.tone === "warn"
                  ? "bg-[var(--m2-warn)]"
                  : livePresence.tone === "accent"
                    ? "animate-pulse bg-[var(--m2-accent)]"
                    : "bg-[var(--m2-ok)]"
              }`}
              aria-hidden="true"
            />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-sm font-semibold text-[var(--m2-ink)]">影伴状态</span>
            </div>
            <p className="m-0 mt-0.5 truncate text-[11px] text-[var(--m2-ink-3)]">{livePresence.label}</p>
          </div>
        </div>

        <button
          type="button"
          aria-label="收起影伴面板"
          onClick={() => onOpenChange(false)}
          className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)] transition-colors hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
        >
          <X size={15} />
        </button>
      </div>

      {/* 3-Tab Companion Pill Switcher (Real Radix Tabs with WAI-ARIA arrow-key navigation) */}
      <Tabs
        value={activeTab}
        onValueChange={(next) => onTabChange(next as CompanionInspectorTab)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="shrink-0 px-5 pb-3">
          <TabsList className="grid w-full grid-cols-3 gap-1" aria-label="影伴面板切换">
            {(
              [
                { id: "brain" as const, label: "影伴档案", icon: Brain, count: memories.length },
                { id: "activity" as const, label: "动态队列", icon: Activity, count: activeQueueCount + recaps.length },
                { id: "attention" as const, label: "待确认", icon: ShieldAlert, count: attentionItems.length },
              ] as const
            ).map((tab) => {
              const Icon = tab.icon;
              return (
                <TabsTrigger key={tab.id} value={tab.id} className="px-2">
                  <Icon size={13} aria-hidden="true" />
                  <span className="truncate">{tab.label}</span>
                  {tab.id === "attention" && tab.count > 0 ? (
                    <span className="m2-tabular inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[var(--m2-warn)] px-1 text-[10px] font-semibold text-[var(--m2-accent-ink)]">
                      {tab.count}
                    </span>
                  ) : null}
                </TabsTrigger>
              );
            })}
          </TabsList>
        </div>

        {/* Scrollable Inspector Body */}
        <div data-vaul-no-drag className="min-h-0 flex-1 overflow-y-auto px-5 pb-6">
          <TabsContent value="brain" className="m-0">
            <div className="flex flex-col gap-4">
              {/* Collectible Companion Passport Cards: Soul & Memory */}
              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => soulDoc && setEditingDoc(soulDoc)}
                  className="group relative flex h-[138px] cursor-pointer flex-col justify-between overflow-hidden rounded-[22px] border border-[var(--m2-rule-subtle)] p-4 text-left shadow-[var(--m2-shadow-subtle)] transition-transform duration-150 hover:-translate-y-0.5"
                  style={{ background: "var(--m2-passport-soul-bg)" }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-[15px] font-semibold text-[var(--m2-passport-ink)]">影伴性格</span>
                    <Heart size={14} className="text-[var(--m2-passport-ink-2)] transition-transform group-hover:scale-110" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="truncate text-[11px] text-[var(--m2-passport-ink-2)]">审美立场与说话风格</div>
                    <div className="m2-tabular mt-1 truncate text-[10px] font-medium tracking-wider text-[var(--m2-passport-ink-3)] uppercase">
                      {formatStamp(soulDoc?.updatedAt ?? null)}
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setMemorySheetOpen(true)}
                  className="group relative flex h-[138px] cursor-pointer flex-col justify-between overflow-hidden rounded-[22px] border border-[var(--m2-rule-subtle)] p-4 text-left shadow-[var(--m2-shadow-subtle)] transition-transform duration-150 hover:-translate-y-0.5"
                  style={{ background: "var(--m2-passport-memory-bg)" }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-[15px] font-semibold text-[var(--m2-passport-ink)]">观影记忆</span>
                    <Brain size={14} className="text-[var(--m2-passport-ink-2)] transition-transform group-hover:scale-110" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="truncate text-[11px] text-[var(--m2-passport-ink-2)]">
                      已记住 {memories.length} 条偏好
                    </div>
                    <div className="m2-tabular mt-1 truncate text-[10px] font-medium tracking-wider text-[var(--m2-passport-ink-3)] uppercase">
                      {memories[0]?.updatedAt ? formatStamp(memories[0].updatedAt) : "等待积累"}
                    </div>
                  </div>
                </button>
              </div>

              {/* Secondary Companion Profile Rows + Living Umbrella Skills */}
              <div className="flex flex-col gap-1.5">
                <div className="px-1 text-[11px] font-semibold text-[var(--m2-ink-3)]">系统档案</div>
                {secondaryDocs.map((doc) => {
                  const Icon =
                    doc.id === "user" ? User : doc.id === "proactive" ? Bell : Monitor;
                  return (
                    <button
                      key={doc.id}
                      type="button"
                      onClick={() => setEditingDoc(doc)}
                      className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-[16px] bg-[var(--m2-paper-2)]/70 px-3.5 py-3 text-left transition-colors hover:bg-[var(--m2-paper-2)]"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-[var(--m2-paper-3)] text-[var(--m2-ink-2)]">
                          <Icon size={14} aria-hidden="true" />
                        </span>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[13px] font-medium text-[var(--m2-ink)]">
                              {doc.title}
                            </span>
                            {doc.isCustomized ? (
                              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--m2-accent)]" aria-label="已自定义" />
                            ) : null}
                          </div>
                          <div className="truncate text-[11px] text-[var(--m2-ink-3)]">
                            {doc.subtitle}
                          </div>
                        </div>
                      </div>
                      <ChevronRight size={14} className="shrink-0 text-[var(--m2-ink-3)]" aria-hidden="true" />
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => setPrefsModalOpen(true)}
                  className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-[16px] bg-[var(--m2-paper-2)]/70 px-3.5 py-3 text-left transition-colors hover:bg-[var(--m2-paper-2)]"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-[var(--m2-paper-3)] text-[var(--m2-ink-2)]">
                      <SlidersHorizontal size={14} aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-[var(--m2-ink)]">
                          选源与语言规则
                        </span>
                      </div>
                      <div className="truncate text-[11px] text-[var(--m2-ink-3)]">
                        离线也可直接查看或调整选源要求与偏好语言
                      </div>
                    </div>
                  </div>
                  <ChevronRight size={14} className="shrink-0 text-[var(--m2-ink-3)]" aria-hidden="true" />
                </button>

                {skills.length > 0 ? (
                  <div className="mt-2 flex flex-col gap-1.5">
                    <div className="px-1 text-[11px] font-semibold text-[var(--m2-ink-3)]">手艺书</div>
                    {skills.map((skill) => (
                      <button
                        key={skill.slug}
                        type="button"
                        onClick={() => setEditingSkill(skill)}
                        className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-[16px] bg-[var(--m2-paper-2)]/70 px-3.5 py-3 text-left transition-colors hover:bg-[var(--m2-paper-2)]"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-[var(--m2-paper-3)] text-[var(--m2-ink-2)]">
                            <BookOpen size={14} aria-hidden="true" />
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-[13px] font-medium text-[var(--m2-ink)]">
                                {skill.title}
                              </span>
                              {skill.locked ? (
                                <Lock
                                  size={11}
                                  className="shrink-0 text-[var(--m2-ink-3)]"
                                  aria-label="已锁定"
                                />
                              ) : skill.updatedAt ? (
                                <span
                                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--m2-accent)]"
                                  aria-label="已演进"
                                />
                              ) : null}
                            </div>
                            <div className="truncate text-[11px] text-[var(--m2-ink-3)]">
                              {skill.subtitle}
                            </div>
                          </div>
                        </div>
                        <ChevronRight size={14} className="shrink-0 text-[var(--m2-ink-3)]" aria-hidden="true" />
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              {/* Quick Memory Preview */}
              {memories.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between px-1">
                    <span className="text-[11px] font-semibold text-[var(--m2-ink-3)]">最近记住的偏好</span>
                    <button
                      type="button"
                      onClick={() => setMemorySheetOpen(true)}
                      className="cursor-pointer text-[11px] font-medium text-[var(--m2-accent-text)] hover:underline"
                    >
                      管理全部 ({memories.length})
                    </button>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {memories.slice(0, 4).map((mem) => (
                      <div
                        key={mem.key}
                        className="rounded-[12px] bg-[var(--m2-paper-2)]/55 px-3 py-2 text-xs leading-relaxed text-[var(--m2-ink-2)]"
                      >
                        <span className="mr-1.5 rounded-full bg-[var(--m2-paper-3)] px-1.5 py-0.5 text-[10px] text-[var(--m2-ink-3)]">
                          {categoryLabelFromKey(mem.key)}
                        </span>
                        {mem.content}
                      </div>
                    ))}
                  </div>
                </div>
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

      {/* Mobile & Tablet Real Swipe-To-Dismiss Drawer (`vaul`) — mounted ONLY on `< 1024px` */}
      {isDesktop === false ? (
        <Drawer
          open={open && !editingDoc && !editingSkill && !memorySheetOpen && !prefsModalOpen}
          onOpenChange={onOpenChange}
          noBodyStyles
        >
          <DrawerContent className="h-[82dvh] max-h-[82dvh] p-0">
            <DrawerTitle className="sr-only">影伴状态与档案</DrawerTitle>
            <DrawerDescription className="sr-only">
              查看影伴动态队列、待确认事项以及可编辑的性格、画像、边界、手艺书与记忆档案
            </DrawerDescription>
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{inspectorBody}</div>
          </DrawerContent>
        </Drawer>
      ) : null}

      {/* Clean Read/Edit Markdown Dossier Modal for SOUL / USER / PROACTIVE / TOOLS */}
      {editingDoc ? (
        <BrainDocEditorModal
          doc={editingDoc}
          isDemo={isDemo}
          onClose={() => setEditingDoc(null)}
          onSaved={(updated) => {
            onBrainDocsChange(brainDocs.map((d) => (d.id === updated.id ? updated : d)));
            setEditingDoc(updated);
          }}
          onToast={onToast}
        />
      ) : null}

      {/* Living Umbrella Skill Read/Edit + Lock Modal */}
      {editingSkill ? (
        <SkillEditorModal
          skill={editingSkill}
          isDemo={isDemo}
          onClose={() => setEditingSkill(null)}
          onSaved={(updated) => {
            onSkillsChange?.(skills.map((s) => (s.slug === updated.slug ? updated : s)));
            setEditingSkill(updated);
          }}
          onToast={onToast}
        />
      ) : null}

      {/* Upgraded MEMORY.md Dossier Sheet (Consolidate + Import + Transparent Edit) */}
      <MemoryDossierModal
        open={memorySheetOpen}
        onOpenChange={setMemorySheetOpen}
        memories={memories}
        isDemo={isDemo}
        onMemoriesChange={onMemoriesChange}
        onToast={onToast}
      />

      {/* Offline-Resilient Direct Standing Selection & Language Preferences Editor */}
      <SelectionPreferencesModal
        open={prefsModalOpen}
        onOpenChange={setPrefsModalOpen}
        isDemo={isDemo}
        onToast={onToast}
      />
    </>
  );
}
export { CueCompanionInspector as MuseCompanionInspector };

export function SkillEditorModal({
  skill,
  isDemo,
  onClose,
  onSaved,
  onToast,
  initialMode = "read",
}: {
  skill: CueSkillRecord;
  isDemo: boolean;
  onClose: () => void;
  onSaved: (updated: CueSkillRecord) => void;
  onToast: (msg: string) => void;
  initialMode?: "read" | "edit";
}) {
  const [mode, setMode] = useState<"read" | "edit">(skill.locked ? "read" : initialMode);
  const [editTab, setEditTab] = useState<"write" | "preview">("write");
  const [draft, setDraft] = useState(skill.content);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(skill.content);
    setMode(skill.locked ? "read" : initialMode);
    setEditTab("write");
  }, [skill.slug, initialMode, skill.locked]);

  useEffect(() => {
    if (mode === "read") {
      setDraft(skill.content);
    }
  }, [skill.content, mode]);

  const enterEditMode = () => {
    if (skill.locked) return;
    setDraft(skill.content);
    setEditTab("write");
    setMode("edit");
  };

  const handleCancelEdit = () => {
    setDraft(skill.content);
    setEditTab("write");
    setMode("read");
  };

  const handleToggleLock = async () => {
    if (saving) return;
    const nextLocked = !skill.locked;
    if (isDemo) {
      const updated: CueSkillRecord = { ...skill, locked: nextLocked };
      if (nextLocked) setMode("read");
      onSaved(updated);
      onToast(nextLocked ? `已锁定「${skill.title}」` : `已解锁「${skill.title}」`);
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/cue/skills", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slug: skill.slug, locked: nextLocked }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        skill?: CueSkillRecord;
        error?: string;
      };
      if (!res.ok || !json.skill) {
        onToast(json.error ?? "更新锁定状态失败");
        return;
      }
      if (json.skill.locked) setMode("read");
      onSaved(json.skill);
      onToast(json.skill.locked ? `已锁定「${skill.title}」` : `已解锁「${skill.title}」`);
    } catch {
      onToast("更新锁定状态失败，请检查网络连接");
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    if (saving || skill.locked) return;
    const trimmed = draft.trim();
    if (isDemo) {
      const updated: CueSkillRecord = {
        ...skill,
        content: trimmed || skill.content,
        updatedAt: new Date().toISOString(),
      };
      setDraft(updated.content);
      setEditTab("write");
      setMode("read");
      onSaved(updated);
      onToast(`演示模式已临时保存「${skill.title}」`);
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/cue/skills", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slug: skill.slug, content: trimmed }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        skill?: CueSkillRecord;
        error?: string;
      };
      if (!res.ok || !json.skill) {
        onToast(json.error ?? "保存手艺书失败");
        return;
      }
      setDraft(json.skill.content);
      setEditTab("write");
      setMode("read");
      onSaved(json.skill);
      onToast(`已保存「${skill.title}」`);
    } catch {
      onToast("保存失败，请检查网络连接");
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (saving || skill.locked) return;
    if (isDemo) {
      onToast("演示站仅支持临时预览编辑");
      return;
    }
    setSaving(true);
    try {
      const res = await fetch(`/api/cue/skills?slug=${encodeURIComponent(skill.slug)}`, {
        method: "DELETE",
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        skill?: CueSkillRecord;
        error?: string;
      };
      if (!res.ok || !json.skill) {
        onToast(json.error ?? "恢复默认失败");
        return;
      }
      setDraft(json.skill.content);
      setEditTab("write");
      setMode("read");
      onSaved(json.skill);
      onToast(`已将「${skill.title}」恢复默认手艺`);
    } catch {
      onToast("恢复默认失败，请检查网络连接");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent className="flex max-h-[86dvh] w-[min(680px,calc(100vw-24px))] flex-col p-0 max-md:w-full">
        {mode === "read" ? (
          <>
            <div className="flex items-center justify-between gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-4">
              <div className="flex min-w-0 items-center gap-2.5">
                <BookOpen size={16} className="shrink-0 text-[var(--m2-accent-text)]" aria-hidden="true" />
                <div className="min-w-0">
                  <DialogTitle className="truncate text-base font-semibold text-[var(--m2-ink)]">
                    {skill.title}
                  </DialogTitle>
                  <DialogDescription className="truncate text-xs text-[var(--m2-ink-3)]">
                    {skill.subtitle}
                  </DialogDescription>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  variant={skill.locked ? "secondary" : "ghost"}
                  size="sm"
                  disabled={saving}
                  aria-pressed={skill.locked}
                  onClick={() => void handleToggleLock()}
                >
                  {skill.locked ? (
                    <Lock size={13} aria-hidden="true" />
                  ) : (
                    <Unlock size={13} aria-hidden="true" />
                  )}
                  {skill.locked ? "已锁定" : "锁定"}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={skill.locked || saving}
                  onClick={enterEditMode}
                >
                  <Pencil size={13} aria-hidden="true" />
                  编辑
                </Button>
                <button
                  type="button"
                  aria-label="关闭手艺书弹窗"
                  onClick={onClose}
                  className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-5">
              {skill.content.trim().length > 0 ? (
                <CueMarkdown>{skill.content}</CueMarkdown>
              ) : (
                <p className="m-0 py-8 text-sm text-[var(--m2-ink-3)]">
                  这份手艺书暂无内容。
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] text-xs">
              <div className="flex items-center gap-2.5">
                {skill.updatedAt ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={saving || skill.locked}
                    onClick={() => void handleReset()}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    恢复默认
                  </Button>
                ) : null}
                <span className="m2-tabular text-[var(--m2-ink-3)]">
                  {skill.locked
                    ? "已锁定（影伴不会自动改写）"
                    : skill.updatedAt
                      ? `上次演进 ${formatStamp(skill.updatedAt)}`
                      : "默认手艺"}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="sm" onClick={onClose}>
                  关闭
                </Button>
              </div>
            </div>
          </>
        ) : (
          <Tabs
            value={editTab}
            onValueChange={(next) => setEditTab(next as "write" | "preview")}
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="flex items-center justify-between gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-3.5">
              <div className="min-w-0">
                <DialogTitle className="truncate text-base font-semibold text-[var(--m2-ink)]">
                  {skill.title}
                </DialogTitle>
                <DialogDescription className="sr-only">{skill.subtitle}</DialogDescription>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <TabsList aria-label="手艺书编辑与预览切换">
                  <TabsTrigger value="write">编辑</TabsTrigger>
                  <TabsTrigger value="preview">预览</TabsTrigger>
                </TabsList>
                <button
                  type="button"
                  aria-label="关闭手艺书编辑器"
                  onClick={onClose}
                  className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4">
              <TabsContent value="write" className="m-0 flex min-h-0 flex-1 flex-col">
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  maxLength={MAX_CUE_SKILL_CHARS}
                  rows={12}
                  autoFocus
                  aria-label={`${skill.title} 正文`}
                  className="min-h-[260px] w-full flex-1 resize-y rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)]/70 p-4 text-[15px] leading-[1.7] text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)] focus:border-[var(--m2-rule)] focus:outline-none"
                />
              </TabsContent>
              <TabsContent value="preview" className="m-0 flex-1 px-1 py-1">
                {draft.trim().length > 0 ? (
                  <CueMarkdown>{draft}</CueMarkdown>
                ) : (
                  <p className="m-0 py-8 text-sm text-[var(--m2-ink-3)]">
                    切回「编辑」输入内容即可预览。
                  </p>
                )}
              </TabsContent>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] text-xs">
              <span className="m2-tabular text-[var(--m2-ink-3)]">
                {draft.length} / {MAX_CUE_SKILL_CHARS} 字
              </span>
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" disabled={saving} onClick={handleCancelEdit}>
                  取消
                </Button>
                <Button variant="primary" size="sm" disabled={saving} onClick={() => void handleSave()}>
                  {saving ? (
                    <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Check size={13} aria-hidden="true" />
                  )}
                  保存更改
                </Button>
              </div>
            </div>
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function BrainDocEditorModal({
  doc,
  isDemo,
  onClose,
  onSaved,
  onToast,
  initialMode = "read",
}: {
  doc: CueBrainDocRecord;
  isDemo: boolean;
  onClose: () => void;
  onSaved: (updated: CueBrainDocRecord) => void;
  onToast: (msg: string) => void;
  initialMode?: "read" | "edit";
}) {
  const [mode, setMode] = useState<"read" | "edit">(initialMode);
  const [editTab, setEditTab] = useState<"write" | "preview">("write");
  const [draft, setDraft] = useState(doc.content);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(doc.content);
    setMode(initialMode);
    setEditTab("write");
  }, [doc.id, initialMode]);

  useEffect(() => {
    if (mode === "read") {
      setDraft(doc.content);
    }
  }, [doc.content, mode]);

  const enterEditMode = () => {
    setDraft(doc.content);
    setEditTab("write");
    setMode("edit");
  };

  const handleCancelEdit = () => {
    setDraft(doc.content);
    setEditTab("write");
    setMode("read");
  };

  const handleSave = async () => {
    if (saving) return;
    const trimmed = draft.trim();
    if (isDemo) {
      const updated: CueBrainDocRecord = {
        ...doc,
        content: trimmed || doc.content,
        isCustomized: true,
        updatedAt: new Date().toISOString(),
      };
      setDraft(updated.content);
      setEditTab("write");
      setMode("read");
      onSaved(updated);
      onToast(`演示模式已临时保存「${doc.title}」`);
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/cue/brain", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ docId: doc.id as CueBrainDocId, content: trimmed }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        doc?: CueBrainDocRecord;
        error?: string;
      };
      if (!res.ok || !json.doc) {
        onToast(json.error ?? "保存档案失败");
        return;
      }
      setDraft(json.doc.content);
      setEditTab("write");
      setMode("read");
      onSaved(json.doc);
      onToast(`已保存「${doc.title}」`);
    } catch {
      onToast("保存失败，请检查网络连接");
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (saving) return;
    if (isDemo) {
      onToast("演示站仅支持临时预览编辑");
      return;
    }
    setSaving(true);
    try {
      const res = await fetch(`/api/cue/brain?doc=${encodeURIComponent(doc.id)}`, { method: "DELETE" });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; doc?: CueBrainDocRecord; error?: string };
      if (!res.ok || !json.doc) {
        onToast(json.error ?? "恢复默认失败");
        return;
      }
      setDraft(json.doc.content);
      setEditTab("write");
      setMode("read");
      onSaved(json.doc);
      onToast(`已将「${doc.title}」恢复默认模板`);
    } catch {
      onToast("恢复默认失败，请检查网络");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent className="flex max-h-[86dvh] w-[min(680px,calc(100vw-24px))] flex-col p-0 max-md:w-full">
        {mode === "read" ? (
          <>
            <div className="flex items-center justify-between gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-4">
              <div className="flex min-w-0 items-center gap-2.5">
                <FileText size={16} className="shrink-0 text-[var(--m2-accent-text)]" aria-hidden="true" />
                <div className="min-w-0">
                  <DialogTitle className="truncate text-base font-semibold text-[var(--m2-ink)]">
                    {doc.title}
                  </DialogTitle>
                  <DialogDescription className="truncate text-xs text-[var(--m2-ink-3)]">
                    {doc.subtitle}
                  </DialogDescription>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button variant="ghost" size="sm" onClick={enterEditMode}>
                  <Pencil size={13} aria-hidden="true" />
                  编辑
                </Button>
                <button
                  type="button"
                  aria-label="关闭档案弹窗"
                  onClick={onClose}
                  className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-5">
              {doc.content.trim().length > 0 ? (
                <CueMarkdown>{doc.content}</CueMarkdown>
              ) : (
                <p className="m-0 py-8 text-sm text-[var(--m2-ink-3)]">
                  这份档案还是空的，点「编辑」开始写。
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] text-xs">
              <div className="flex items-center gap-2.5">
                {doc.isCustomized ? (
                  <Button variant="ghost" size="sm" disabled={saving} onClick={() => void handleReset()}>
                    <RotateCcw size={12} aria-hidden="true" />
                    恢复默认
                  </Button>
                ) : null}
                <span className="m2-tabular text-[var(--m2-ink-3)]">
                  {doc.updatedAt ? `上次修改 ${formatStamp(doc.updatedAt)}` : "默认模板"}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="sm" onClick={onClose}>
                  关闭
                </Button>
              </div>
            </div>
          </>
        ) : (
          <Tabs
            value={editTab}
            onValueChange={(next) => setEditTab(next as "write" | "preview")}
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="flex items-center justify-between gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-3.5">
              <div className="min-w-0">
                <DialogTitle className="truncate text-base font-semibold text-[var(--m2-ink)]">
                  {doc.title}
                </DialogTitle>
                <DialogDescription className="sr-only">{doc.subtitle}</DialogDescription>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <TabsList aria-label="档案编辑与预览切换">
                  <TabsTrigger value="write">编辑</TabsTrigger>
                  <TabsTrigger value="preview">预览</TabsTrigger>
                </TabsList>
                <button
                  type="button"
                  aria-label="关闭档案编辑器"
                  onClick={onClose}
                  className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4">
              <TabsContent value="write" className="m-0 flex min-h-0 flex-1 flex-col">
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  maxLength={4000}
                  rows={12}
                  autoFocus
                  aria-label={`${doc.title} 正文`}
                  className="min-h-[260px] w-full flex-1 resize-y rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)]/70 p-4 text-[15px] leading-[1.7] text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)] focus:border-[var(--m2-rule)] focus:outline-none"
                />
              </TabsContent>
              <TabsContent value="preview" className="m-0 flex-1 px-1 py-1">
                {draft.trim().length > 0 ? (
                  <CueMarkdown>{draft}</CueMarkdown>
                ) : (
                  <p className="m-0 py-8 text-sm text-[var(--m2-ink-3)]">
                    这份档案还是空的，切回「编辑」输入内容即可预览。
                  </p>
                )}
              </TabsContent>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] text-xs">
              <span className="m2-tabular text-[var(--m2-ink-3)]">{draft.length} / 4000 字</span>
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" disabled={saving} onClick={handleCancelEdit}>
                  取消
                </Button>
                <Button variant="primary" size="sm" disabled={saving} onClick={() => void handleSave()}>
                  {saving ? (
                    <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Check size={13} aria-hidden="true" />
                  )}
                  保存更改
                </Button>
              </div>
            </div>
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  );
}

function MemoryDossierModal({
  open,
  onOpenChange,
  memories,
  isDemo,
  onMemoriesChange,
  onToast,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  memories: UserMemoryRecord[];
  isDemo: boolean;
  onMemoriesChange: (next: UserMemoryRecord[]) => void;
  onToast: (msg: string) => void;
}) {
  const [category, setCategory] = useState<(typeof CATEGORY_OPTIONS)[number]["prefix"]>("taste");
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [consolidating, setConsolidating] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [showRawImportPrompt, setShowRawImportPrompt] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState("");

  const copyImportPrompt = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(CUE_MEMORY_IMPORT_PROMPT);
        setCopiedPrompt(true);
        onToast("已复制导出提示词，发给任意 AI 后把结果粘贴到下方即可");
        setTimeout(() => setCopiedPrompt(false), 2500);
        return;
      }
    } catch {
      // Fall through to legacy textarea copy / raw display (LAN HTTP)
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = CUE_MEMORY_IMPORT_PROMPT;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      if (ok) {
        setCopiedPrompt(true);
        onToast("已复制导出提示词，发给任意 AI 后把结果粘贴到下方即可");
        setTimeout(() => setCopiedPrompt(false), 2500);
        return;
      }
    } catch {
      // ignore
    }
    setShowRawImportPrompt(true);
    onToast("当前局域网 HTTP 环境禁止自动剪贴板，已展开原文供长按/全选复制");
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = content.trim();
    if (clean.length < 2 || busy) return;
    if (isDemo) {
      const fake: UserMemoryRecord = {
        id: `demo_mem_${Date.now()}`,
        accountId: "demo",
        key: `${category}:custom_${Date.now().toString(36).slice(-4)}`,
        content: clean,
        updatedAt: new Date().toISOString(),
      };
      onMemoriesChange([fake, ...memories]);
      setContent("");
      onToast("演示模式已临时记录该偏好");
      return;
    }

    setBusy(true);
    try {
      const key = `${category}:user_${Date.now().toString(36).slice(-5)}`;
      const res = await fetch("/api/cue/memories", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, content: clean }),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; memory?: UserMemoryRecord; error?: string };
      if (!res.ok || !json.memory) {
        onToast(json.error ?? "保存偏好失败");
        return;
      }
      onMemoriesChange([json.memory, ...memories.filter((m) => m.key !== json.memory!.key)]);
      setContent("");
      onToast("已记住这条观影偏好");
    } catch {
      onToast("保存偏好失败，请检查网络连接");
    } finally {
      setBusy(false);
    }
  };

  const handleSaveEdit = async (key: string) => {
    const clean = editingContent.trim();
    if (clean.length < 2 || busy) return;
    if (isDemo) {
      onMemoriesChange(
        memories.map((m) =>
          m.key === key ? { ...m, content: clean, updatedAt: new Date().toISOString() } : m,
        ),
      );
      setEditingKey(null);
      setEditingContent("");
      onToast("演示模式已临时修改该偏好");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/cue/memories", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, content: clean }),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; memory?: UserMemoryRecord; error?: string };
      if (!res.ok || !json.memory) {
        onToast(json.error ?? "修改偏好失败");
        return;
      }
      onMemoriesChange(memories.map((m) => (m.key === key ? json.memory! : m)));
      setEditingKey(null);
      setEditingContent("");
      onToast("已修改这条观影偏好");
    } catch {
      onToast("修改偏好失败，请检查网络连接");
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (key: string) => {
    if (busy) return;
    if (isDemo) {
      onMemoriesChange(memories.filter((m) => m.key !== key));
      if (editingKey === key) setEditingKey(null);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/cue/memories?key=${encodeURIComponent(key)}`, { method: "DELETE" });
      if (!res.ok) {
        onToast("删除失败，请稍后重试");
        return;
      }
      onMemoriesChange(memories.filter((m) => m.key !== key));
      if (editingKey === key) setEditingKey(null);
      onToast("已忘掉这条偏好");
    } catch {
      onToast("删除失败，请检查网络连接");
    } finally {
      setBusy(false);
    }
  };

  const handleConsolidate = async () => {
    if (consolidating || memories.length < 2) return;
    if (isDemo) {
      onToast("演示模式已模拟检查重复与冲突偏好，当前记忆整洁无冲突");
      return;
    }
    setConsolidating(true);
    try {
      const res = await fetch("/api/cue/memories/consolidate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "consolidate" }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        memories?: UserMemoryRecord[];
        summary?: string;
        error?: string;
      };
      if (!res.ok || !json.ok) {
        onToast(json.error ?? "整理记忆失败");
        return;
      }
      if (Array.isArray(json.memories)) onMemoriesChange(json.memories);
      onToast(json.summary ?? "已完成记忆整理与去重");
    } catch {
      onToast("整理失败，请检查网络");
    } finally {
      setConsolidating(false);
    }
  };

  const handleImport = async () => {
    const clean = importText.trim();
    if (clean.length < 2 || consolidating) return;
    if (isDemo) {
      const lines = clean
        .split(/\r?\n/)
        .map((l) => l.replace(/^[\s\-*•·\d.、]+/, "").trim())
        .filter((l) => l.length >= 2)
        .slice(0, 6);
      if (lines.length === 0) return;
      const now = new Date().toISOString();
      const added: UserMemoryRecord[] = lines.map((line, i) => ({
        id: `demo_imp_${Date.now()}_${i}`,
        accountId: "demo",
        key: `taste:imp_${Date.now().toString(36).slice(-4)}_${i}`,
        content: line.slice(0, 120),
        updatedAt: now,
      }));
      onMemoriesChange([...added, ...memories]);
      setImportText("");
      setImportOpen(false);
      onToast(`演示模式已临时导入 ${added.length} 条观影偏好`);
      return;
    }
    setConsolidating(true);
    try {
      const res = await fetch("/api/cue/memories/consolidate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "import", rawText: clean }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        memories?: UserMemoryRecord[];
        summary?: string;
        error?: string;
      };
      if (!res.ok || !json.ok) {
        onToast(json.error ?? "导入记忆失败");
        return;
      }
      if (Array.isArray(json.memories)) onMemoriesChange(json.memories);
      setImportText("");
      setImportOpen(false);
      onToast(json.summary ?? "已导入观影偏好");
    } catch {
      onToast("导入失败，请检查网络");
    } finally {
      setConsolidating(false);
    }
  };

  const handleResetAll = async () => {
    if (isDemo) {
      onMemoriesChange([]);
      setConfirmReset(false);
      setEditingKey(null);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/cue/memories?all=true", { method: "DELETE" });
      if (!res.ok) {
        onToast("重置失败，请稍后重试");
        return;
      }
      onMemoriesChange([]);
      setConfirmReset(false);
      setEditingKey(null);
      onToast("已重置全部观影偏好（对话记录与片单均保持不变）");
    } catch {
      onToast("重置失败，请检查网络连接");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[86dvh] w-[min(620px,calc(100vw-24px))] flex-col p-0 max-md:w-full">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Brain size={16} className="text-[var(--m2-accent-text)]" aria-hidden="true" />
            <div>
              <DialogTitle className="text-base font-semibold text-[var(--m2-ink)]">
                观影记忆
              </DialogTitle>
              <DialogDescription className="text-xs text-[var(--m2-ink-3)]">
                透明可见，支持编辑、导入与一键整理冲突偏好。
              </DialogDescription>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭观影记忆"
            onClick={() => onOpenChange(false)}
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
          >
            <X size={15} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {/* Consolidate + Import toolbar */}
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={consolidating || memories.length < 2}
              onClick={() => void handleConsolidate()}
            >
              {consolidating ? (
                <Loader2 size={13} className="animate-spin" aria-hidden="true" />
              ) : (
                <Wand2 size={13} aria-hidden="true" />
              )}
              整理去重与合并冲突
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setImportOpen((v) => !v)}
            >
              <Upload size={13} aria-hidden="true" />
              {importOpen ? "收起导入" : "导入记忆"}
            </Button>
          </div>

          {/* Portable Memory Import Panel */}
          {importOpen ? (
            <div className="mb-4 flex flex-col gap-2.5 rounded-[16px] border border-[var(--m2-rule)] bg-[var(--m2-paper)] p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-[var(--m2-ink)]">从其他 AI 助手或笔记一键导入观影偏好</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void copyImportPrompt()}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--m2-paper-2)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--m2-accent-text)] hover:bg-[var(--m2-paper-3)]"
                  >
                    {copiedPrompt ? <Check size={11} /> : <Copy size={11} />}
                    {copiedPrompt ? "已复制提示词" : "复制导入提示词"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowRawImportPrompt((v) => !v)}
                    className="inline-flex cursor-pointer items-center rounded-full px-2 py-1.5 text-[11px] text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
                  >
                    {showRawImportPrompt ? "收起原文" : "查看原文"}
                  </button>
                </div>
              </div>
              {showRawImportPrompt ? (
                <textarea
                  readOnly
                  rows={5}
                  value={CUE_MEMORY_IMPORT_PROMPT}
                  onFocus={(e) => e.currentTarget.select()}
                  aria-label="可手动复制的记忆导入提示词原文"
                  className="w-full resize-none rounded-[10px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--m2-ink-2)]"
                />
              ) : null}
              <textarea
                rows={4}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                maxLength={6000}
                placeholder="把其他 AI 生成的偏好总结，或者你自己的几条观影习惯粘贴到这里…"
                className="w-full resize-y rounded-[10px] border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] p-3 text-xs leading-relaxed text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)] focus:border-[var(--m2-rule-strong)] focus:outline-none"
              />
              <div className="flex justify-end gap-2">
                <Button variant="ghost" size="sm" onClick={() => setImportOpen(false)}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={consolidating || importText.trim().length < 2}
                  onClick={() => void handleImport()}
                >
                  {consolidating ? <Loader2 size={12} className="animate-spin" /> : null}
                  提取并保存记忆
                </Button>
              </div>
            </div>
          ) : null}

          {/* Quick manual add */}
          <form
            onSubmit={(e) => void handleAdd(e)}
            className="mb-4 flex flex-col gap-2 rounded-[14px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] p-3"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              {CATEGORY_OPTIONS.map((opt) => (
                <button
                  key={opt.prefix}
                  type="button"
                  onClick={() => setCategory(opt.prefix)}
                  className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    category === opt.prefix
                      ? "bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                      : "bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div className="flex min-w-0 items-center gap-2">
              <input
                type="text"
                value={content}
                onChange={(e) => setContent(e.target.value)}
                maxLength={200}
                placeholder="例如：绝不看恐怖片 / 偏好日语原声中字 / 客厅用 Apple TV 4K"
                className="h-9 min-w-0 flex-1 rounded-[10px] border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-3 text-xs text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)] focus:border-[var(--m2-rule-strong)] focus:outline-none"
              />
              <Button type="submit" variant="primary" size="sm" disabled={busy || consolidating || content.trim().length < 2}>
                <Plus size={13} aria-hidden="true" />
                记住
              </Button>
            </div>
          </form>

          {memories.length === 0 ? (
            <div className="rounded-[14px] border border-dashed border-[var(--m2-rule)] px-4 py-8 text-center text-xs text-[var(--m2-ink-3)]">
              还没有记录个人观影偏好。聊天里提到你的口味或避雷时，影伴会自动记下；也可以直接添加或点击上方「导入记忆」。
            </div>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {memories.map((mem) => {
                const isEditing = editingKey === mem.key;
                return (
                  <li
                    key={mem.key}
                    className="flex items-start justify-between gap-3 rounded-[14px] bg-[var(--m2-paper-2)]/70 px-3.5 py-3 text-xs"
                  >
                    {isEditing ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleSaveEdit(mem.key);
                        }}
                        className="flex flex-1 items-center gap-2"
                      >
                        <input
                          type="text"
                          value={editingContent}
                          onChange={(e) => setEditingContent(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.stopPropagation();
                              setEditingKey(null);
                              setEditingContent("");
                            }
                          }}
                          maxLength={200}
                          autoFocus
                          aria-label="编辑观影偏好内容"
                          className="h-9 min-w-0 flex-1 rounded-[8px] border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-1)] px-2.5 text-xs text-[var(--m2-ink)] focus:outline-none sm:h-8"
                        />
                        <button
                          type="submit"
                          disabled={busy || consolidating || editingContent.trim().length < 2}
                          aria-label="保存修改"
                          className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full text-[var(--m2-accent-text)] hover:bg-[var(--m2-paper-3)] disabled:opacity-40 sm:h-8 sm:w-8"
                        >
                          <Check size={14} />
                        </button>
                        <button
                          type="button"
                          aria-label="取消修改"
                          onClick={() => {
                            setEditingKey(null);
                            setEditingContent("");
                          }}
                          className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)] sm:h-8 sm:w-8"
                        >
                          <X size={14} />
                        </button>
                      </form>
                    ) : (
                      <>
                        <div className="min-w-0 flex-1">
                          <span className="mr-2 inline-block rounded-full bg-[var(--m2-paper-3)] px-2 py-0.5 text-[10px] font-medium text-[var(--m2-ink-2)]">
                            {categoryLabelFromKey(mem.key)}
                          </span>
                          <span className="leading-relaxed text-[var(--m2-ink)]">{mem.content}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            disabled={busy || consolidating}
                            aria-label={`编辑偏好：${mem.content}`}
                            onClick={() => {
                              setEditingKey(mem.key);
                              setEditingContent(mem.content);
                            }}
                            className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)] disabled:opacity-40 sm:h-8 sm:w-8"
                          >
                            <Pencil size={13} />
                          </button>
                          <button
                            type="button"
                            disabled={busy || consolidating}
                            aria-label={`删除偏好：${mem.content}`}
                            onClick={() => void handleDelete(mem.key)}
                            className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-danger)] disabled:opacity-40 sm:h-8 sm:w-8"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] text-xs">
          <span className="text-[var(--m2-ink-3)]">仅管理观影记忆，对话记录、片库与片单均保持不变。</span>
          {memories.length > 0 ? (
            confirmReset ? (
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={() => setConfirmReset(false)}>
                  取消
                </Button>
                <Button variant="secondary" size="sm" disabled={busy || consolidating} onClick={() => void handleResetAll()}>
                  确认全部清空
                </Button>
              </div>
            ) : (
              <Button variant="ghost" size="sm" onClick={() => setConfirmReset(true)}>
                重置全部偏好
              </Button>
            )
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

const LANGUAGE_OPTIONS = [
  { value: "中文", label: "中文" },
  { value: "English", label: "English" },
  { value: "日本語", label: "日本語" },
  { value: "한국어", label: "한국어" },
  { value: "any", label: "不限" },
] as const;

function SelectionPreferencesModal({
  open,
  onOpenChange,
  isDemo,
  onToast,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isDemo: boolean;
  onToast: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [preferredLanguage, setPreferredLanguage] = useState<string>("中文");
  const [selectionPreference, setSelectionPreference] = useState<string>("");
  const [isCustomSelection, setIsCustomSelection] = useState<boolean>(false);

  useEffect(() => {
    if (!open) return;
    if (isDemo) {
      setLoadError(null);
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    setLoadError(null);
    void (async () => {
      try {
        const res = await fetch("/api/cue/preferences", {
          cache: "no-store",
          signal: ctrl.signal,
        });
        const data = (await res.json().catch(() => ({}))) as {
          preferredLanguage?: string;
          selectionPreference?: string;
          isCustomSelection?: boolean;
          error?: string;
        };
        if (ctrl.signal.aborted) return;
        if (!res.ok) {
          setLoadError(data.error ?? "读取选源与语言规则失败");
          return;
        }
        setPreferredLanguage(data.preferredLanguage ?? "中文");
        setSelectionPreference(data.selectionPreference ?? "");
        setIsCustomSelection(Boolean(data.isCustomSelection));
      } catch {
        if (!ctrl.signal.aborted) {
          setLoadError("读取选源与语言规则失败，请检查网络连接");
        }
      } finally {
        if (!ctrl.signal.aborted) {
          setLoading(false);
        }
      }
    })();
    return () => ctrl.abort();
  }, [open, isDemo, reloadTick]);

  const handleSave = async () => {
    if (saving || loading || loadError) return;
    const trimmed = selectionPreference.trim();
    if (trimmed.length > SELECTION_PREFERENCE_MAX_LENGTH) {
      onToast(`选源要求最多 ${SELECTION_PREFERENCE_MAX_LENGTH} 字`);
      return;
    }
    if (isDemo) {
      setSelectionPreference(trimmed);
      setIsCustomSelection(trimmed.length > 0);
      onToast("演示模式已临时保存选源与语言规则");
      onOpenChange(false);
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/cue/preferences", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          preferredLanguage,
          selectionPreference: trimmed,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        preferredLanguage?: string;
        selectionPreference?: string;
        isCustomSelection?: boolean;
        error?: string;
      };
      if (!res.ok || !json.ok) {
        onToast(json.error ?? "保存选源与语言规则失败");
        return;
      }
      setPreferredLanguage(json.preferredLanguage ?? preferredLanguage);
      setSelectionPreference(json.selectionPreference ?? trimmed);
      setIsCustomSelection(Boolean(json.isCustomSelection));
      onToast("已保存选源与语言规则");
      onOpenChange(false);
    } catch {
      onToast("保存失败，请检查网络连接");
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (saving || loading || loadError) return;
    if (isDemo) {
      setPreferredLanguage("中文");
      setSelectionPreference("");
      setIsCustomSelection(false);
      onToast("演示模式已清空自定义规则，将按覆盖完整优先自动选源");
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/cue/preferences", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          preferredLanguage: "中文",
          selectionPreference: "",
          qualityWatchMode: "any",
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        preferredLanguage?: string;
        selectionPreference?: string;
        isCustomSelection?: boolean;
        error?: string;
      };
      if (!res.ok || !json.ok) {
        onToast(json.error ?? "清空自定义规则失败");
        return;
      }
      setPreferredLanguage(json.preferredLanguage ?? "中文");
      setSelectionPreference(json.selectionPreference ?? "");
      setIsCustomSelection(Boolean(json.isCustomSelection));
      onToast("已清空自定义规则，将按覆盖完整优先自动选源");
    } catch {
      onToast("清空自定义规则失败，请检查网络连接");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[86dvh] w-[min(620px,calc(100vw-24px))] flex-col p-0 max-md:w-full">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <SlidersHorizontal size={16} className="shrink-0 text-[var(--m2-accent-text)]" aria-hidden="true" />
            <div className="min-w-0">
              <DialogTitle className="truncate text-base font-semibold text-[var(--m2-ink)]">
                选源与语言规则
              </DialogTitle>
              <DialogDescription className="truncate text-xs text-[var(--m2-ink-3)]">
                直接写入长期生效的字幕语言与选源策略，不依赖大模型在线
              </DialogDescription>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭选源与语言规则"
            onClick={() => onOpenChange(false)}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
          >
            <X size={15} />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-[var(--m2-ink-3)]">
              <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              正在读取当前规则…
            </div>
          ) : (
            <>
              {loadError ? (
                <div className="flex items-center justify-between gap-3 rounded-[14px] border border-[var(--m2-warn)]/40 bg-[var(--m2-warn-soft)] px-4 py-3 text-xs text-[var(--m2-warn)]">
                  <span>{loadError}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={loading}
                    onClick={() => setReloadTick((n) => n + 1)}
                    className="h-7 shrink-0 px-2.5 text-[11px]"
                  >
                    重试读取
                  </Button>
                </div>
              ) : null}

              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-medium text-[var(--m2-ink)]">偏好语言</span>
                  <span className="text-[11px] text-[var(--m2-ink-3)]">找片与自动补字幕时的优先语言</span>
                </div>
                <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="偏好语言">
                  {LANGUAGE_OPTIONS.map((opt) => {
                    const active = preferredLanguage === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={saving || Boolean(loadError)}
                        onClick={() => setPreferredLanguage(opt.value)}
                        className={`cursor-pointer rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                          active
                            ? "border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                            : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-[13px] font-medium text-[var(--m2-ink)]">选源要求</span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                        isCustomSelection
                          ? "bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                          : "bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]"
                      }`}
                    >
                      {isCustomSelection ? "已生效" : "未设置额外规则"}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {SELECTION_PREFERENCE_PRESETS.map((preset) => {
                      const active = selectionPreference.trim() === preset.text;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          disabled={saving || Boolean(loadError)}
                          onClick={() => setSelectionPreference(preset.text)}
                          className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                            active
                              ? "bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                              : "bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
                          }`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <textarea
                  value={selectionPreference}
                  onChange={(e) => setSelectionPreference(e.target.value)}
                  maxLength={SELECTION_PREFERENCE_MAX_LENGTH}
                  rows={6}
                  disabled={saving || Boolean(loadError)}
                  aria-label="选源要求"
                  placeholder="当前未设置额外选源限制，系统按「覆盖完整优先」自动选源；可点上方「默认推荐 / 4K 优先 / 省空间 1080p」一键填入，或自由编写后点击保存生效…"
                  className="min-h-[140px] w-full resize-y rounded-[16px] border border-[var(--m2-rule)] bg-[var(--m2-paper)] p-3.5 text-[13px] leading-[1.65] text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)] focus:border-[var(--m2-rule-strong)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                />
                <p className="m-0 text-[11px] leading-relaxed text-[var(--m2-ink-3)]">
                  仅在召回多版本时作为软优先级参考（覆盖完整永远优先，找不到理想画质会自动退取可播版本）。
                </p>
              </div>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] text-xs">
          <div className="flex items-center gap-2.5">
            <Button
              variant="ghost"
              size="sm"
              disabled={saving || loading || Boolean(loadError)}
              onClick={() => void handleReset()}
            >
              <RotateCcw size={12} aria-hidden="true" />
              清空自定义规则
            </Button>
            <span className="m2-tabular text-[var(--m2-ink-3)]">
              {selectionPreference.length} / {SELECTION_PREFERENCE_MAX_LENGTH} 字
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={saving || loading || Boolean(loadError)}
              onClick={() => void handleSave()}
            >
              {saving ? (
                <Loader2 size={13} className="animate-spin" aria-hidden="true" />
              ) : (
                <Check size={13} aria-hidden="true" />
              )}
              保存
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
