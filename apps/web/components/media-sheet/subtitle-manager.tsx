"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Captions, Download, Loader2, Search, Trash2, Upload } from "lucide-react";
import type { AssrtCandidate } from "@media-track/workflow";
import type { SubtitleHit } from "@media-track/workflow/sync";
import type { MediaSheetSubtitle } from "../../app/api/media/[tmdbId]/route";
import type { LocalSubtitleClientItem } from "../../lib/subtitle-api-auth";
import type { SubtitleCapabilities } from "../../lib/subtitle-service";
import { subtitleLabel } from "../../lib/subtitle-selection";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { Button } from "../ui/button";

interface Props {
  tmdbId: number;
  title: string;
  mediaType: "movie" | "tv" | "anime";
  seasonNumber: number;
  episodeNumber: number;
  episodeNumbers: number[];
  episodeInfo: (episode: number) => { name: string | null | undefined; still: string | null | undefined };
  artwork: string | null | undefined;
  viewScope?: string | undefined;
  capabilities: SubtitleCapabilities | undefined;
  subtitles: MediaSheetSubtitle[];
  desktop: boolean;
  tracksForEpisode: (episode: number) => MediaSheetSubtitle[];
  isDemo: boolean;
  storageId?: string | undefined;
  onReload: () => void;
  onDefault: (sub: MediaSheetSubtitle, enabled: boolean) => void;
  onSelect: (id: string) => void;
  onCloseSheet: () => void;
}

const codeFor = (season: number, episode: number) => "S" + String(season).padStart(2, "0") + "E" + String(episode).padStart(2, "0");
type Candidate = AssrtCandidate | SubtitleHit;
const candidateKey = (item: Candidate) => "ref" in item ? item.ref : String(item.id);
const sources = { assrt: "射手网", subdl: "SubDL", connector: "字幕连接器", xunlei: "字幕来源" };

function resolveTargetCode(series: boolean, target: number, seasonNumber: number): string | undefined {
  if (!series) return "MOVIE";
  if (target) return codeFor(seasonNumber, target);
  return undefined;
}

function formatAvailabilityMessage(cap: SubtitleCapabilities, manager: boolean): string {
  switch (cap.availability) {
    case "offline":
      return "主机暂未在线，可先上传本地字幕。";
    case "unsupported":
      return "主机暂不支持代查，可先上传本地字幕。";
    case "source_failed":
      return "字幕来源暂时不可用。";
    default:
      return manager ? "还没有连接字幕来源。" : "主机还没有连接字幕来源。";
  }
}

function formatBusyMessage(busy: string, viaHost: boolean, uploadMode: SubtitleCapabilities["uploadMode"]): string {
  if (busy === "search") return viaHost ? "主机正在查找字幕…" : "正在查找字幕…";
  if (busy === "upload" || busy.startsWith("import")) {
    return uploadMode === "host" ? "正在加入影院…" : "正在导入字幕…";
  }
  return "正在更新字幕…";
}

function formatOriginLabel(track: MediaSheetSubtitle): string {
  if (track.origin === "session") return "本机临时";
  if (track.origin === "cinema") return "影院共享";
  if (track.source === "drive") return "随片字幕";
  return "本地字幕";
}
type ResponseData = {
  ok?: boolean;
  error?: string;
  code?: string;
  capabilities?: SubtitleCapabilities;
  subtitles?: LocalSubtitleClientItem[];
  candidates?: Candidate[];
  landedCount?: number;
  skippedCount?: number;
  deduplicatedCount?: number;
  warning?: string;
  notice?: string;
  selectedId?: string;
  scope?: "session" | "cinema";
  ambiguous?: unknown[];
  unmatched?: unknown[];
};

export function SubtitleManager({
  tmdbId, title, mediaType, seasonNumber, episodeNumber, episodeNumbers, episodeInfo, artwork, viewScope,
  capabilities, subtitles: playingTracks, tracksForEpisode, desktop, isDemo, storageId, onReload, onDefault, onSelect, onCloseSheet,
}: Props) {
  const [details, setDetails] = useState<LocalSubtitleClientItem[]>([]);
  const [snapshot, setSnapshot] = useState<{ base: Props["capabilities"]; value: SubtitleCapabilities }>();
  const [query, setQuery] = useState(title);
  const [matchesState, setMatchesState] = useState<{ hostEpoch: number; items: Candidate[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [confirm, setConfirm] = useState<string>();
  const [target, setTarget] = useState(episodeNumber);
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  // A newer detail response supersedes an old focus/list response, including
  // when an open viewer loses its connection or changes roles.
  const cap = snapshot && snapshot.base === capabilities ? snapshot.value : capabilities;
  const update = (value: SubtitleCapabilities) => {
    setSnapshot({ base: capabilities, value });
    if (value.lookupMode === "none" || value.hostEpoch !== cap?.hostEpoch) {
      setMatchesState(null);
    }
  };
  const manager = cap?.canConfigureSources === true && capabilities?.canConfigureSources === true;
  const series = mediaType !== "movie";
  const displayedEpisode = target || episodeNumber;
  const episode = episodeInfo(displayedEpisode);
  const picture = tmdbImageUrl(episode.still ?? artwork, "w342", viewScope);
  const subtitles = displayedEpisode === episodeNumber ? playingTracks : tracksForEpisode(displayedEpisode);
  const targetCode = resolveTargetCode(series, target, seasonNumber);
  const viaHost = cap?.lookupMode === "host";
  const matches = cap && cap.lookupMode !== "none" && matchesState?.hostEpoch === cap.hostEpoch
    ? matchesState.items
    : null;

  useEffect(() => () => { pending.current?.abort(); }, [tmdbId, mediaType, viewScope]);
  useEffect(() => {
    if (isDemo) return;
    const ctrl = new AbortController();
    const params = new URLSearchParams({ tmdbId: String(tmdbId), mediaType });
    const refresh = () => {
      if (pending.current) return;
      const id = ++generationRef.current;
      void fetch("/api/subtitles?" + params, { cache: "no-store", signal: ctrl.signal,
        ...(viewScope ? { headers: { "X-Mediary-View": viewScope } } : {}) })
        .then(async (response) => response.ok ? await response.json() as ResponseData : null)
        .then(result => {
          if (ctrl.signal.aborted || pending.current || id !== generationRef.current) return;
          if (result?.subtitles) setDetails(result.subtitles);
          if (result?.capabilities) {
            const nextCap = result.capabilities;
            setSnapshot({ base: capabilities, value: nextCap });
            if (nextCap.lookupMode === "none") {
              setMatchesState(null);
            } else {
              setMatchesState(prev => prev && prev.hostEpoch === nextCap.hostEpoch ? prev : null);
            }
          }
        }).catch(() => undefined);
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      ctrl.abort();
      window.removeEventListener("focus", refresh);
    };
  }, [tmdbId, mediaType, isDemo, viewScope, capabilities]);

  async function request(action: string, path: string, init: RequestInit, track?: MediaSheetSubtitle) {
    if (pending.current || isDemo || !cap) return;
    const ctrl = new AbortController();
    pending.current = ctrl;
    generationRef.current += 1;
    setBusy(action);
    setNotice("");
    setConfirm(undefined);
    try {
      const headers = new Headers(init.headers);
      if (viewScope) headers.set("X-Mediary-View", viewScope);
      const response = await fetch(path, { ...init, headers, signal: ctrl.signal, cache: "no-store" });
      const data = (await response.json().catch(() => null)) as ResponseData | null;
      if (ctrl.signal.aborted) return;
      if (data?.capabilities) update(data.capabilities);
      if (!response.ok || !data || data.ok === false) {
        if (series && (data?.ambiguous?.length || data?.unmatched?.length)) {
          setNotice("没能确认集号，请选中对应的一集再导入单个文件。");
        } else if (data?.code === "unconfigured") {
          update({ ...cap, lookupMode: "none", availability: "unconfigured" });
          setMatchesState(null);
        } else if (data?.code === "offline" || data?.code === "unsupported") {
          update({ ...cap, lookupMode: "none", uploadMode: "session", availability: data.code, hostOnline: data.code !== "offline" });
          setMatchesState(null);
        } else if (data?.code && data.error) {
          setNotice(data.error);
          if (data.code === "candidate_expired") setMatchesState(null);
        } else if (response.status === 413) setNotice("字幕文件过大。");
        else if (response.status === 422) setNotice("这份字幕没有匹配的剧集或有效台词，请换一份。");
        else setNotice("字幕处理失败，请重试或换一个文件。");
        return;
      }
      if (action === "search") {
        const nextCap = data.capabilities ?? cap;
        setNotice(data.warning ?? "");
        if (nextCap.lookupMode !== "none") {
          setMatchesState({ hostEpoch: nextCap.hostEpoch, items: data.candidates ?? [] });
        } else {
          setMatchesState(null);
        }
        return;
      }
      if (track && init.method === "PATCH") {
        if (desktop || displayedEpisode === episodeNumber) onDefault(track, !track.userDefault);
        setNotice(track.userDefault ? "已恢复自动选择。" : "已设为这台设备的首选字幕。");
      } else if (init.method === "DELETE") {
        setNotice("已移除这份字幕。");
      } else {
        if (data.subtitles) setDetails(data.subtitles);
        const selected = data.subtitles?.find(row => row.id === data.selectedId);
        if (selected && (desktop || selected.ext !== "sup")) onSelect(selected.id);
        setNotice(data.notice ?? [
          data.scope === "cinema" ? "已加入影院，其他设备可同步使用" : "已导入 " + (data.landedCount ?? 0) + " 份字幕",
          data.skippedCount ? "跳过 " + data.skippedCount + " 份" : "",
          data.deduplicatedCount ? data.deduplicatedCount + " 份已存在" : "",
        ].filter(Boolean).join("，"));
        setMatchesState(null);
      }
      onReload();
    } catch {
      if (!ctrl.signal.aborted) setNotice("暂时无法连接字幕服务，请稍后重试。");
    } finally {
      if (pending.current === ctrl) pending.current = null;
      if (!ctrl.signal.aborted) setBusy(null);
    }
  }

  function upload(file: File) {
    if (!cap?.canUpload || isDemo || pending.current) return;
    const form = new FormData();
    form.set("file", file);
    form.set("tmdbId", String(tmdbId));
    form.set("mediaType", mediaType);
    form.set("seasonNumber", String(series ? seasonNumber : 0));
    if (series) form.set("allowedSeasons", String(seasonNumber));
    // Hosts keep multi-episode archive matching. A delegated archive is
    // filtered to the chosen episode, never stamped onto every entry.
    if (targetCode && (!manager || !file.name.toLowerCase().endsWith(".zip"))) form.set("episodeCode", targetCode);
    void request("upload", "/api/subtitles", { method: "POST", body: form });
  }

  function search() {
    if (!query.trim() || cap?.lookupMode === "none") return;
    setMatchesState(null);
    const params = new URLSearchParams({ q: query.trim(), tmdbId: String(tmdbId), mediaType });
    if (series) {
      params.set("seasonNumber", String(seasonNumber));
      if (target) params.set("episodeNumber", String(target));
    }
    void request("search", "/api/subtitles/assrt?" + params, {});
  }

  function importCandidate(item: Candidate) {
    const body = "ref" in item
      ? { tmdbId, mediaType, ref: item.ref, episodeCode: targetCode, seasonNumber: series ? seasonNumber : 0 }
      : { tmdbId, mediaType, candidateId: item.id, source: item.source, externalId: item.externalId, filenameHint: item.title,
          ...(series ? { seasonNumber, allowedSeasons: [seasonNumber], matchEpisodeCode: targetCode } : {}) };
    void request("import" + candidateKey(item), "/api/subtitles/assrt", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
  }

  if (isDemo || cap?.availability === "restricted") return <p className="text-sm text-[var(--m2-ink-2)]">
    {isDemo ? "演示模式下无法更改字幕。" : "当前设备无法管理字幕。"}
  </p>;
  if (!cap) return <span role="status">正在读取字幕信息…</span>;

  return (
    <section aria-label="查找与管理字幕" className="flex min-w-0 flex-col gap-4" aria-busy={!!busy}
      onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={event => {
        event.preventDefault();
        const file = event.dataTransfer.files[0];
        if (event.dataTransfer.files.length > 1) setNotice("一次请上传一个文件，多集字幕可以打成 ZIP 包。");
        else if (file) upload(file);
      }}>
      <div className="flex min-w-0 items-center gap-3 border-b border-[var(--m2-rule-subtle)] pb-4">
        {picture && (
          // eslint-disable-next-line @next/next/no-img-element
          <img key={picture} src={picture} alt="" className="h-11 w-20 shrink-0 rounded-lg object-cover"
            onError={event => { event.currentTarget.hidden = true; }} />
        )}
        <div className="min-w-0">
          <p className="m-0 truncate text-sm font-semibold">{title}</p>
          {series && <p className="m2-tabular mt-1 truncate text-xs text-[var(--m2-ink-2)]">
            {targetCode ?? "按集号匹配"}{targetCode && episode.name ? "　" + episode.name : ""}
          </p>}
        </div>
      </div>
      {series && (
        <select className="m2-select w-full text-[13px] font-medium" disabled={!!busy}
          aria-label="字幕目标集数" value={target} onChange={event => {
            setTarget(Number(event.target.value));
            setMatchesState(null);
            setConfirm(undefined);
            setNotice("");
          }}>
          {manager && <option value={0}>第 {seasonNumber} 季 · 按集号匹配</option>}
          {episodeNumbers.map(n => (
            <option value={n} key={n}>第 {seasonNumber} 季 · 第 {n} 集　{episodeInfo(n).name}</option>
          ))}
        </select>
      )}
      {cap.lookupMode !== "none" ? (
        <form onSubmit={event => { event.preventDefault(); search(); }} className="flex min-w-0 flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2 text-sm font-semibold">
            {viaHost ? <>
              <span>由主机查找</span>
              <span className="text-xs font-medium text-[var(--m2-accent-text)]">
                <span className="mr-1.5 inline-block size-1.5 rounded-full bg-current align-middle" aria-hidden />主机在线
              </span>
            </> : "在线查找"}
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <input className="m2-input h-11 min-w-0 flex-1 bg-[var(--m2-paper)] text-sm" aria-label="字幕片名"
              placeholder="片名或原名" value={query} maxLength={200} disabled={!!busy}
              onChange={event => { setQuery(event.target.value); setMatchesState(null); setNotice(""); }} />
            <Button type="submit" className="rounded-xl px-4" disabled={!!busy || !query.trim()}>
              {busy === "search" ? <Loader2 size={15} className="animate-spin" /> : <Search size={15} />}查找
            </Button>
          </div>
        </form>
      ) : notice && cap.uploadMode === "session" ? null : (
        <p className="m-0 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
          {formatAvailabilityMessage(cap, manager)}
          {manager && cap.availability === "unconfigured" && (
            <Link onClick={onCloseSheet}
              href={"/settings?tab=drives" + (storageId ? "&w=" + encodeURIComponent(storageId) : "") + "#subtitle-sources"}
              className="ml-1 text-[var(--m2-accent-text)] underline">连接来源</Link>
          )}
        </p>
      )}
      {(notice || busy) && <div role="status" className="text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
        {notice || formatBusyMessage(busy ?? "", viaHost, cap.uploadMode)}
      </div>}
      {matches && (
        <div>
          <div className="flex items-center justify-between gap-2 text-xs text-[var(--m2-ink-2)]">
            <span role="status">{matches.length ? "找到 " + matches.length + " 份" + (series && targetCode ? " · " + targetCode : "")
              : "没有找到字幕，试试影片原名"}</span>
            <Button variant="ghost" size="sm" className="px-2" onClick={() => setMatchesState(null)} disabled={!!busy}>收起</Button>
          </div>
          {matches.map(candidate => {
            const key = candidateKey(candidate);
            const format = ("ref" in candidate && candidate.format) || /\.(srt|ass|ssa|vtt|sup|zip)\b/i.exec(candidate.title)?.[1];
            return (
              <div key={key} className="flex min-w-0 items-center gap-3 border-t border-[var(--m2-rule-subtle)] py-3.5">
                <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--m2-accent-soft)] text-[11px] font-semibold text-[var(--m2-accent-text)]">
                  {format ? format.toUpperCase() : <Captions aria-hidden size={18} />}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="m-0 truncate text-sm font-semibold">{candidate.lang || "未标注语言"}</p>
                  <p className="mt-1 line-clamp-2 break-all text-xs leading-relaxed text-[var(--m2-ink-2)]" title={candidate.title}>
                    {sources[candidate.source ?? "assrt"]} · {candidate.title}
                  </p>
                </div>
                <Button variant="secondary" size="sm" className="h-8 px-3" disabled={!!busy} onClick={() => importCandidate(candidate)}>
                  {busy === "import" + key ? "导入中" : "选用"}
                </Button>
              </div>
            );
          })}
        </div>
      )}
      <input hidden ref={picker} type="file" aria-label="选择字幕文件" accept=".srt,.ass,.ssa,.vtt,.sup,.zip"
        onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) upload(file);
        }} />
      {!matches && busy !== "search" && cap.canUpload && (
        <Button variant="secondary" className="w-full rounded-xl" disabled={!!busy} onClick={() => picker.current?.click()}>
          {busy === "upload" ? <Loader2 size={16} className="animate-spin" /> : <Upload size={16} />}上传本地字幕
        </Button>
      )}
      {!matches && !!subtitles.length && (
        <details open={desktop} className="border-t border-[var(--m2-rule-subtle)] pt-3">
          <summary className="cursor-pointer py-1 text-[13px] font-semibold">
            {series ? "第 " + displayedEpisode + " 集的字幕" : "已有字幕"} · {subtitles.length}
          </summary>
          {subtitles.map(track => {
            const file = details.find(d => d.id === track.id);
            const name = file?.fileName || track.displayTitle;
            const path = "/api/subtitles/" + encodeURIComponent(track.id);
            const origin = formatOriginLabel(track);
            const removable = track.deletable && track.source !== "drive" &&
              (track.origin === "session" || cap.canRemoveShared && manager);
            return (
              <div key={track.id} className="flex min-w-0 items-center gap-1 py-2">
                <div className="min-w-0 flex-1" title={name}>
                  <p className="m-0 truncate text-[13px]">{subtitleLabel(track)} · {track.ext.toUpperCase()}</p>
                  <p className="mt-0.5 truncate text-xs text-[var(--m2-ink-2)]">
                    {origin}{track.availability === "needs_network" ? " · 需联网" : ""} · {name}
                  </p>
                </div>
                {confirm === track.id && removable ? (
                  <div className="flex gap-1">
                    <Button variant="ghost" size="sm" onClick={() => setConfirm(undefined)}>取消</Button>
                    <Button variant="danger" size="sm" disabled={!!busy} onClick={() => void request(track.id, path, { method: "DELETE" })}>
                      {track.origin === "cinema" ? "从影院删除" : "确认移除"}
                    </Button>
                  </div>
                ) : (
                  <>
                    {cap.canSetLocalDefault && <Button variant="ghost" size="sm" className="px-1.5 text-xs" disabled={!!busy}
                      aria-pressed={!!track.userDefault} onClick={() => void request(track.id, path, {
                        method: "PATCH", headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ isDefault: !track.userDefault }),
                      }, track)}>
                      {track.userDefault ? "取消默认" : "设为默认"}
                    </Button>}
                    <a href={path} download={name} title="下载字幕" aria-label={"下载字幕 " + name}
                      className="grid size-9 place-items-center rounded-full hover:bg-[var(--m2-paper-3)]">
                      <Download size={16} />
                    </a>
                    {removable && <Button variant="ghost" size="icon" title="删除字幕" aria-label={"删除字幕 " + name}
                      onClick={() => setConfirm(track.id)} disabled={!!busy}><Trash2 size={15} /></Button>}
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
