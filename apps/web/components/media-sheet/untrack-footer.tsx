"use client";

import { useEffect, useState, useTransition } from "react";
import { Ellipsis, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { untrackTitleAction } from "../../app/actions";
import type { DetailView, TitleHubSeason } from "../../lib/library-catalog";
import { runAction } from "../../lib/run-action";
import * as Popover from "@radix-ui/react-popover";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { Button } from "../ui/button";

export interface UntrackFooterProps {
  missingMenu?: { canRemove: boolean; checking: boolean; onRecheck: () => void } | undefined;
  view: DetailView;
  isDemo: boolean;
  storageId?: string | undefined;
  viewScope?: string | undefined;
  currentSeasonObj: TitleHubSeason | null;
  trackedSeasons: number[];
  onCloseAfterFullUntrack: () => void;
  onSeasonUntracked: () => void;
  onRefreshRouter: () => void;
  onToast: (message: string) => void;
}

export function UntrackFooter({
  missingMenu,
  view,
  isDemo,
  storageId,
  viewScope,
  currentSeasonObj,
  trackedSeasons,
  onCloseAfterFullUntrack,
  onSeasonUntracked,
  onRefreshRouter,
  onToast,
}: UntrackFooterProps) {
  const [untrackConfirming, setUntrackConfirming] = useState(false);
  const [untrackScope, setUntrackScope] = useState<"title" | "season">("title");
  const [untrackDeleteFiles, setUntrackDeleteFiles] = useState(false);
  const [untrackError, setUntrackError] = useState<string | null>(null);
  const [untracking, startUntrackTransition] = useTransition();

  useEffect(() => {
    setUntrackConfirming(false);
    setUntrackScope("title");
    setUntrackDeleteFiles(false);
    setUntrackError(null);
  }, [view.tmdbId]);

  const handleConfirmUntrack = () => {
    if (isDemo) {
      setUntrackConfirming(false);
      setUntrackDeleteFiles(false);
      onToast("演示站仅展示界面，自部署后可取消片库追踪");
      return;
    }
    const targetSeasonNumber =
      view.kind === "tv" && untrackScope === "season" && currentSeasonObj?.tracked
        ? currentSeasonObj.seasonNumber
        : undefined;
    const deleteDriveFiles = untrackDeleteFiles;
    setUntrackError(null);
    startUntrackTransition(async () => {
      const outcome = await runAction(
        () =>
          untrackTitleAction({
            tmdbId: view.tmdbId,
            storageId,
            viewScope,
            mediaKind: view.kind === "movie" ? "movie" : "tv",
            ...(targetSeasonNumber !== undefined ? { seasonNumber: targetSeasonNumber } : {}),
            ...(deleteDriveFiles ? { deleteDriveFiles: true } : {}),
          }),
        (msg) => {
          setUntrackError(msg);
          setUntrackConfirming(false);
          setUntrackDeleteFiles(false);
          onToast(msg);
          onRefreshRouter();
        },
      );
      if (!outcome.ok) return;
      const result = outcome.value;
      if (result.status === "untracked") {
        onToast(result.message);
        const hasPartialFailure = Boolean(
          result.fileCleanup?.drives.some(
            (d) => d.outcome !== "deleted" && d.outcome !== "skipped_no_directory",
          ),
        );
        if (targetSeasonNumber === undefined) {
          setUntrackDeleteFiles(false);
          onCloseAfterFullUntrack();
        } else {
          setUntrackConfirming(false);
          setUntrackDeleteFiles(false);
          if (hasPartialFailure) {
            setUntrackError(result.message);
          }
          onSeasonUntracked();
        }
        return;
      }
      setUntrackError(result.message);
      setUntrackConfirming(false);
      setUntrackDeleteFiles(false);
      onToast(result.message);
    });
  };

  const startRemoval = () => {
    setUntrackError(null);
    setUntrackScope("title");
    setUntrackDeleteFiles(false);
    setUntrackConfirming(true);
  };

  const confirmation = (
    <div className="space-y-3 rounded-[14px] bg-[var(--m2-danger-soft)]/55 p-4">
      <div>
        <p className="m-0 text-[13px] font-semibold text-[var(--m2-ink)]">
          确认从片库取消追踪《{view.title}》？
        </p>
        <p
          id="sheet-untrack-desc"
          className="mt-1 mb-0 text-xs leading-relaxed text-[var(--m2-ink-2)]"
        >
          {untrackDeleteFiles
            ? "将删除本片在各网盘中的影片文件夹（含字幕），大多数网盘可在回收站中恢复"
            : "仅移除巡影片库中的追踪记录，网盘里的视频文件会安全保留（后续重新获取可快速恢复）。"}
        </p>
      </div>

      <label className="flex cursor-pointer items-start gap-2 text-xs leading-relaxed text-[var(--m2-ink)] select-none">
        <input
          type="checkbox"
          checked={untrackDeleteFiles}
          disabled={untracking}
          aria-describedby="sheet-untrack-desc"
          onChange={(e) => setUntrackDeleteFiles(e.target.checked)}
          className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--m2-danger)] disabled:cursor-not-allowed"
        />
        <span>同时从网盘删除已入库的影片文件（移入网盘回收站）</span>
      </label>

      {view.kind === "tv" && trackedSeasons.length > 1 && currentSeasonObj?.tracked ? (
        <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="取消追踪范围">
          <button
            type="button"
            role="radio"
            aria-checked={untrackScope === "title"}
            onClick={() => setUntrackScope("title")}
            className={`h-8 cursor-pointer rounded-full border px-3 text-xs font-medium transition-colors ${
              untrackScope === "title"
                ? "border-[var(--m2-rule-strong)] bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                : "border-[var(--m2-rule-subtle)] bg-transparent text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
            }`}
          >
            整部作品（共 {trackedSeasons.length} 季）
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={untrackScope === "season"}
            onClick={() => setUntrackScope("season")}
            className={`h-8 cursor-pointer rounded-full border px-3 text-xs font-medium transition-colors ${
              untrackScope === "season"
                ? "border-[var(--m2-rule-strong)] bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                : "border-[var(--m2-rule-subtle)] bg-transparent text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
            }`}
          >
            仅第 {currentSeasonObj.seasonNumber} 季
          </button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="danger"
          size="sm"
          disabled={untracking}
          onClick={handleConfirmUntrack}
        >
          {untracking ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : null}
          {untracking
            ? untrackDeleteFiles
              ? "正在取消追踪并删除网盘文件…"
              : "确认取消追踪"
            : untrackDeleteFiles
              ? "取消追踪并删除文件"
              : "确认取消追踪"}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={untracking}
          onClick={() => {
            setUntrackConfirming(false);
            setUntrackDeleteFiles(false);
          }}
        >
          暂不取消
        </Button>
      </div>
    </div>
  );

  if (missingMenu) return (
    <>
      <Popover.Root>
        <Popover.Trigger asChild>
          <Button variant="heroGhost" size="icon" className="m2-launch-more" aria-label="更多" title="更多" disabled={missingMenu.checking}>
            {missingMenu.checking ? <Loader2 className="animate-spin" size={18} aria-hidden /> : <Ellipsis size={20} aria-hidden />}
          </Button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content align="start" sideOffset={8} collisionPadding={12} aria-label="片库操作"
            className="z-[580] w-48 rounded-2xl border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-2)] p-1.5 shadow-[var(--m2-shadow-overlay)]">
            <Popover.Close asChild>
              <Button variant="ghost" className="w-full justify-start rounded-xl px-3" onClick={missingMenu.onRecheck}>
                <RefreshCw size={16} aria-hidden />重新核对文件
              </Button>
            </Popover.Close>
            {missingMenu.canRemove && (
              <Popover.Close asChild>
                <Button variant="ghost" className="w-full justify-start rounded-xl px-3 text-[var(--m2-danger)]" onClick={startRemoval}>
                  <Trash2 size={16} aria-hidden />移出片库
                </Button>
              </Popover.Close>
            )}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      {missingMenu.canRemove && <Dialog open={untrackConfirming} onOpenChange={v => { if (!untracking) setUntrackConfirming(v); }}>
        <DialogContent aria-describedby="sheet-untrack-desc" className="z-[590] max-w-[460px] overflow-y-auto p-5" overlayClassName="z-[585]">
          <DialogTitle className="sr-only">移出片库</DialogTitle>
          {confirmation}
        </DialogContent>
      </Dialog>}
    </>
  );

  return (
    <div className="mt-5 border-t border-[var(--m2-rule-subtle)] pt-4">
      {untrackConfirming ? confirmation : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-[var(--m2-ink-3)]">
            {untrackError ?? "移除追踪不会删除网盘内的已有视频文件"}
          </span>
          <Button
            variant="ghost"
            size="sm"
            data-testid="sheet-untrack-trigger"
            disabled={untracking}
            onClick={startRemoval}
            className="text-[var(--m2-ink-3)] hover:bg-[var(--m2-danger-soft)] hover:text-[var(--m2-danger)]"
          >
            <Trash2 size={13} aria-hidden="true" />
            取消追踪
          </Button>
        </div>
      )}
    </div>
  );
}
