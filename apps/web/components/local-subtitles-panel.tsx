"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Search, Subtitles, Trash2, Upload } from "lucide-react";
import type { AssrtCandidate, MediaType } from "@media-track/workflow";
import type { LocalSubtitleClientItem } from "../lib/subtitle-api-auth";

interface LocalSubtitlesPanelProps {
  tmdbId: number;
  mediaType: MediaType;
  titleName: string;
  initialSubtitles: LocalSubtitleClientItem[];
  hasAssrtToken: boolean;
  /** Tracked season numbers (for TV/anime auto-matching). */
  seasons: number[];
  /** Episode options (e.g. ["S01E01", "S01E02", ...]) for explicit single-episode binding. */
  episodes: string[];
}

const INITIAL_VISIBLE = 12;

function subtitleSourceLabel(source?: string): string {
  if (source === "xunlei") return "迅雷";
  if (source === "subdl") return "SubDL";
  if (source === "assrt") return "伪射手";
  return "上传";
}

function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function LocalSubtitlesPanel(props: LocalSubtitlesPanelProps) {
  return (
    <LocalSubtitlesPanelInner
      key={`${props.mediaType}:${props.tmdbId}`}
      {...props}
    />
  );
}

function LocalSubtitlesPanelInner({
  tmdbId,
  mediaType,
  titleName,
  initialSubtitles,
  hasAssrtToken,
  seasons,
  episodes,
}: LocalSubtitlesPanelProps) {
  const [subtitles, setSubtitles] = useState<LocalSubtitleClientItem[]>(initialSubtitles);
  const [showAll, setShowAll] = useState(false);
  const [targetEpisode, setTargetEpisode] = useState<string>("auto");
  const [uploading, setUploading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [query, setQuery] = useState(titleName);
  const [searching, setSearching] = useState(false);
  const [candidates, setCandidates] = useState<AssrtCandidate[] | null>(null);
  const [importingId, setImportingId] = useState<number | null>(null);

  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mutationBusyRef = useRef(false);

  const mutating = uploading || importingId !== null || deletingId !== null;
  const isMovie = mediaType === "movie";
  const singleSeason = seasons.length === 1 ? seasons[0] : undefined;

  useEffect(() => {
    if (!mutationBusyRef.current) {
      setSubtitles(initialSubtitles);
    }
  }, [initialSubtitles]);

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || mutationBusyRef.current) return;
    mutationBusyRef.current = true;
    setNotice(null);
    setUploading(true);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("tmdbId", String(tmdbId));
      form.append("mediaType", mediaType);
      if (seasons.length > 0) {
        form.append("allowedSeasons", seasons.join(","));
      }
      if (!isMovie) {
        if (targetEpisode !== "auto") {
          form.append("episodeCode", targetEpisode);
          const m = /^S(\d{2,})E/i.exec(targetEpisode);
          if (m) form.append("seasonNumber", String(Number(m[1])));
        } else if (singleSeason !== undefined) {
          form.append("seasonNumber", String(singleSeason));
        }
      }
      const res = await fetch("/api/subtitles", { method: "POST", body: form });
      const data = (await res.json()) as {
        ok?: boolean;
        landedCount?: number;
        deduplicatedCount?: number;
        skippedCount?: number;
        subtitles?: LocalSubtitleClientItem[];
        error?: string;
      };
      if (Array.isArray(data.subtitles)) {
        setSubtitles(data.subtitles);
      }
      if (!res.ok || !data.ok) {
        setNotice({ kind: "error", text: data.error ?? "字幕上传失败" });
      } else {
        const dupNote = data.deduplicatedCount ? `（其中 ${data.deduplicatedCount} 条已存在）` : "";
        const skipNote = data.skippedCount ? `，跳过 ${data.skippedCount} 个未匹配文件` : "";
        setNotice({
          kind: "ok",
          text: `已保存 ${data.landedCount ?? 1} 条字幕到本地卷${dupNote}${skipNote}，虚拟 Emby 立即生效。`,
        });
      }
    } catch {
      setNotice({ kind: "error", text: "网络异常，字幕上传失败" });
    } finally {
      mutationBusyRef.current = false;
      setUploading(false);
    }
  }

  async function handleAssrtSearch(event: React.FormEvent) {
    event.preventDefault();
    const q = query.trim();
    if (!q) return;
    setNotice(null);
    setSearching(true);
    try {
      const qs = new URLSearchParams({
        q,
        tmdbId: String(tmdbId),
        mediaType,
      });
      if (!isMovie) {
        if (targetEpisode !== "auto") {
          const m = /^S(\d{1,})E(\d{1,})/i.exec(targetEpisode);
          if (m) {
            qs.set("seasonNumber", String(Number(m[1])));
            qs.set("episodeNumber", String(Number(m[2])));
          }
        } else if (singleSeason !== undefined) {
          qs.set("seasonNumber", String(singleSeason));
        }
      }
      const res = await fetch(`/api/subtitles/assrt?${qs.toString()}`);
      const data = (await res.json()) as { candidates?: AssrtCandidate[]; error?: string };
      if (!res.ok) {
        setNotice({ kind: "error", text: data.error ?? "搜索失败" });
        setCandidates(null);
      } else {
        setCandidates(data.candidates ?? []);
      }
    } catch {
      setNotice({ kind: "error", text: "无法连接在线字幕搜索接口" });
    } finally {
      setSearching(false);
    }
  }

  async function handleAssrtImport(cand: AssrtCandidate) {
    if (mutationBusyRef.current) return;
    mutationBusyRef.current = true;
    setNotice(null);
    setImportingId(cand.id);
    try {
      const payload: Record<string, unknown> = {
        candidateId: cand.id,
        ...(cand.source ? { source: cand.source } : {}),
        ...(cand.externalId ? { externalId: cand.externalId } : {}),
        ...(cand.title ? { filenameHint: cand.title } : {}),
        tmdbId,
        mediaType,
        ...(seasons.length > 0 ? { allowedSeasons: seasons } : {}),
      };
      if (!isMovie) {
        if (targetEpisode !== "auto") {
          payload["episodeCode"] = targetEpisode;
          const m = /^S(\d{2,})E/i.exec(targetEpisode);
          if (m) payload["seasonNumber"] = Number(m[1]);
        } else if (singleSeason !== undefined) {
          payload["seasonNumber"] = singleSeason;
        }
      }
      const res = await fetch("/api/subtitles/assrt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        landedCount?: number;
        deduplicatedCount?: number;
        skippedCount?: number;
        episodes?: string[];
        subtitles?: LocalSubtitleClientItem[];
        warning?: string;
        error?: string;
      };
      if (Array.isArray(data.subtitles)) {
        setSubtitles(data.subtitles);
      }
      if (!res.ok || !data.ok) {
        setNotice({ kind: "error", text: data.error ?? "导入字幕失败" });
      } else {
        const epCount = data.episodes?.length ?? 0;
        const epNote = !isMovie && epCount > 0 ? `，覆盖 ${epCount} 集` : "";
        const skipNote = data.skippedCount ? `，跳过/失败 ${data.skippedCount} 个文件` : "";
        const warnNote = data.warning ? `（${data.warning}）` : "";
        setNotice({
          kind: "ok",
          text: `已导入 ${data.landedCount ?? 0} 条字幕到本地卷${epNote}${skipNote}，虚拟 Emby 立即生效。${warnNote}`,
        });
      }
    } catch {
      setNotice({ kind: "error", text: "网络异常，导入字幕失败" });
    } finally {
      mutationBusyRef.current = false;
      setImportingId(null);
    }
  }

  async function handleDelete(id: string) {
    if (mutationBusyRef.current) return;
    mutationBusyRef.current = true;
    setNotice(null);
    setDeletingId(id);
    try {
      const res = await fetch(`/api/subtitles/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setNotice({ kind: "error", text: data.error ?? "删除失败" });
      } else {
        setSubtitles((prev) => prev.filter((item) => item.id !== id));
      }
    } catch {
      setNotice({ kind: "error", text: "网络异常，删除失败" });
    } finally {
      mutationBusyRef.current = false;
      setDeletingId(null);
    }
  }

  const visible = showAll ? subtitles : subtitles.slice(0, INITIAL_VISIBLE);
  const hiddenCount = subtitles.length - visible.length;

  return (
    <div className="hub-subtitles">
      <details className="local-subtitles-panel">
        <summary>
          <Subtitles size={14} aria-hidden className="local-subtitles-icon" />
          <span>
            {subtitles.length > 0
              ? `外挂字幕 · 已保存 ${subtitles.length} 条（本地持久化 · 六盘通用）`
              : "外挂字幕 · 搜索在线字幕或上传本地字幕"}
          </span>
        </summary>

        <div className="local-subtitles-body">
          <div className="local-subtitles-toolbar">
            {!isMovie && episodes.length > 0 ? (
              <label className="local-subtitles-target">
                <span>目标集数</span>
                <select
                  value={targetEpisode}
                  onChange={(e) => setTargetEpisode(e.target.value)}
                  disabled={mutating}
                >
                  <option value="auto">按文件名自动匹配（适合整季/压缩包）</option>
                  {episodes.map((code) => (
                    <option key={code} value={code}>
                      仅绑定到 {code}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}

            <input
              ref={fileInputRef}
              type="file"
              accept=".srt,.ass,.ssa,.vtt,.sup,.zip"
              onChange={handleFileChange}
              hidden
            />
            <button
              type="button"
              className="secondary-button local-subtitles-upload-btn"
              onClick={() => fileInputRef.current?.click()}
              disabled={mutating}
            >
              <Upload size={13} aria-hidden />
              {uploading ? "上传处理中…" : "上传字幕 / ZIP"}
            </button>
          </div>

          {hasAssrtToken ? (
            <form className="local-subtitles-search" onSubmit={handleAssrtSearch}>
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="输入片名搜索在线字幕（迅雷免 Key / 伪射手 / SubDL）…"
                aria-label="搜索在线字幕"
              />
              <button type="submit" className="secondary-button" disabled={searching || !query.trim()}>
                <Search size={13} aria-hidden />
                {searching ? "搜索中…" : "搜字幕"}
              </button>
            </form>
          ) : (
            <p className="local-subtitles-hint">
              在 <Link href="/settings?tab=services">设置页 → 字幕来源</Link> 开启迅雷免 Key 字幕源，或填入免费 assrt.net / SubDL 密钥后可一键搜索导入；上方本地上传随时可用。
            </p>
          )}

          {notice ? (
            <p className={`local-subtitles-notice is-${notice.kind}`} role="status">
              {notice.text}
            </p>
          ) : null}

          {candidates !== null ? (
            <div className="local-subtitles-candidates">
              {candidates.length === 0 ? (
                <p className="local-subtitles-empty">未搜到匹配的字幕候选，试试换原名或精简关键词。</p>
              ) : (
                <ul className="local-subtitles-candidate-list">
                  {candidates.map((cand) => (
                    <li key={cand.id} className="local-subtitles-candidate">
                      <div className="local-subtitles-candidate-meta">
                        <span className="local-subtitles-candidate-title">{cand.title}</span>
                        <span className="local-subtitles-candidate-tags">
                          {cand.source ? (
                            <span className="local-subtitles-pill">{subtitleSourceLabel(cand.source)}</span>
                          ) : null}
                          {cand.lang ? <span className="local-subtitles-pill">{cand.lang}</span> : null}
                          {cand.voteScore !== undefined ? <span>★{cand.voteScore}</span> : null}
                          {cand.releaseSite ? <span>{cand.releaseSite}</span> : null}
                          {cand.uploadTime ? <span>{cand.uploadTime.slice(0, 10)}</span> : null}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="secondary-button local-subtitles-import-btn"
                        disabled={mutating}
                        onClick={() => handleAssrtImport(cand)}
                      >
                        {importingId === cand.id ? "导入中…" : "导入本地"}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}

          {subtitles.length > 0 ? (
            <ul className="local-subtitles-list">
              {visible.map((item) => (
                <li key={item.id} className="local-subtitle-row">
                  <div className="local-subtitle-row-main">
                    {!isMovie ? <span className="local-subtitles-ep">{item.episodeCode}</span> : null}
                    <span className="local-subtitles-pill">{item.title}</span>
                    <span className="local-subtitles-ext">{item.ext.toUpperCase()}</span>
                    <span className="local-subtitle-filename" title={item.fileName}>
                      {item.fileName}
                    </span>
                    <small className="local-subtitle-meta">
                      {formatBytesCompact(item.sizeBytes)} · {subtitleSourceLabel(item.source)}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="local-subtitle-delete"
                    aria-label={`删除字幕 ${item.fileName}`}
                    disabled={mutating}
                    onClick={() => handleDelete(item.id)}
                  >
                    <Trash2 size={13} aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="local-subtitles-empty">
              暂无本地外挂字幕（若网盘视频旁自带外挂字幕，虚拟 Emby 仍会自动发现并加载）。
            </p>
          )}

          {hiddenCount > 0 ? (
            <button
              type="button"
              className="memory-notes-more"
              onClick={() => setShowAll(true)}
            >
              再显示 {hiddenCount} 条字幕
            </button>
          ) : null}
        </div>
      </details>
    </div>
  );
}
