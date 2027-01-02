"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Film,
  LoaderCircle,
  Pencil,
  Plus,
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
    conditional?: boolean | undefined;
  };
  output?: { ok?: boolean; status?: string; playable?: boolean; message?: string } | undefined;
  approval?: { id: string; approved?: boolean; reason?: string } | undefined;
  errorText?: string | undefined;
}

const TOOL_ACTIONS: Record<CueApprovalToolName, { badge: string; cta: string; editableReason: boolean; canPickDrive: false }> = {
  acquireMovie: { badge: "电影", cta: "确认获取电影", editableReason: false, canPickDrive: false },
  acquireSeries: { badge: "全剧 · 含后续新集", cta: "确认追更", editableReason: false, canPickDrive: false },
  replaceSource: { badge: "换更高清版本", cta: "确认立即换源", editableReason: true, canPickDrive: false },
  fetchSubtitles: { badge: "自动配中文字幕", cta: "确认导入字幕", editableReason: false, canPickDrive: false },
  mountUploadedSubtitle: { badge: "挂载上传的字幕", cta: "确认挂载字幕", editableReason: false, canPickDrive: false },
};

const BRAND_ICON_FILES: Readonly<Record<string, string>> = {
  pan115: "pan115",
  quark: "quark",
  uc: "uc",
  pan123: "pan123",
  guangya: "guangya",
  tianyi: "tianyi",
  pikpak: "pikpak",
};

export interface ApprovalDecisionOverrides {
  reason?: string | undefined;
  storageId?: string | undefined;
}

function actionDetails(item: PendingApprovalCardItem) {
  const { seasonNumber: season, episodeNumber: episode } = item.input;
  const part = episode && season !== undefined ? `第 ${season} 季第 ${episode} 集` : "";
  if (item.toolName === "acquireSeries" && episode) {
    return { ...TOOL_ACTIONS.acquireSeries, badge: "单集补缺", cta: "确认补这一集", scope: part || "需要核实季号" };
  }
  return {
    ...TOOL_ACTIONS[item.toolName],
    scope: part || TOOL_ACTIONS[item.toolName].badge,
  };
}

export interface ApprovalDisplayState {
  phase:
    | "pending"
    | "sending"
    | "waiting_siblings"
    | "waiting_host"
    | "queued"
    | "playable"
    | "already_tracked"
    | "declined"
    | "expired"
    | "no_source"
    | "partial"
    | "failed"
    | "uncertain";
  stateLabel: string;
  tone: "ok" | "dim" | "warn" | "bad";
  description: string;
}

/** Pure in-place status classifier (R4.02). Never labels queued/dispatched work as landed/playable. */
export function describeApprovalState(
  item: PendingApprovalCardItem,
  isHistoricalMessage: boolean,
  isActiveStream: boolean,
  hasPendingSiblings = false,
): ApprovalDisplayState {
  if (item.state === "approval-requested") {
    return isHistoricalMessage
      ? { phase: "expired", stateLabel: "已过期", tone: "dim", description: "已跳过，对话已继续，没有改动片库。" }
      : { phase: "pending", stateLabel: "待确认", tone: "dim", description: "" };
  }
  if (item.state === "output-denied" || item.approval?.approved === false) {
    const raw = item.approval?.reason?.trim();
    const expired = Boolean(raw && /过期/.test(raw));
    return {
      phase: expired ? "expired" : "declined",
      stateLabel: expired ? "已过期" : "已取消",
      tone: "dim",
      description: raw || "这次先不追，没有改动片库。",
    };
  }
  if (item.state === "approval-responded" && item.approval?.approved === true) {
    if (hasPendingSiblings && !isHistoricalMessage) {
      return { phase: "waiting_siblings", stateLabel: "待一并交办", tone: "dim", description: "已选择确认 · 待其余待确认项处理后一并执行。" };
    }
    if (!isHistoricalMessage && isActiveStream) {
      return { phase: "sending", stateLabel: "正在交办", tone: "ok", description: "正在交给主机…" };
    }
    return {
      phase: "uncertain",
      stateLabel: "待查证",
      tone: "warn",
      description: isHistoricalMessage ? "上次交办未完成（对话已继续）。" : "上次交办未完成，可点击重试。",
    };
  }
  if (item.state === "output-error") {
    return {
      phase: "uncertain",
      stateLabel: "待查证",
      tone: "bad",
      description: item.errorText?.trim() || "暂时无法核实执行结果。",
    };
  }
  const out = item.output;
  const status = out?.status;
  const msg = out?.message?.trim();
  if (status === "queued_waiting_for_peer") {
    return { phase: "waiting_host", stateLabel: "等主机上线", tone: "warn", description: msg || "请求已保存，主机上线后接手。" };
  }
  if (
    status === "queued" ||
    status === "already_queued" ||
    status === "already_running" ||
    status === "dispatched_to_peer" ||
    status === "already_running_on_peer"
  ) {
    const isPeer = status === "dispatched_to_peer" || status === "already_running_on_peer";
    return {
      phase: "queued",
      stateLabel: status === "dispatched_to_peer" ? "已交给主机" : "已排队",
      tone: "ok",
      description: msg || (isPeer ? "已交给主机处理，入库后就能看。" : "已开始处理，入库后就能看。"),
    };
  }
  if (status === "playable" || (out?.ok !== false && out?.playable === true)) {
    return { phase: "playable", stateLabel: "已入库可播", tone: "ok", description: msg || "已入库，可以直接播放。" };
  }
  if (status === "already_tracked") {
    return { phase: "already_tracked", stateLabel: "已在片库", tone: "ok", description: msg || "已在你的片库里了。" };
  }
  if (status === "no_coverage" || status === "empty") {
    return { phase: "no_source", stateLabel: "无来源", tone: "warn", description: msg || "暂未找到可用片源。" };
  }
  if (status === "partial") {
    return { phase: "partial", stateLabel: "部分完成", tone: "warn", description: msg || "仅部分内容已完成。" };
  }
  if (status === "aborted_in_flight") {
    return { phase: "uncertain", stateLabel: "待查证", tone: "warn", description: msg || "暂无法确认执行结果，已暂停重试。" };
  }
  if (status === "cancelled" || status === "denied") {
    return { phase: "declined", stateLabel: "已取消", tone: "dim", description: msg || "已取消，没有改动片库。" };
  }
  if (status === "expired") {
    return { phase: "expired", stateLabel: "已过期", tone: "dim", description: msg || "确认已过期，未执行。" };
  }
  if (out?.ok === false) {
    return { phase: "failed", stateLabel: "未完成", tone: "bad", description: msg || "未能完成这次交办。" };
  }
  return { phase: "queued", stateLabel: "已处理", tone: "ok", description: msg || "已交给主机处理。" };
}

function CardPoster({ src, alt }: { src: string | null; alt: string }) {
  if (!src) {
    return (
      <div className="cue-card-poster cue-card-poster-empty" aria-hidden="true">
        <Film size={24} />
      </div>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} className="cue-card-poster" />
  );
}

/** R4.01 558px poster confirmation / in-place receipt card.
 * Enforces `canPickDrive: false` — never renders a drive picker or falls back to a default drive. */
export function CueApprovalDeck({
  items,
  isHistoricalMessage,
  isActiveStream = false,
  drives,
  disabled,
  onApprove,
  onReject,
  onRetryInterrupted,
}: {
  items: PendingApprovalCardItem[];
  isHistoricalMessage: boolean;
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
  const decisionCooldownRef = useRef<number>(0);
  const heldDecisionKeysRef = useRef<Set<string>>(new Set());
  const awaitingKeyReleaseRef = useRef<boolean>(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        heldDecisionKeysRef.current.add(e.key);
        if (e.repeat && awaitingKeyReleaseRef.current) e.preventDefault();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        heldDecisionKeysRef.current.delete(e.key);
        if (heldDecisionKeysRef.current.size === 0) awaitingKeyReleaseRef.current = false;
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
      if (heldDecisionKeysRef.current.size > 0) awaitingKeyReleaseRef.current = true;

      if (kind === "reject") {
        onReject(item, item.toolName === "acquireSeries" && !item.input.episodeNumber ? "这次先不追，没有改动片库。" : "已取消，没有执行。");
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

  useEffect(() => {
    if (pendingItems.length <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) return;
      if (e.key === "ArrowLeft") setActiveIndex((idx) => (idx - 1 + pendingItems.length) % pendingItems.length);
      else if (e.key === "ArrowRight") setActiveIndex((idx) => (idx + 1) % pendingItems.length);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingItems.length]);

  const resolveExplicitDrive = (item: PendingApprovalCardItem) => {
    const explicitId = item.input.storageId?.trim();
    if (!explicitId) return null;
    const found = drives.find((d) => d.id === explicitId);
    if (!found) return null;
    const brandFile = found.provider ? BRAND_ICON_FILES[found.provider] : undefined;
    return { label: found.label, brandSrc: brandFile ? `/brands/${brandFile}.svg` : null };
  };

  return (
    <div className="cue-card-stack">
      {settledItems.map((item) => {
        const meta = actionDetails(item);
        const poster = tmdbImageUrl(item.input.posterPath ?? null, "w342");
        const view = describeApprovalState(item, isHistoricalMessage, isActiveStream, pendingItems.length > 0);
        const explicitDrive = view.phase === "declined" || view.phase === "expired" ? null : resolveExplicitDrive(item);
        const isSettled = view.phase !== "sending";
        const toneCls = view.tone === "ok" ? "" : ` ${view.tone}`;
        const canRetry = view.phase === "uncertain" && item.state === "approval-responded" && !isHistoricalMessage && Boolean(onRetryInterrupted);

        return (
          <div
            key={item.toolCallId}
            data-action-card=""
            data-step={view.phase}
            className={`cue-card${isSettled ? " settled" : ""}`}
          >
            {poster ? (
              <div className="poster-haze" aria-hidden="true" style={{ backgroundImage: `url(${poster})` }} />
            ) : null}
            <CardPoster src={poster} alt={item.input.title} />
            <div className="cue-card-body">
              <div className="between">
                <h2>{item.input.title}</h2>
                {view.phase !== "sending" ? (
                  <span className={`state${toneCls}`} role="status">
                    <i aria-hidden="true" />
                    {view.stateLabel}
                  </span>
                ) : null}
              </div>
              {view.phase !== "sending" ? <p>{view.description}</p> : null}
              {explicitDrive || (view.phase !== "declined" && view.phase !== "expired") ? (
                <div className="drive-choice">
                  {explicitDrive ? (
                    <span className="drive-choice-brand">
                      {explicitDrive.brandSrc ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={explicitDrive.brandSrc} alt="" />
                      ) : null}
                      <span>{explicitDrive.label}</span>
                    </span>
                  ) : null}
                  {view.phase !== "declined" && view.phase !== "expired" ? (
                    <span className="drive-choice-scope">{meta.scope}</span>
                  ) : null}
                </div>
              ) : null}
              {view.phase === "sending" ? (
                <div className="sending" role="status">
                  <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
                  正在交给主机…
                </div>
              ) : null}
              {canRetry ? (
                <div className="decision">
                  <Button variant="secondary" size="sm" disabled={disabled} onClick={onRetryInterrupted}>
                    重试执行
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        );
      })}

      {currentPending ? (() => {
        const meta = actionDetails(currentPending);
        const explicitDrive = resolveExplicitDrive(currentPending);
        const poster = tmdbImageUrl(currentPending.input.posterPath ?? null, "w342");
        const reasonValue = editingReasonById[currentPending.approvalId] ?? currentPending.input.reason;
        const isEditingReason = Boolean(editingOpenById[currentPending.approvalId]);
        const mediaLabel = currentPending.toolName === "acquireSeries" && !currentPending.input.episodeNumber
          ? "追更"
          : meta.badge;
        let subtitleScope = "";
        if (currentPending.input.episodeCode) {
          subtitleScope = ` · ${currentPending.input.episodeCode}`;
        } else if (currentPending.input.mediaType !== "movie" && currentPending.input.seasonNumber !== undefined) {
          subtitleScope = ` · 第 ${currentPending.input.seasonNumber} 季`;
        }
        const summaryParts = [currentPending.input.year, mediaLabel].filter(Boolean).join("　·　");
        const trimmedReason = reasonValue.trim();
        const yearPrefix = currentPending.input.year
          ? new RegExp(`^${currentPending.input.year}(?:\\s*[·•|｜—]\\s*|\\s+-\\s+|\\s+)`)
          : null;
        const displayReason = yearPrefix && trimmedReason.startsWith(String(currentPending.input.year))
          ? trimmedReason.replace(yearPrefix, "").trim()
          : reasonValue;
        const hasVisibleReason = displayReason.trim().length > 0 && displayReason.trim() !== String(currentPending.input.year ?? "");
        const scopeLabel = currentPending.toolName === "mountUploadedSubtitle"
          ? `将挂载 ${currentPending.input.attachmentIds?.length ?? 1} 个字幕文件${subtitleScope}`
          : currentPending.input.conditional === true
            ? `${meta.scope} · 有源才收`
            : meta.scope;

        return (
          <div
            data-action-card=""
            data-step="pending"
            className="cue-card"
            role="region"
            aria-label="影伴操作确认卡片"
          >
            {poster ? (
              <div className="poster-haze" aria-hidden="true" style={{ backgroundImage: `url(${poster})` }} />
            ) : null}
            <CardPoster src={poster} alt={currentPending.input.title} />
            <div className="cue-card-body">
              <div className="between">
                <h2>{currentPending.input.title}</h2>
                {pendingItems.length > 1 ? (
                  <div className="cue-deck-pager">
                    <button
                      type="button"
                      aria-label="上一条待确认"
                      onClick={() => setActiveIndex((idx) => (idx - 1 + pendingItems.length) % pendingItems.length)}
                    >
                      <ChevronLeft size={12} aria-hidden="true" />
                    </button>
                    <span className="m2-tabular px-1">{clampedIndex + 1} / {pendingItems.length}</span>
                    <button
                      type="button"
                      aria-label="下一条待确认"
                      onClick={() => setActiveIndex((idx) => (idx + 1) % pendingItems.length)}
                    >
                      <ChevronRight size={12} aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
              </div>
              <p>{summaryParts}</p>

              <div className="drive-choice">
                {explicitDrive ? (
                  <span className="drive-choice-brand">
                    {explicitDrive.brandSrc ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={explicitDrive.brandSrc} alt="" />
                    ) : null}
                    <span>{explicitDrive.label}</span>
                  </span>
                ) : null}
                <span className="drive-choice-scope">
                  {scopeLabel}
                </span>
              </div>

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
              ) : hasVisibleReason && (meta.editableReason || trimmedReason !== "确认后将立即执行此操作") ? (
                <div className="cue-card-reason">
                  <p>{displayReason}</p>
                  {meta.editableReason ? (
                    <button
                      type="button"
                      className="cue-card-edit-btn"
                      onClick={() =>
                        setEditingOpenById((prev) => ({
                          ...prev,
                          [currentPending.approvalId]: true,
                        }))
                      }
                    >
                      <Pencil size={11} aria-hidden="true" />
                      修改说明
                    </button>
                  ) : null}
                </div>
              ) : meta.editableReason ? (
                <div className="cue-card-reason">
                  <button
                    type="button"
                    className="cue-card-edit-btn"
                    onClick={() =>
                      setEditingOpenById((prev) => ({
                        ...prev,
                        [currentPending.approvalId]: true,
                      }))
                    }
                  >
                    <Pencil size={11} aria-hidden="true" />
                    修改说明
                  </button>
                </div>
              ) : null}

              <div className="decision">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={disabled}
                  className="button"
                  onKeyDown={(e) => {
                    if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
                  }}
                  onClick={() => handleDecision("approve", currentPending)}
                >
                  {disabled ? <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
                  {meta.cta}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  className="button"
                  onKeyDown={(e) => {
                    if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
                  }}
                  onClick={() => handleDecision("reject", currentPending)}
                >
                  {currentPending.toolName === "acquireSeries" && !currentPending.input.episodeNumber ? "先不追" : "暂不执行"}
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
  acquire_movie: "开始获取",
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
  const poster = tmdbImageUrl(input.posterPath ?? null, "w342");
  const badge = LEGACY_ACTION_LABELS[input.action];
  const message = output?.message ?? (output?.confirmed === false ? "已取消本次操作" : "历史确认记录");
  const ok = output ? output.confirmed !== false && output.ok !== false : false;
  return (
    <div className="cue-card settled" data-action-card="" data-step={ok ? "queued" : "declined"}>
      <CardPoster src={poster} alt={input.title} />
      <div className="cue-card-body">
        <div className="between">
          <h2>{input.title}</h2>
          <span className={`state${ok ? "" : " dim"}`}>
            <i aria-hidden="true" />
            {badge}
          </span>
        </div>
        <p>{message}</p>
      </div>
    </div>
  );
}
