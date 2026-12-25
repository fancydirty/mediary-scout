"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Film,
  Loader2,
  Pencil,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import type { CueDriveOption } from "../../lib/cue/history-loader";
import type { CueApprovalToolName, CueConfirmCardInput } from "../../lib/cue/shared";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { Button } from "../ui/button";

export interface PendingApprovalCardItem {
  toolCallId: string;
  approvalId: string;
  toolName: CueApprovalToolName;
  state: "approval-requested" | "approval-responded" | "output-available" | "output-denied" | "output-error";
  input: {
    tmdbId: number;
    mediaType?: "movie" | "tv" | "anime" | undefined;
    title: string;
    year?: number | undefined;
    posterPath?: string | null | undefined;
    candidateId?: string | undefined;
    reason: string;
    seasonNumber?: number | undefined;
    episodeNumber?: number | undefined;
    storageId?: string | undefined;
    attachmentIds?: string[] | undefined;
    episodeCode?: string | undefined;
  };
  output?: { ok?: boolean; message?: string } | undefined;
  approval?: { id: string; approved?: boolean; reason?: string } | undefined;
  errorText?: string | undefined;
}

const TOOL_BADGES: Record<CueApprovalToolName, { badge: string; cta: string; editableReason: boolean; canPickDrive: boolean }> = {
  acquireMovie: { badge: "加入获取队列", cta: "确认获取电影", editableReason: false, canPickDrive: false },
  acquireSeries: { badge: "全剧追更", cta: "确认追更", editableReason: false, canPickDrive: false },
  replaceSource: { badge: "换更高清版本", cta: "确认立即换源", editableReason: true, canPickDrive: false },
  fetchSubtitles: { badge: "自动配中文字幕", cta: "确认导入字幕", editableReason: false, canPickDrive: false },
  mountUploadedSubtitle: { badge: "挂载上传的字幕", cta: "确认挂载字幕", editableReason: false, canPickDrive: false },
};

export interface ApprovalDecisionOverrides {
  reason?: string | undefined;
  storageId?: string | undefined;
}

function actionDetails(item: PendingApprovalCardItem) {
  const { seasonNumber: season, episodeNumber: episode } = item.input;
  const part = episode && season !== undefined ? `第 ${season} 季第 ${episode} 集` : "";
  if (item.toolName === "acquireSeries" && episode) {
    return { ...TOOL_BADGES.acquireSeries, badge: "单集补缺", cta: "确认补这一集", detail: part || "需要核实季号" };
  }
  return { ...TOOL_BADGES[item.toolName], detail: part || (item.toolName === "acquireSeries" ? "全剧 · 包含所有季" : "") };
}

export function CueApprovalDeck({
  items,
  isHistoricalMessage,
  isActiveStream = false,
  drives,
  defaultStorageId,
  disabled,
  onApprove,
  onReject,
  onRetryInterrupted,
}: {
  items: PendingApprovalCardItem[];
  /** True when the user already sent a newer message after this assistant turn (unanswered approvals become skipped/expired). */
  isHistoricalMessage: boolean;
  /** True while this assistant message is actively streaming a Turn-2 tool execution. */
  isActiveStream?: boolean;
  drives: CueDriveOption[];
  defaultStorageId?: string | undefined;
  disabled: boolean;
  onApprove: (item: PendingApprovalCardItem, overrides?: ApprovalDecisionOverrides) => void;
  onReject: (item: PendingApprovalCardItem, reason?: string) => void;
  onRetryInterrupted?: (() => void) | undefined;
}) {
  const pendingItems = items.filter((it) => it.state === "approval-requested" && !isHistoricalMessage);
  const settledItems = items.filter((it) => it.state !== "approval-requested" || isHistoricalMessage);

  const [activeIndex, setActiveIndex] = useState(0);
  const [editingReasonById, setEditingReasonById] = useState<Record<string, string>>({});
  const [editingOpenById, setEditingOpenById] = useState<Record<string, boolean>>({});
  // Accidental double-approve guard: require physical keyup of Enter/Space between
  // consecutive deck decisions AND apply a 300ms click debounce so holding or double-tapping
  // can NEVER accidentally approve the next card in the deck.
  const decisionCooldownRef = useRef<number>(0);
  const heldDecisionKeysRef = useRef<Set<string>>(new Set());
  const awaitingKeyReleaseRef = useRef<boolean>(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        heldDecisionKeysRef.current.add(e.key);
        if (e.repeat && awaitingKeyReleaseRef.current) {
          e.preventDefault();
        }
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        heldDecisionKeysRef.current.delete(e.key);
        if (heldDecisionKeysRef.current.size === 0) {
          awaitingKeyReleaseRef.current = false;
        }
      }
    };
    const onBlur = () => {
      heldDecisionKeysRef.current.clear();
      awaitingKeyReleaseRef.current = false;
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const clampedIndex = pendingItems.length > 0 ? Math.min(activeIndex, pendingItems.length - 1) : 0;
  const currentPending = pendingItems[clampedIndex];

  const handleDecision = useCallback(
    (kind: "approve" | "reject", item: PendingApprovalCardItem) => {
      if (disabled || awaitingKeyReleaseRef.current) return;
      const now = Date.now();
      if (now - decisionCooldownRef.current < 300) return;
      decisionCooldownRef.current = now;
      if (heldDecisionKeysRef.current.size > 0) {
        awaitingKeyReleaseRef.current = true;
      }

      if (kind === "reject") {
        onReject(item, item.toolName === "acquireSeries" && !item.input.episodeNumber ? "这次先不追。" : "已取消，没有执行。");
        return;
      }
      const editedReason = editingReasonById[item.approvalId]?.trim();
      const overrides: ApprovalDecisionOverrides = {};
      if (editedReason && editedReason !== item.input.reason) {
        overrides.reason = editedReason;
      }
      onApprove(item, Object.keys(overrides).length > 0 ? overrides : undefined);
    },
    [disabled, editingReasonById, onApprove, onReject],
  );

  // Keyboard deck cycling (← / →) when multiple approvals are queued in the deck
  useEffect(() => {
    if (pendingItems.length <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) {
        return;
      }
      if (e.key === "ArrowLeft") {
        setActiveIndex((idx) => (idx - 1 + pendingItems.length) % pendingItems.length);
      } else if (e.key === "ArrowRight") {
        setActiveIndex((idx) => (idx + 1) % pendingItems.length);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingItems.length]);

  return (
    <div className="flex max-w-[490px] flex-col gap-3">
      {/* Settled / Historical cards rendered cleanly as read-only outcome records */}
      {settledItems.map((item) => {
        const meta = actionDetails(item);
        const poster = tmdbImageUrl(item.input.posterPath ?? null, "w342");
        const isSkipped = item.state === "approval-requested" && isHistoricalMessage;
        const isDenied = item.state === "output-denied" || item.approval?.approved === false;
        const isRespondedApproved = item.state === "approval-responded" && item.approval?.approved === true;
        const isWaitingSiblings = isRespondedApproved && !isHistoricalMessage && pendingItems.length > 0;
        const isExecuting = isRespondedApproved && !isHistoricalMessage && pendingItems.length === 0 && isActiveStream;
        const isInterrupted = isRespondedApproved && !isWaitingSiblings && !isExecuting;
        const isOk = item.state === "output-available" && item.output?.ok !== false;
        const isError =
          item.state === "output-error" ||
          (item.state === "output-available" && item.output?.ok === false);

        const statusText = isSkipped
          ? "已跳过（对话已继续）"
          : isDenied
            ? item.approval?.reason || "已取消本次操作"
            : isWaitingSiblings
              ? "已选择确认 · 待其余待确认项处理后一并执行"
              : isExecuting
                ? "正在执行…"
                : isInterrupted
                  ? isHistoricalMessage
                    ? "上次执行未完成（对话已继续）"
                    : "上次执行未完成，可点击右侧重试执行"
                  : isError
                    ? item.output?.message || "暂时无法核实执行结果"
                    : item.output?.message || "已确认执行";

        return (
          <div
            key={item.toolCallId}
            className="overflow-hidden rounded-[18px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]/85"
          >
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                {poster ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={poster}
                    alt={item.input.title}
                    className="h-11 w-8 shrink-0 rounded-[5px] bg-[var(--m2-paper-2)] object-cover"
                  />
                ) : (
                  <div className="flex h-11 w-8 shrink-0 items-center justify-center rounded-[5px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
                    <Film size={13} aria-hidden="true" />
                  </div>
                )}
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] font-semibold text-[var(--m2-ink)]">
                      {item.input.title}
                    </span>
                    <span className="shrink-0 rounded-full bg-[var(--m2-paper-2)] px-2 py-0.5 text-[10px] text-[var(--m2-ink-3)]">
                      {item.input.episodeNumber ? meta.detail : meta.badge}
                    </span>
                  </div>
                  <div
                    className={`mt-1 flex min-w-0 max-w-full items-center gap-1.5 text-xs ${
                      isOk
                        ? "text-[var(--m2-accent-text)]"
                        : isError
                          ? "text-[var(--m2-danger)]"
                          : isInterrupted
                            ? "text-[var(--m2-warn)]"
                            : "text-[var(--m2-ink-3)]"
                    }`}
                  >
                    {isExecuting ? (
                      <Loader2 size={12} className="animate-spin shrink-0" aria-hidden="true" />
                    ) : isOk ? (
                      <CheckCircle2 size={12} className="shrink-0" aria-hidden="true" />
                    ) : isInterrupted ? (
                      <AlertTriangle size={12} className="shrink-0" aria-hidden="true" />
                    ) : isSkipped || isWaitingSiblings ? (
                      <Clock size={12} className="shrink-0" aria-hidden="true" />
                    ) : (
                      <XCircle size={12} className="shrink-0" aria-hidden="true" />
                    )}
                    <span role="status" className="min-w-0 flex-1 leading-relaxed [overflow-wrap:anywhere]">{statusText}</span>
                  </div>
                </div>
              </div>
              {isInterrupted && !isHistoricalMessage && onRetryInterrupted ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={disabled}
                  onClick={onRetryInterrupted}
                  className="shrink-0"
                >
                  重试执行
                </Button>
              ) : null}
            </div>
          </div>
        );
      })}

      {/* Active Batched Sentinel Approval Deck */}
      {currentPending ? (() => {
        const meta = actionDetails(currentPending);
        const rawStorageId = currentPending.input.storageId?.trim();
        const targetStorageId = rawStorageId || defaultStorageId?.trim() || "";
        const destination = targetStorageId ? drives.find(d => d.id === targetStorageId)?.label : undefined;
        const poster = tmdbImageUrl(currentPending.input.posterPath ?? null, "w342");
        const reasonValue = editingReasonById[currentPending.approvalId] ?? currentPending.input.reason;
        const isEditingReason = Boolean(editingOpenById[currentPending.approvalId]);

        return (
          <div
            className="overflow-hidden rounded-[20px] border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-1)] shadow-[var(--m2-shadow-overlay)]"
            role="region"
            aria-label="影伴操作确认卡片"
          >
            {/* Deck header */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-4 sm:px-5">
              <span className="inline-flex items-center gap-2 text-xs font-semibold text-[var(--m2-ink)]">
                <ShieldCheck size={14} className="text-[var(--m2-accent-text)]" aria-hidden="true" />
                等你确认
              </span>
              <div className="flex items-center gap-2">
                {pendingItems.length > 1 ? (
                  <div className="inline-flex items-center gap-1 rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-1.5 py-0.5 text-[11px] text-[var(--m2-ink-2)]">
                    <button
                      type="button"
                      aria-label="上一条待确认"
                      onClick={() =>
                        setActiveIndex((idx) => (idx - 1 + pendingItems.length) % pendingItems.length)
                      }
                      className="cursor-pointer rounded-full p-0.5 hover:bg-[var(--m2-paper-3)]"
                    >
                      <ChevronLeft size={12} />
                    </button>
                    <span className="m2-tabular px-1">
                      {clampedIndex + 1} / {pendingItems.length}
                    </span>
                    <button
                      type="button"
                      aria-label="下一条待确认"
                      onClick={() => setActiveIndex((idx) => (idx + 1) % pendingItems.length)}
                      className="cursor-pointer rounded-full p-0.5 hover:bg-[var(--m2-paper-3)]"
                    >
                      <ChevronRight size={12} />
                    </button>
                  </div>
                ) : null}
                <span className="rounded-full bg-[var(--m2-accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--m2-accent-text)]">
                  {currentPending.toolName === "acquireSeries" && !currentPending.input.episodeNumber ? "自动追更" : meta.badge}
                </span>
              </div>
            </div>

            {/* Body */}
            <div className="grid grid-cols-[54px_minmax(0,1fr)] items-center gap-3.5 px-4 py-4 sm:gap-4 sm:px-5">
              {poster ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={poster}
                  alt={currentPending.input.title}
                  className="h-[80px] w-[54px] rounded-[8px] bg-[var(--m2-paper-2)] object-cover"
                />
              ) : (
                <div className="flex h-[80px] w-[54px] items-center justify-center rounded-[8px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
                  <Film size={16} aria-hidden="true" />
                </div>
              )}

              <div className="min-w-0">
                <div className="text-[16px] font-semibold text-[var(--m2-ink)] [overflow-wrap:anywhere]">
                  {currentPending.input.title}
                  {currentPending.input.year ? (
                    <span className="m2-tabular ml-2 text-xs font-normal text-[var(--m2-ink-3)]">
                      {currentPending.input.year}
                    </span>
                  ) : null}
                </div>
                {(meta.detail || destination) && (
                  <p className="mt-1 text-xs leading-relaxed text-[var(--m2-ink-2)]">
                    {[meta.detail, destination].filter(Boolean).join(" · ")}
                  </p>
                )}
                {currentPending.toolName === "mountUploadedSubtitle" ? (
                  <div className="mt-1 text-xs font-medium text-[var(--m2-accent-text)]">
                    将挂载 {currentPending.input.attachmentIds?.length ?? 1} 个字幕文件
                    {currentPending.input.episodeCode
                      ? ` · ${currentPending.input.episodeCode}`
                      : currentPending.input.seasonNumber !== undefined &&
                          currentPending.input.mediaType !== "movie"
                        ? ` · 第 ${currentPending.input.seasonNumber} 季`
                        : ""}
                  </div>
                ) : null}

                {/* Inline editable reason for replaceSource */}
                {meta.editableReason && isEditingReason ? (
                  <div className="mt-2">
                    <textarea
                      rows={2}
                      value={reasonValue}
                      onChange={(e) =>
                        setEditingReasonById((prev) => ({
                          ...prev,
                          [currentPending.approvalId]: e.target.value,
                        }))
                      }
                      maxLength={240}
                      placeholder="补充具体画质、音轨或字幕要求，例如「要粤语原盘，不要国配」"
                      className="w-full resize-none rounded-[10px] border border-[var(--m2-rule)] bg-[var(--m2-paper)] px-3 py-2 text-xs text-[var(--m2-ink)] focus:border-[var(--m2-rule-strong)] focus:outline-none"
                    />
                  </div>
                ) : meta.editableReason || reasonValue.trim().length > 0 ? (
                  <div className="mt-1 flex items-start justify-between gap-2">
                    <p className="m-0 text-xs leading-relaxed text-[var(--m2-ink-2)] [overflow-wrap:anywhere]">{reasonValue}</p>
                    {meta.editableReason ? (
                      <button
                        type="button"
                        onClick={() =>
                          setEditingOpenById((prev) => ({
                            ...prev,
                            [currentPending.approvalId]: true,
                          }))
                        }
                        className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-[11px] text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
                      >
                        <Pencil size={11} aria-hidden="true" />
                        修改说明
                      </button>
                    ) : null}
                  </div>
                ) : null}

              </div>
            </div>

            {/* Footer actions — balanced thumb-friendly pills on 390px mobile */}
            <div className="flex flex-col gap-2.5 px-4 pb-4 sm:flex-row sm:items-center sm:justify-end sm:px-5">
              <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:items-center">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={disabled}
                  className="h-10 w-full justify-center sm:h-8 sm:w-auto"
                  onKeyDown={(e) => {
                    if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
                  }}
                  onClick={() => handleDecision("reject", currentPending)}
                >
                  {currentPending.toolName === "acquireSeries" && !currentPending.input.episodeNumber ? "先不追" : "暂不执行"}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={disabled}
                  className="h-10 w-full justify-center sm:h-8 sm:w-auto"
                  onKeyDown={(e) => {
                    if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
                  }}
                  onClick={() => handleDecision("approve", currentPending)}
                >
                  {disabled ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : null}
                  {meta.cta}
                </Button>
              </div>
            </div>
          </div>
        );
      })() : null}
    </div>
  );
}

export { CueApprovalDeck as MuseApprovalDeck };

const LEGACY_ACTION_LABELS: Record<CueConfirmCardInput["action"], string> = {
  acquire_movie: "加入获取队列",
  acquire_series: "全剧自动追更",
  replace_source: "换更高清版本",
  fetch_subtitles: "自动配中文字幕",
  mount_subtitle: "挂载上传的字幕",
};

/** Read-only fallback renderer for legacy `requestUserConfirmation` history rows saved before AI SDK v6 native approvals. */
export function LegacyConfirmationBadge({
  input,
  output,
}: {
  input: CueConfirmCardInput;
  output?: { confirmed?: boolean; ok?: boolean; message?: string } | undefined;
}) {
  const badge = LEGACY_ACTION_LABELS[input.action];
  const message = output?.message ?? (output?.confirmed === false ? "已取消本次操作" : "历史确认记录");
  const ok = output ? output.confirmed !== false && output.ok !== false : false;
  return (
    <div className="max-w-[560px] rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]/80 px-4 py-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[var(--m2-ink)]">{input.title}</span>
        <span className="rounded-full bg-[var(--m2-paper-2)] px-2 py-0.5 text-[10px] text-[var(--m2-ink-3)]">
          {badge}
        </span>
      </div>
      <div
        className={`mt-1 inline-flex items-center gap-1.5 ${
          ok ? "text-[var(--m2-accent-text)]" : "text-[var(--m2-ink-3)]"
        }`}
      >
        {ok ? <CheckCircle2 size={12} aria-hidden="true" /> : <Clock size={12} aria-hidden="true" />}
        <span>{message}</span>
      </div>
    </div>
  );
}
