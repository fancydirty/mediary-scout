"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown, Download, Loader2, Search, Subtitles, Trash2, Upload } from "lucide-react";
import type { AssrtCandidate } from "@media-track/workflow";
import type { MediaSheetSubtitle } from "../../app/api/media/[tmdbId]/route";
import type { DetailView, TitleHubSeason } from "../../lib/library-catalog";
import type { LocalSubtitleClientItem } from "../../lib/subtitle-api-auth";
import { Button } from "../ui/button";
import { episodeNumFromCode } from "./playback-target";

const INITIAL_VISIBLE_SUBTITLES = 8;

function normalizeSubtitleScopeKey(seasonNumber: number, episodeCode: string): string {
  const cleaned = episodeCode.trim().toUpperCase();
  const epMatch = /^(?:S\d{1,3})?E(\d{1,4})$/i.exec(cleaned);
  const normCode = epMatch ? `E${String(Number(epMatch[1])).padStart(2, "0")}` : cleaned;
  return `${Math.trunc(seasonNumber)}:${normCode}`;
}

function formatSubtitleLang(language: string): string {
  const norm = language.trim().toLowerCase();
  if (!norm || norm === "und") return "未知语言";
  if (norm === "chi" || norm === "zho" || norm === "zh" || norm === "chs" || norm === "cht" || norm.startsWith("zh-")) {
    return "中文";
  }
  if (norm === "eng" || norm === "en" || norm.startsWith("en-")) return "英文";
  if (norm === "jpn" || norm === "ja") return "日语";
  if (norm === "kor" || norm === "ko") return "韩语";
  if (norm === "fre" || norm === "fra" || norm === "fr") return "法语";
  if (norm === "ger" || norm === "deu" || norm === "de") return "德语";
  if (norm === "spa" || norm === "es") return "西语";
  return norm.toUpperCase();
}

function formatSubtitleSource(source?: string): string {
  if (source === "connector") return "连接器字幕";
  if (source === "xunlei") return "迅雷字幕";
  if (source === "subdl") return "SubDL";
  if (source === "assrt") return "在线源";
  if (source === "upload") return "本地上传";
  return "外挂字幕";
}

function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitizeSubtitleNotice(message: string): string {
  return message
    .replace(/assrt\.net/gi, "在线字幕源")
    .replace(/\bassrt\b/gi, "在线字幕源")
    .replace(/虚拟\s*Emby/gi, "播放器");
}

export interface SubtitleSectionProps {
  view: DetailView;
  mediaType: "movie" | "tv" | "anime";
  isDemo: boolean;
  storageId?: string | undefined;
  currentSeasonObj: TitleHubSeason | null;
  trackedSeasons: number[];
  effectiveSubtitles: MediaSheetSubtitle[];
  subtitleDetailsById: Record<string, LocalSubtitleClientItem>;
  webPlayScope: { seasonNumber: number; episodeNumber: number } | null;
  onApplyReturnedSubtitles: (rows: LocalSubtitleClientItem[] | undefined) => void;
  onDeleteLocalSubtitleOptimistic: (id: string) => void;
  onDefaultSubtitleSaved: (targetScope: string, nextDefaultId: string, nextIsDefault: boolean, switchLive: boolean) => void;
  onReloadSheet: () => void;
  onCloseSheet: () => void;
  onToast: (message: string) => void;
}

export function SubtitleSection({
  view,
  mediaType,
  isDemo,
  storageId,
  currentSeasonObj,
  trackedSeasons,
  effectiveSubtitles,
  subtitleDetailsById,
  webPlayScope,
  onApplyReturnedSubtitles,
  onDeleteLocalSubtitleOptimistic,
  onDefaultSubtitleSaved,
  onReloadSheet,
  onCloseSheet,
  onToast,
}: SubtitleSectionProps) {
  const [expanded, setExpanded] = useState(false);
  const [subScopeFilter, setSubScopeFilter] = useState<"season" | "all">("season");
  const [showAllSubtitles, setShowAllSubtitles] = useState(false);
  const [subTargetEpisode, setSubTargetEpisode] = useState<string>("auto");
  const [subUploading, setSubUploading] = useState(false);
  const [subSettingDefaultId, setSubSettingDefaultId] = useState<string | null>(null);
  const [subDeletingId, setSubDeletingId] = useState<string | null>(null);
  const [subQuery, setSubQuery] = useState(view.title);
  const [subSearching, setSubSearching] = useState(false);
  const [subCandidates, setSubCandidates] = useState<AssrtCandidate[] | null>(null);
  const [subImportingId, setSubImportingId] = useState<number | null>(null);
  const [subNotice, setSubNotice] = useState<{ kind: "ok" | "error"; text: string; showSettingsLink?: boolean } | null>(
    null,
  );
  const subFileInputRef = useRef<HTMLInputElement | null>(null);
  const subMutationBusyRef = useRef(false);

  useEffect(() => {
    setSubQuery(view.title);
    setExpanded(false);
    setSubScopeFilter("season");
    setShowAllSubtitles(false);
    setSubTargetEpisode("auto");
    setSubCandidates(null);
    setSubNotice(null);
  }, [view.tmdbId, view.title]);

  const currentSeasonEpisodeCodes = useMemo(
    () => (currentSeasonObj ? currentSeasonObj.episodes.map((ep) => ep.episodeCode) : []),
    [currentSeasonObj],
  );

  useEffect(() => {
    if (subTargetEpisode !== "auto" && !currentSeasonEpisodeCodes.includes(subTargetEpisode)) {
      setSubTargetEpisode("auto");
    }
  }, [currentSeasonEpisodeCodes, subTargetEpisode]);

  const seasonSubtitles = useMemo(() => {
    if (view.kind === "movie" || !currentSeasonObj) return effectiveSubtitles;
    return effectiveSubtitles.filter((s) => s.seasonNumber === currentSeasonObj.seasonNumber);
  }, [currentSeasonObj, effectiveSubtitles, view.kind]);

  const hasOtherSeasonSubtitles =
    view.kind === "tv" && effectiveSubtitles.length > seasonSubtitles.length;
  const displayedSubtitlesPool =
    view.kind === "tv" && subScopeFilter === "season" ? seasonSubtitles : effectiveSubtitles;
  const visibleSubtitles = showAllSubtitles
    ? displayedSubtitlesPool
    : displayedSubtitlesPool.slice(0, INITIAL_VISIBLE_SUBTITLES);
  const hiddenSubtitlesCount = Math.max(0, displayedSubtitlesPool.length - visibleSubtitles.length);
  const subMutating =
    subUploading || subImportingId !== null || subSettingDefaultId !== null || subDeletingId !== null;
  const isOpen = expanded || subNotice !== null || subCandidates !== null;

  const handleSubFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || subMutationBusyRef.current) return;
    if (isDemo) {
      onToast("演示站仅展示界面，自部署后可上传本地外挂字幕");
      return;
    }
    subMutationBusyRef.current = true;
    setExpanded(true);
    setSubNotice(null);
    setSubUploading(true);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("tmdbId", String(view.tmdbId));
      form.append("mediaType", mediaType);
      if (trackedSeasons.length > 0) {
        form.append("allowedSeasons", trackedSeasons.join(","));
      }
      if (view.kind === "tv") {
        if (subTargetEpisode !== "auto") {
          form.append("episodeCode", subTargetEpisode);
          const m = /^S(\d{1,3})E/i.exec(subTargetEpisode);
          if (m) form.append("seasonNumber", String(Number(m[1])));
          else if (currentSeasonObj) form.append("seasonNumber", String(currentSeasonObj.seasonNumber));
        } else if (currentSeasonObj) {
          form.append("seasonNumber", String(currentSeasonObj.seasonNumber));
        }
      }
      const res = await fetch("/api/subtitles", { method: "POST", body: form });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        landedCount?: number;
        deduplicatedCount?: number;
        skippedCount?: number;
        ambiguous?: Array<{ fileName: string; candidates: string[]; reason: string }>;
        unmatched?: Array<{ fileName: string; reason: string }>;
        subtitles?: LocalSubtitleClientItem[];
        error?: string;
      };
      onApplyReturnedSubtitles(data.subtitles);
      const uncertainCount = (data.ambiguous?.length ?? 0) + (data.unmatched?.length ?? 0);
      if (!res.ok || !data.ok) {
        const msg =
          view.kind === "tv" && uncertainCount > 0
            ? `${uncertainCount} 个文件无法确定是哪一集，已跳过；可在下拉中指定集数后重新导入。`
            : sanitizeSubtitleNotice(data.error ?? "字幕上传失败");
        setSubNotice({ kind: "error", text: msg });
        onToast(msg);
      } else {
        const dupNote = data.deduplicatedCount ? `（其中 ${data.deduplicatedCount} 份已存在）` : "";
        const otherSkipped = Math.max(0, (data.skippedCount ?? 0) - uncertainCount);
        const skipNote = otherSkipped > 0 ? `，跳过 ${otherSkipped} 个非本季文件` : "";
        const uncertainNote =
          view.kind === "tv" && uncertainCount > 0
            ? ` ${uncertainCount} 个文件无法确定是哪一集，已跳过；可在下拉中指定集数后重新导入。`
            : "";
        const msg = `已挂载 ${data.landedCount ?? 1} 份外挂字幕${dupNote}${skipNote}，播放器立即生效。${uncertainNote}`;
        setSubNotice({ kind: "ok", text: msg });
        onToast(
          uncertainCount > 0 && view.kind === "tv"
            ? `已挂载 ${data.landedCount ?? 1} 份字幕，${uncertainCount} 个文件需指定集数`
            : `已挂载 ${data.landedCount ?? 1} 份外挂字幕`,
        );
        onReloadSheet();
      }
    } catch {
      setSubNotice({ kind: "error", text: "网络异常，字幕上传失败" });
      onToast("网络异常，字幕上传失败");
    } finally {
      subMutationBusyRef.current = false;
      setSubUploading(false);
    }
  };

  const handleOnlineSubSearch = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isDemo) {
      onToast("演示站仅展示界面，自部署后可在线搜字幕并一键挂载");
      return;
    }
    const q = subQuery.trim();
    if (!q) return;
    setExpanded(true);
    setSubNotice(null);
    setSubSearching(true);
    try {
      const qs = new URLSearchParams({
        q,
        tmdbId: String(view.tmdbId),
        mediaType,
      });
      if (view.kind === "tv") {
        if (subTargetEpisode !== "auto") {
          const m = /^S(\d{1,3})E(\d{1,4})/i.exec(subTargetEpisode);
          if (m) {
            qs.set("seasonNumber", String(Number(m[1])));
            qs.set("episodeNumber", String(Number(m[2])));
          }
        } else if (currentSeasonObj) {
          qs.set("seasonNumber", String(currentSeasonObj.seasonNumber));
        }
      }
      const res = await fetch(`/api/subtitles/assrt?${qs.toString()}`, { cache: "no-store" });
      const data = (await res.json().catch(() => ({}))) as {
        candidates?: AssrtCandidate[];
        error?: string;
      };
      if (!res.ok) {
        const rawErr = data.error ?? "在线搜字幕失败";
        const needsSettings = rawErr.includes("设置页") || rawErr.includes("均已关闭");
        setSubNotice({
          kind: "error",
          text: sanitizeSubtitleNotice(rawErr),
          showSettingsLink: needsSettings,
        });
        setSubCandidates(null);
      } else {
        setSubCandidates(data.candidates ?? []);
      }
    } catch {
      setSubNotice({ kind: "error", text: "暂时无法连接在线字幕搜索服务" });
    } finally {
      setSubSearching(false);
    }
  };

  const handleOnlineSubImport = async (cand: AssrtCandidate) => {
    if (subMutationBusyRef.current) return;
    if (isDemo) {
      onToast("演示站仅展示界面，自部署后可一键挂载字幕");
      return;
    }
    subMutationBusyRef.current = true;
    setSubNotice(null);
    setSubImportingId(cand.id);
    try {
      const body: Record<string, unknown> = {
        candidateId: cand.id,
        ...(cand.source ? { source: cand.source } : {}),
        ...(cand.externalId ? { externalId: cand.externalId } : {}),
        ...(cand.title ? { filenameHint: cand.title } : {}),
        tmdbId: view.tmdbId,
        mediaType,
        ...(trackedSeasons.length > 0 ? { allowedSeasons: trackedSeasons } : {}),
      };
      if (view.kind === "tv") {
        if (subTargetEpisode !== "auto") {
          body["episodeCode"] = subTargetEpisode;
          const m = /^S(\d{1,3})E/i.exec(subTargetEpisode);
          if (m) body["seasonNumber"] = Number(m[1]);
          else if (currentSeasonObj) body["seasonNumber"] = currentSeasonObj.seasonNumber;
        } else if (currentSeasonObj) {
          body["seasonNumber"] = currentSeasonObj.seasonNumber;
        }
      }
      const res = await fetch("/api/subtitles/assrt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        landedCount?: number;
        skippedCount?: number;
        episodes?: string[];
        ambiguous?: Array<{ fileName: string; candidates: string[]; reason: string }>;
        unmatched?: Array<{ fileName: string; reason: string }>;
        subtitles?: LocalSubtitleClientItem[];
        warning?: string;
        error?: string;
      };
      onApplyReturnedSubtitles(data.subtitles);
      const uncertainCount = (data.ambiguous?.length ?? 0) + (data.unmatched?.length ?? 0);
      if (!res.ok || !data.ok) {
        const msg =
          view.kind === "tv" && uncertainCount > 0
            ? `${uncertainCount} 个文件无法确定是哪一集，已跳过；可在下拉中指定集数后重新导入。`
            : sanitizeSubtitleNotice(data.error ?? "挂载字幕失败");
        setSubNotice({ kind: "error", text: msg });
        onToast(msg);
      } else {
        const epCount = data.episodes?.length ?? 0;
        const epNote = view.kind === "tv" && epCount > 0 ? `，覆盖 ${epCount} 集` : "";
        const otherSkipped = Math.max(0, (data.skippedCount ?? 0) - uncertainCount);
        const skipNote = otherSkipped > 0 ? `，跳过 ${otherSkipped} 个未匹配文件` : "";
        const uncertainNote =
          view.kind === "tv" && uncertainCount > 0
            ? ` ${uncertainCount} 个文件无法确定是哪一集，已跳过；可在下拉中指定集数后重新导入。`
            : "";
        const warnNote = data.warning ? `（${sanitizeSubtitleNotice(data.warning)}）` : "";
        const msg = `已挂载 ${data.landedCount ?? 0} 份字幕${epNote}${skipNote}，播放器立即生效。${uncertainNote}${warnNote}`;
        setSubNotice({ kind: "ok", text: msg });
        onToast(`已挂载 ${data.landedCount ?? 0} 份字幕`);
        onReloadSheet();
      }
    } catch {
      setSubNotice({ kind: "error", text: "网络异常，挂载字幕失败" });
      onToast("网络异常，挂载字幕失败");
    } finally {
      subMutationBusyRef.current = false;
      setSubImportingId(null);
    }
  };

  const handleDeleteSubtitle = async (id: string) => {
    if (subMutationBusyRef.current) return;
    if (isDemo) {
      onToast("演示站仅展示界面，自部署后可管理外挂字幕");
      return;
    }
    subMutationBusyRef.current = true;
    setSubNotice(null);
    setSubDeletingId(id);
    try {
      const res = await fetch(`/api/subtitles/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        const msg = sanitizeSubtitleNotice(data.error ?? "删除字幕失败");
        setSubNotice({ kind: "error", text: msg });
        onToast(msg);
      } else {
        onDeleteLocalSubtitleOptimistic(id);
        onToast("已删除外挂字幕");
        onReloadSheet();
      }
    } catch {
      setSubNotice({ kind: "error", text: "网络异常，删除字幕失败" });
      onToast("网络异常，删除字幕失败");
    } finally {
      subMutationBusyRef.current = false;
      setSubDeletingId(null);
    }
  };

  const handleSetDefaultSubtitle = async (sub: MediaSheetSubtitle) => {
    if (subMutationBusyRef.current) return;
    const isPlayingScope = Boolean(
      webPlayScope &&
        (view.kind === "movie" ||
          (sub.seasonNumber === webPlayScope.seasonNumber &&
            episodeNumFromCode(sub.episodeCode) === webPlayScope.episodeNumber)),
    );
    if (isDemo) {
      if (isPlayingScope && sub.ext !== "sup") {
        const targetScope = normalizeSubtitleScopeKey(sub.seasonNumber, sub.episodeCode);
        onDefaultSubtitleSaved(targetScope, sub.id, true, true);
      }
      onToast("演示站仅展示界面，自部署后可保存跨设备默认字幕");
      return;
    }
    subMutationBusyRef.current = true;
    setSubNotice(null);
    setSubSettingDefaultId(sub.id);
    try {
      const res = await fetch(`/api/subtitles/${encodeURIComponent(sub.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isDefault: true }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        id?: string;
        isDefault?: boolean;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        const msg = sanitizeSubtitleNotice(data.error ?? "设置默认字幕失败");
        setSubNotice({ kind: "error", text: msg });
        onToast(msg);
        return;
      }
      const targetScope = normalizeSubtitleScopeKey(sub.seasonNumber, sub.episodeCode);
      const nextDefaultId = data.id ?? sub.id;
      const nextIsDefault = data.isDefault !== false;
      onDefaultSubtitleSaved(targetScope, nextDefaultId, nextIsDefault, isPlayingScope && sub.ext !== "sup");
      onToast("已设为默认字幕（跨设备与播放器同步生效）");
    } catch {
      setSubNotice({ kind: "error", text: "网络异常，设置默认字幕失败" });
      onToast("网络异常，设置默认字幕失败");
    } finally {
      subMutationBusyRef.current = false;
      setSubSettingDefaultId(null);
    }
  };

  return (
    <section
      data-testid="sheet-subtitles-section"
      aria-label="外挂字幕管理"
      className="mt-6 border-t border-[var(--m2-rule-subtle)] pt-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="m2-tabular flex items-center gap-2 text-xs text-[var(--m2-ink-2)]">
          <Subtitles size={15} className="shrink-0 text-[var(--m2-ink-2)]" aria-hidden="true" />
          <h3 className="m-0 text-sm font-semibold tracking-[-0.01em] text-[var(--m2-ink)]">外挂字幕</h3>
          <span className="text-[var(--m2-ink-3)]" aria-hidden="true">
            ·
          </span>
          <span>{effectiveSubtitles.length > 0 ? `已挂 ${effectiveSubtitles.length} 份` : "未挂载"}</span>
        </div>

        <Button
          variant="ghost"
          size="sm"
          aria-expanded={isOpen}
          onClick={() => {
            if (isOpen) {
              setSubNotice(null);
              setSubCandidates(null);
              setExpanded(false);
            } else {
              setExpanded(true);
            }
          }}
        >
          <span>{isOpen ? "收起管理" : "展开管理"}</span>
          <ChevronDown
            size={14}
            aria-hidden="true"
            className={`transition-transform duration-150 ${isOpen ? "rotate-180" : ""}`}
          />
        </Button>
      </div>

      {isOpen ? (
        <div className="mt-3">
          {view.kind === "tv" && currentSeasonObj && hasOtherSeasonSubtitles ? (
            <div className="mb-2.5 flex justify-end">
              <div
                className="flex items-center gap-1 rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] p-[2px]"
                role="group"
                aria-label="筛选字幕范围"
              >
                <button
                  type="button"
                  aria-pressed={subScopeFilter === "season"}
                  onClick={() => {
                    setSubScopeFilter("season");
                    setShowAllSubtitles(false);
                  }}
                  className={`m2-tabular h-[26px] cursor-pointer rounded-full px-2.5 text-[11px] font-medium transition-[background-color,color] duration-150 ${
                    subScopeFilter === "season"
                      ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                      : "text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                  }`}
                >
                  第 {currentSeasonObj.seasonNumber} 季 ({seasonSubtitles.length})
                </button>
                <button
                  type="button"
                  aria-pressed={subScopeFilter === "all"}
                  onClick={() => {
                    setSubScopeFilter("all");
                    setShowAllSubtitles(false);
                  }}
                  className={`m2-tabular h-[26px] cursor-pointer rounded-full px-2.5 text-[11px] font-medium transition-[background-color,color] duration-150 ${
                    subScopeFilter === "all"
                      ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                      : "text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                  }`}
                >
                  全部 ({effectiveSubtitles.length})
                </button>
              </div>
            </div>
          ) : null}

          <div className="divide-y divide-[var(--m2-rule-subtle)] overflow-hidden rounded-[14px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)]">
            <div className="space-y-2.5 p-3.5">
              <div className="flex flex-wrap items-center gap-2">
                {view.kind === "tv" && currentSeasonEpisodeCodes.length > 0 ? (
                  <select
                    aria-label="字幕目标集数"
                    value={subTargetEpisode}
                    onChange={(e) => setSubTargetEpisode(e.target.value)}
                    disabled={subMutating}
                    className="m2-select min-h-9 w-auto min-w-[160px] flex-1 py-1.5 text-xs sm:max-w-[260px]"
                  >
                    <option value="auto">
                      第 {currentSeasonObj?.seasonNumber ?? 1} 季 · 按文件名自动匹配
                    </option>
                    {currentSeasonEpisodeCodes.map((code) => (
                      <option key={code} value={code}>
                        仅绑定到 {code}
                      </option>
                    ))}
                  </select>
                ) : null}

                <input
                  ref={subFileInputRef}
                  type="file"
                  accept=".srt,.ass,.ssa,.vtt,.sup,.zip"
                  onChange={(e) => void handleSubFileChange(e)}
                  hidden
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={subMutating}
                  onClick={() => {
                    if (isDemo) {
                      onToast("演示站仅展示界面，自部署后可上传本地外挂字幕");
                      return;
                    }
                    subFileInputRef.current?.click();
                  }}
                >
                  <Upload size={13} aria-hidden="true" />
                  {subUploading ? "上传处理中…" : "上传本地字幕"}
                </Button>
              </div>

              <form onSubmit={(e) => void handleOnlineSubSearch(e)} className="flex items-center gap-2">
                <input
                  type="text"
                  value={subQuery}
                  onChange={(e) => setSubQuery(e.target.value)}
                  placeholder="输入片名或英文原名在线搜字幕…"
                  aria-label="在线搜字幕"
                  className="m2-input min-h-9 flex-1 py-1.5 text-xs"
                />
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  disabled={subSearching || subMutating || !subQuery.trim()}
                >
                  {subSearching ? (
                    <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Search size={13} aria-hidden="true" />
                  )}
                  {subSearching ? "搜索中…" : "在线搜字幕"}
                </Button>
              </form>

              {subNotice ? (
                <div
                  role="status"
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-[10px] px-3 py-2 text-xs ${
                    subNotice.kind === "ok"
                      ? "bg-[var(--m2-ok-soft)] text-[var(--m2-accent-text)]"
                      : "bg-[var(--m2-danger-soft)] text-[var(--m2-danger)]"
                  }`}
                >
                  <span>{subNotice.text}</span>
                  {subNotice.showSettingsLink ? (
                    <Link
                      href={
                        storageId
                          ? `/settings?tab=drives&w=${encodeURIComponent(storageId)}#subtitle-sources`
                          : "/settings?tab=drives#subtitle-sources"
                      }
                      onClick={onCloseSheet}
                      className="font-medium underline underline-offset-2"
                    >
                      前往设置开启
                    </Link>
                  ) : null}
                </div>
              ) : null}
            </div>

            {subCandidates !== null ? (
              <div className="px-3.5 py-3">
                <div className="flex items-center justify-between text-xs text-[var(--m2-ink-2)]">
                  <span className="m2-tabular">
                    {subCandidates.length > 0
                      ? `找到 ${subCandidates.length} 个在线字幕候选`
                      : "未找到匹配的在线字幕，试试换英文原名或精简关键词"}
                  </span>
                  <button
                    type="button"
                    onClick={() => setSubCandidates(null)}
                    className="cursor-pointer text-[11px] text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
                  >
                    收起结果
                  </button>
                </div>

                {subCandidates.length > 0 ? (
                  <div className="mt-2.5 max-h-[220px] divide-y divide-[var(--m2-rule-subtle)] overflow-y-auto border-t border-[var(--m2-rule-subtle)]">
                    {subCandidates.map((cand) => (
                      <div
                        key={`${cand.source ?? "online"}-${cand.id}-${cand.externalId ?? ""}`}
                        className="flex items-center justify-between gap-3 py-2.5 last:pb-0"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-[var(--m2-ink)]" title={cand.title}>
                            {cand.title}
                          </div>
                          <div className="m2-tabular mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--m2-ink-3)]">
                            {cand.source ? (
                              <span className="rounded-full bg-[var(--m2-paper-2)] px-2 py-0.5 text-[10px] text-[var(--m2-ink-2)]">
                                {formatSubtitleSource(cand.source)}
                              </span>
                            ) : null}
                            {cand.lang ? <span>{cand.lang}</span> : null}
                            {cand.voteScore !== undefined ? <span>★ {cand.voteScore}</span> : null}
                            {cand.releaseSite ? <span className="truncate">{cand.releaseSite}</span> : null}
                            {cand.uploadTime ? <span>{cand.uploadTime.slice(0, 10)}</span> : null}
                          </div>
                        </div>
                        <Button
                          variant="secondary"
                          size="sm"
                          className="h-8 shrink-0 px-3 text-xs"
                          disabled={subMutating}
                          onClick={() => void handleOnlineSubImport(cand)}
                        >
                          {subImportingId === cand.id ? "挂载中…" : "一键挂载"}
                        </Button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {visibleSubtitles.length > 0 ? (
              <div className="divide-y divide-[var(--m2-rule-subtle)]">
                {visibleSubtitles.map((sub) => {
                  const detail = subtitleDetailsById[sub.id];
                  const fallbackStem = sub.displayTitle.replace(/\s*\([A-Z0-9]+\).*$/, "").trim() || "subtitle";
                  const fileName = detail?.fileName ?? `${fallbackStem}.${sub.ext}`;
                  const sizeText = detail ? formatBytesCompact(detail.sizeBytes) : "";
                  const sourceLabel =
                    sub.source === "drive"
                      ? "网盘随片"
                      : detail
                        ? formatSubtitleSource(detail.source)
                        : "外挂字幕";
                  const langLabel = formatSubtitleLang(sub.language);
                  const isPlayingScope = Boolean(
                    webPlayScope &&
                      (view.kind === "movie" ||
                        (sub.seasonNumber === webPlayScope.seasonNumber &&
                          episodeNumFromCode(sub.episodeCode) === webPlayScope.episodeNumber)),
                  );

                  return (
                    <div key={sub.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          {view.kind === "tv" ? (
                            <span className="m2-tabular shrink-0 rounded-md bg-[var(--m2-paper-2)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--m2-ink-2)]">
                              {sub.episodeCode}
                            </span>
                          ) : null}
                          <span className="truncate text-[13px] font-medium text-[var(--m2-ink)]" title={fileName}>
                            {detail?.fileName ?? sub.displayTitle}
                          </span>
                          {sub.isDefault ? (
                            <span className="m2-badge m2-badge-ok shrink-0 py-0.5 text-[10px]">默认</span>
                          ) : null}
                        </div>
                        <div className="m2-tabular mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--m2-ink-3)]">
                          <span>{langLabel}</span>
                          <span aria-hidden="true">·</span>
                          <span className="uppercase">.{sub.ext}</span>
                          <span aria-hidden="true">·</span>
                          <span>{sourceLabel}</span>
                          {sizeText ? (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{sizeText}</span>
                            </>
                          ) : null}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {!sub.isDefault ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2.5 text-[11px]"
                            disabled={subMutating}
                            title={
                              sub.ext === "sup"
                                ? "图形字幕仅桌面与外部播放器支持，点击设为默认"
                                : isPlayingScope
                                  ? "切换为当前播放字幕并设为默认"
                                  : "设为默认字幕"
                            }
                            onClick={() => void handleSetDefaultSubtitle(sub)}
                          >
                            {subSettingDefaultId === sub.id
                              ? "保存中…"
                              : isPlayingScope && sub.ext !== "sup"
                                ? "切换"
                                : "设默认"}
                          </Button>
                        ) : null}

                        {isDemo ? (
                          <button
                            type="button"
                            aria-label={`下载字幕 ${fileName}`}
                            title="下载字幕"
                            onClick={() => onToast("演示站仅展示界面，自部署后可下载外挂字幕")}
                            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
                          >
                            <Download size={13} aria-hidden="true" />
                          </button>
                        ) : (
                          <a
                            href={`/api/subtitles/${encodeURIComponent(sub.id)}`}
                            download={fileName}
                            aria-label={`下载字幕 ${fileName}`}
                            title="下载字幕"
                            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
                          >
                            <Download size={13} aria-hidden="true" />
                          </a>
                        )}

                        {sub.deletable ? (
                          <button
                            type="button"
                            aria-label={`删除字幕 ${fileName}`}
                            title="删除字幕"
                            disabled={subMutating}
                            onClick={() => void handleDeleteSubtitle(sub.id)}
                            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-danger-soft)] hover:text-[var(--m2-danger)] disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            {subDeletingId === sub.id ? (
                              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                            ) : (
                              <Trash2 size={13} aria-hidden="true" />
                            )}
                          </button>
                        ) : (
                          <span className="rounded bg-[var(--m2-paper-2)] px-1.5 py-1 text-[10px] text-[var(--m2-ink-3)]">
                            随片
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="m-0 px-3.5 py-3 text-xs text-[var(--m2-ink-3)]">
                {view.kind === "tv" && currentSeasonObj && subScopeFilter === "season" && hasOtherSeasonSubtitles
                  ? `第 ${currentSeasonObj.seasonNumber} 季暂无外挂字幕（其他季共有 ${effectiveSubtitles.length} 份，可切换到「全部」查看）。`
                  : "暂无外挂字幕。可上传本地 .srt / .ass / .vtt / .sup / .zip，或在上方直接在线搜字幕挂载。"}
              </p>
            )}
          </div>

          {hiddenSubtitlesCount > 0 ? (
            <div className="mt-2.5 flex justify-center">
              <Button variant="ghost" size="sm" onClick={() => setShowAllSubtitles(true)}>
                展开其余 {hiddenSubtitlesCount} 份字幕
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
