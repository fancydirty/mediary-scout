"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Download, Loader2, Search, Trash2, Upload } from "lucide-react";
import type { AssrtCandidate } from "@media-track/workflow";
import type { MediaSheetSubtitle } from "../../app/api/media/[tmdbId]/route";
import type { LocalSubtitleClientItem } from "../../lib/subtitle-api-auth";
import { subtitleLabel } from "../../lib/subtitle-selection";
import { Button } from "../ui/button";

interface Props {
  tmdbId: number;
  title: string;
  mediaType: "movie" | "tv" | "anime";
  seasonNumber: number;
  episodeNumber: number;
  episodeNumbers: number[];
  subtitles: MediaSheetSubtitle[];
  desktop: boolean;
  tracksForEpisode: (episode: number) => MediaSheetSubtitle[];
  isDemo: boolean;
  storageId?: string | undefined;
  onReload: () => void;
  onDefault: (sub: MediaSheetSubtitle, enabled: boolean) => void;
  onCloseSheet: () => void;
}

function codeFor(season: number, episode: number) {
  return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

type ResponseData = {
  ok?: boolean;
  error?: string;
  subtitles?: LocalSubtitleClientItem[];
  candidates?: AssrtCandidate[];
  landedCount?: number;
  skippedCount?: number;
  deduplicatedCount?: number;
  warning?: string;
  ambiguous?: unknown[];
  unmatched?: unknown[];
};

export function SubtitleManager({
  tmdbId,
  title,
  mediaType,
  seasonNumber,
  episodeNumber,
  episodeNumbers,
  subtitles: playingTracks,
  tracksForEpisode,
  desktop,
  isDemo,
  storageId,
  onReload,
  onDefault,
  onCloseSheet,
}: Props) {
  const [details, setDetails] = useState<LocalSubtitleClientItem[]>([]);
  const [query, setQuery] = useState(title);
  const [matches, setMatches] = useState<AssrtCandidate[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [needsSettings, setNeedsSettings] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const [target, setTarget] = useState(episodeNumber);
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const series = mediaType !== "movie";
  const displayedEpisode = target || episodeNumber;
  const subtitles = displayedEpisode === episodeNumber ? playingTracks : tracksForEpisode(displayedEpisode);
  const scope = series ? { seasonNumber, allowedSeasons: [seasonNumber] } : {};
  const targetCode = series && target ? codeFor(seasonNumber, target) : undefined;

  useEffect(() => {
    if (isDemo) return;
    const ctrl = new AbortController();
    const params = new URLSearchParams({ tmdbId: String(tmdbId), mediaType });
    void fetch(`/api/subtitles?${params}`, { cache: "no-store", signal: ctrl.signal })
      .then(async (response) => (response.ok ? ((await response.json()) as ResponseData) : null))
      .then((result) => {
        if (!ctrl.signal.aborted && result?.subtitles) setDetails(result.subtitles);
      })
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [tmdbId, mediaType, isDemo]);

  async function request(action: string, path: string, init: RequestInit, track?: MediaSheetSubtitle) {
    if (pending.current) return;
    if (isDemo) {
      setNotice("演示模式无法更改字幕。");
      return;
    }
    pending.current = true;
    setBusy(action);
    setNotice("");
    setNeedsSettings(false);
    setConfirm(undefined);
    try {
      const response = await fetch(path, { ...init, cache: "no-store" });
      const data = (await response.json().catch(() => null)) as ResponseData | null;
      if (!response.ok || !data || data.ok === false) {
        const ambiguous = data?.ambiguous?.length || data?.unmatched?.length;
        if (series && ambiguous) setNotice("没能确认集号，请选中对应的一集再导入单个文件。");
        else if (response.status === 422 && data?.skippedCount) setNotice("这份字幕没有匹配的剧集或有效台词，请换一份。");
        else if (action === "search" && response.status === 400) {
          setNeedsSettings(true);
          setNotice("请先连接字幕来源。");
        } else setNotice(response.status === 413 ? "字幕文件过大。" : "字幕处理失败，请重试或换一个文件。");
        return;
      }
      if (action === "search") {
        if (data.warning) setNotice(data.warning);
        setMatches(data.warning && !data.candidates?.length ? null : data.candidates ?? []);
        return;
      }
      if (track && init.method === "PATCH") {
        if (displayedEpisode === episodeNumber) onDefault(track, !track.userDefault);
        setNotice(track.userDefault ? "已恢复自动选择。" : desktop ? "下次播放将优先使用这份字幕。" : "已保存默认字幕。");
      } else if (init.method === "DELETE") {
        setNotice("已移除这份字幕。");
      } else {
        if (data.subtitles) setDetails(data.subtitles);
        const count = data.landedCount ?? 0;
        const skipped = data.skippedCount ?? 0;
        setNotice(
          [
            count ? `已导入 ${count} 份字幕` : "未找到匹配的字幕",
            skipped ? `跳过 ${skipped} 份` : "",
            data.deduplicatedCount ? `${data.deduplicatedCount} 份已存在` : "",
          ]
            .filter(Boolean)
            .join("，"),
        );
        setMatches(null);
      }
      onReload();
    } catch {
      setNotice("暂时无法连接字幕服务，请稍后重试。");
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  function upload(file: File) {
    const form = new FormData();
    form.set("file", file);
    form.set("tmdbId", String(tmdbId));
    form.set("mediaType", mediaType);
    if (series) {
      form.set("seasonNumber", String(seasonNumber));
      form.set("allowedSeasons", String(seasonNumber));
      // Archives carry their own coordinates. Never stamp every entry with one episode.
      if (targetCode && !file.name.toLowerCase().endsWith(".zip")) form.set("episodeCode", targetCode);
    }
    void request("upload", "/api/subtitles", { method: "POST", body: form });
  }

  function search() {
    if (!query.trim()) return;
    setMatches(null);
    const params = new URLSearchParams({ q: query.trim(), tmdbId: String(tmdbId), mediaType });
    if (series) {
      params.set("seasonNumber", String(seasonNumber));
      if (target) params.set("episodeNumber", String(target));
    }
    void request("search", `/api/subtitles/assrt?${params}`, {});
  }

  function importCandidate(candidate: AssrtCandidate) {
    void request("import" + candidate.id, "/api/subtitles/assrt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        candidateId: candidate.id,
        source: candidate.source,
        externalId: candidate.externalId,
        filenameHint: candidate.title,
        tmdbId,
        mediaType,
        ...scope,
        matchEpisodeCode: targetCode,
      }),
    });
  }

  return (
    <section aria-label="查找与管理字幕" className="flex min-w-0 flex-col gap-3">
      {series && (
        <select
          className="m2-select w-full text-[13px]"
          disabled={!!busy}
          aria-label="字幕目标集数"
          value={target}
          onChange={(event) => {
            setTarget(Number(event.target.value));
            setMatches(null);
            setNotice("");
          }}
        >
          <option value={0}>第 {seasonNumber} 季 · 按集号匹配</option>
          {episodeNumbers.map((n) => (
            <option value={n} key={n}>
              第 {seasonNumber} 季 · 第 {n} 集
            </option>
          ))}
        </select>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          search();
        }}
        className="flex min-w-0 items-center gap-2"
      >
        <input
          className="m2-input min-w-0 flex-1 text-[13px]"
          aria-label="字幕片名"
          placeholder="片名或原名"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setMatches(null);
          }}
          disabled={!!busy}
        />
        <Button type="submit" variant="secondary" size="sm" disabled={!!busy || !query.trim()}>
          {busy === "search" ? <Loader2 size={15} className="animate-spin" /> : <Search size={15} />}在线查找
        </Button>
      </form>
      <input
        hidden
        ref={picker}
        type="file"
        accept=".srt,.ass,.ssa,.vtt,.sup,.zip"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) upload(file);
        }}
      />
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={!!busy}
        className="min-h-10"
        onClick={() => picker.current?.click()}
      >
        {busy === "upload" ? <Loader2 size={16} className="animate-spin" /> : <Upload size={16} />}上传本地字幕
      </Button>
      {notice && (
        <div role="status" className="text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
          {notice}
          {needsSettings && (
            <Link
              onClick={onCloseSheet}
              href={`/settings?tab=drives${storageId ? `&w=${encodeURIComponent(storageId)}` : ""}#subtitle-sources`}
              className="ml-1 text-[var(--m2-accent-text)] underline"
            >
              前往设置
            </Link>
          )}
        </div>
      )}
      {matches && (
        <div>
          <div className="flex items-center justify-between gap-2 text-[13px] text-[var(--m2-ink-2)]">
            <span>{matches.length ? `找到 ${matches.length} 份字幕` : "未找到字幕，试试影片原名"}</span>
            <Button variant="ghost" size="sm" onClick={() => setMatches(null)}>
              收起
            </Button>
          </div>
          {matches.map((candidate) => (
            <div key={`${candidate.source}-${candidate.id}`} className="flex items-center gap-2 py-2">
              <div className="min-w-0 flex-1">
                <p className="m-0 line-clamp-2 break-all text-[13px]" title={candidate.title}>
                  {candidate.title}
                </p>
                <p className="m-0 mt-1 text-xs text-[var(--m2-ink-2)]">
                  {[candidate.lang, candidate.releaseSite, candidate.uploadTime?.slice(0, 10)].filter(Boolean).join(" · ")}
                </p>
              </div>
              <Button variant="ghost" size="sm" disabled={!!busy} onClick={() => importCandidate(candidate)}>
                {busy === "import" + candidate.id ? "导入中" : "导入"}
              </Button>
            </div>
          ))}
        </div>
      )}
      {!!subtitles.length && (
        <details open={desktop}>
          <summary className="cursor-pointer py-2 text-[13px] font-semibold">
            {series ? `管理第 ${displayedEpisode} 集字幕` : "管理已有字幕"} · {subtitles.length}
          </summary>
          {subtitles.map((track) => {
            const file = details.find((d) => d.id === track.id);
            const name = file?.fileName || track.displayTitle;
            const path = `/api/subtitles/${encodeURIComponent(track.id)}`;
            return (
              <div key={track.id} className="flex min-w-0 items-center gap-1 py-1">
                <div className="min-w-0 flex-1" title={name}>
                  <p className="m-0 truncate text-[13px]">
                    {subtitleLabel(track)} · {track.ext.toUpperCase()}
                  </p>
                  <p className="m-0 mt-0.5 truncate text-xs text-[var(--m2-ink-2)]">
                    {track.source === "drive" ? "随片字幕" : name}
                  </p>
                </div>
                {confirm === track.id ? (
                  <div className="flex gap-1">
                    <Button variant="ghost" size="sm" onClick={() => setConfirm(undefined)}>
                      取消
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      className="text-danger"
                      onClick={() => void request(track.id, path, { method: "DELETE" })}
                    >
                      确认删除
                    </Button>
                  </div>
                ) : (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="px-1.5 text-xs"
                      disabled={!!busy}
                      aria-pressed={!!track.userDefault}
                      onClick={() =>
                        void request(
                          track.id,
                          path,
                          {
                            method: "PATCH",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ isDefault: !track.userDefault }),
                          },
                          track,
                        )
                      }
                    >
                      {track.userDefault ? "取消默认" : "设为默认"}
                    </Button>
                    {!isDemo && (
                      <a
                        href={path}
                        download={name}
                        title="下载字幕"
                        aria-label={`下载字幕 ${name}`}
                        className="grid size-9 place-items-center rounded-full hover:bg-[var(--m2-paper-3)]"
                      >
                        <Download size={16} />
                      </a>
                    )}
                    {track.deletable && (
                      <button
                        type="button"
                        title="删除字幕"
                        aria-label={`删除字幕 ${name}`}
                        onClick={() => setConfirm(track.id)}
                        disabled={!!busy}
                        className="grid size-9 cursor-pointer place-items-center rounded-full hover:bg-[var(--m2-danger-soft)] hover:text-[var(--m2-danger)]"
                      >
                        <Trash2 size={15} />
                      </button>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </details>
      )}
    </section>
  );
}
