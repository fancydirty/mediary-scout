"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import * as Popover from "@radix-ui/react-popover";
import {
  ArrowLeft,
  Captions,
  Check,
  ChevronDown,
  CircleCheck,
  Download,
  Info,
  Loader2,
  Play,
  Search,
  Trash2,
  TriangleAlert,
  Upload,
  WifiOff,
} from "lucide-react";
import type { AssrtCandidate } from "@media-track/workflow";
import { safeSubtitleLabel, subtitleFormat, type SubtitleHit, type SubtitleHints } from "@media-track/workflow/sync";
import { getDesktopBridge } from "../../lib/desktop-player";
import { pendingSubtitleRequest, readSubtitlePages, subtitleImportResponse } from "../../lib/subtitle-client";
import { readWebPlaybackPreferences } from "../../lib/web-playback-preferences";
import { saveAssrtTokenAction, saveSubdlApiKeyAction } from "../../app/actions";
import type { MediaSheetSubtitle } from "../../app/api/media/[tmdbId]/route";
import type { LocalSubtitleClientItem } from "../../lib/subtitle-api-auth";
import type { SubtitleCapabilities } from "../../lib/subtitle-service";
import { subtitleLabel } from "../../lib/subtitle-selection";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { Button } from "../ui/button";

export interface SubtitleModalHeader {
  title: string;
  onBack?: (() => void) | undefined;
  backDisabled?: boolean | undefined;
}

interface Props {
  tmdbId: number;
  title: string;
  originalTitle?: string | undefined;
  mediaType: "movie" | "tv" | "anime";
  seasonNumber: number;
  episodeNumber: number;
  episodeNumbers: number[];
  releaseForEpisode?: (episode: number) => string;
  episodeInfo: (episode: number) => { name: string | null | undefined; still: string | null | undefined };
  artwork: string | null | undefined;
  viewScope?: string | undefined;
  capabilities: SubtitleCapabilities | undefined;
  subtitles: MediaSheetSubtitle[];
  desktop: boolean;
  tracksForEpisode: (episode: number) => MediaSheetSubtitle[];
  canPlayEpisode?: ((seasonNumber: number, episodeNumber: number) => boolean) | undefined;
  isDemo: boolean;
  storageId?: string | undefined;
  onReload: () => void;
  onDefault: (sub: MediaSheetSubtitle, enabled: boolean) => void;
  onSelect: (id: string) => void;
  onWatch?: (input: {
    seasonNumber: number;
    episodeNumber: number;
    subtitleId?: string | undefined;
    selectedTrack?: LocalSubtitleClientItem | undefined;
  }) => void;
  onHeaderChange?: (header: SubtitleModalHeader) => void;
  onCloseSheet: () => void;
}

type Stage = "browse" | "looking" | "matches" | "importing" | "ready" | "delete" | "setup";
type Candidate = (AssrtCandidate | SubtitleHit) & { version?: string; format?: SubtitleHit["format"]; matched?: boolean };
type SetupProvider = "assrt" | "subdl";

const MAX_SINGLE_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_BYTES = 25 * 1024 * 1024;
const ALLOWED_EXT_RE = /\.(srt|ass|ssa|vtt|sup|zip)$/i;

const codeFor = (season: number, episode: number) =>
  `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
const candidateKey = (item: Candidate) => ("ref" in item ? item.ref : String(item.id));
const sourceLabels = {
  assrt: "射手网",
  subdl: "SubDL",
  connector: "字幕连接器",
  xunlei: "字幕来源",
} as const;

function resolveTargetCode(series: boolean, target: number, seasonNumber: number): string | undefined {
  if (!series) return "MOVIE";
  if (target) return codeFor(seasonNumber, target);
  return undefined;
}

function matchesEpisodeCoordinate(
  track: LocalSubtitleClientItem,
  series: boolean,
  seasonNumber: number,
  targetEpisode: number,
): boolean {
  if (!series) return true;
  if (targetEpisode <= 0) return false;
  if (track.seasonNumber !== seasonNumber) return false;
  const parts = /^(?:S(\d+))?E(\d+)$/i.exec(track.episodeCode.trim());
  return Boolean(parts && (!parts[1] || Number(parts[1]) === seasonNumber) && Number(parts[2]) === targetEpisode);
}

function formatAvailabilityMessage(cap: SubtitleCapabilities, manager: boolean): string {
  switch (cap.availability) {
    case "offline":
      return "家庭主机暂未在线。可以直接在本机导入文件。";
    case "unsupported":
      return cap.hostSupportsInbox
        ? "主机暂不支持代查，更新后即可使用；导入文件仍会加入影院。"
        : "主机暂不支持代查，更新后即可使用；导入文件仅在本机使用。";
    case "source_failed":
      return "字幕来源暂时不可用，请稍后重试。";
    default:
      if (manager) return "还没有可用的字幕来源。";
      return cap.hostSupportsInbox
        ? "主机还没连接字幕查找来源，已有字幕可继续使用，也可直接导入加入影院。"
        : "主机还没连接字幕来源，已有字幕可以继续用。";
  }
}

function formatOriginLabel(track: MediaSheetSubtitle): string {
  if (track.origin === "session") return "仅本机";
  if (track.origin === "cinema") return "影院共享";
  if (track.source === "drive") return "随片字幕";
  if (track.syncPending) return "本机可用 · 待同步";
  return "本地字幕";
}

type ResponseData = {
  ok?: boolean;
  error?: string;
  code?: string;
  capabilities?: SubtitleCapabilities;
  subtitles?: LocalSubtitleClientItem[];
  candidates?: Candidate[];
  pending?: number | boolean;
  requestId?: string;
  landedCount?: number;
  skippedCount?: number;
  deduplicatedCount?: number;
  hydrationPending?: boolean;
  warning?: string;
  notice?: string;
  selectedId?: string;
  scope?: "session" | "cinema";
  ambiguous?: unknown[];
  unmatched?: unknown[];
};

interface ReadyOutcome {
  display: string;
  message: string;
  targetEpisode: number;
  selectedId?: string | undefined;
  selectedTrack?: LocalSubtitleClientItem | undefined;
  scope: "cinema" | "local" | "session";
}

export function SubtitleManager({
  tmdbId,
  title,
  originalTitle,
  mediaType,
  seasonNumber,
  episodeNumber,
  episodeNumbers,
  episodeInfo,
  releaseForEpisode,
  artwork,
  viewScope,
  capabilities,
  subtitles: playingTracks,
  tracksForEpisode,
  canPlayEpisode,
  desktop,
  isDemo,
  storageId,
  onReload,
  onDefault,
  onSelect,
  onWatch,
  onHeaderChange,
  onCloseSheet,
}: Props) {
  const [details, setDetails] = useState<LocalSubtitleClientItem[]>([]);
  const [snapshot, setSnapshot] = useState<{ base: Props["capabilities"]; value: SubtitleCapabilities }>();
  const [stage, setStage] = useState<Stage>("browse");
  const [query, setQuery] = useState(title);
  const [matchesState, setMatchesState] = useState<{ hostEpoch: number; items: Candidate[] } | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [versions, setVersions] = useState<{ key: string; items: Candidate[] } | null>(null);
  const [checking, setChecking] = useState(false);
  const searchRequest = useRef<AbortController | null>(null);
  const versionsRequest = useRef<AbortController | null>(null);
  const hints = useRef<SubtitleHints>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [searchError, setSearchError] = useState<{ code: string; message: string } | null>(null);
  const [deleting, setDeleting] = useState<{ track: MediaSheetSubtitle; name: string } | null>(null);
  const [readyOutcome, setReadyOutcome] = useState<ReadyOutcome | null>(null);
  const [target, setTarget] = useState(episodeNumber);
  const [epPickerOpen, setEpPickerOpen] = useState(false);
  const [setupProvider, setSetupProvider] = useState<SetupProvider>("assrt");
  const [setupMenuOpen, setSetupMenuOpen] = useState(false);
  const [setupKey, setSetupKey] = useState("");
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupError, setSetupError] = useState("");
  const [brokenStill, setBrokenStill] = useState<string | null>(null);

  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const setupSeqRef = useRef(0);
  const abortedInFlightRef = useRef(false);
  const prevResetKeyRef = useRef<{
    identity: string;
    hostEpoch: number | undefined;
    canConfigureSources: boolean | undefined;
  } | null>(null);
  const activeScopeRef = useRef(viewScope);
  activeScopeRef.current = viewScope;
  const matchesEpochRef = useRef<number | null>(null);
  useEffect(() => {
    matchesEpochRef.current = matchesState?.hostEpoch ?? null;
  }, [matchesState]);

  const cap = snapshot && snapshot.base === capabilities ? snapshot.value : capabilities;
  const manager = cap?.canConfigureSources === true && capabilities?.canConfigureSources === true;
  const series = mediaType !== "movie";
  const displayedEpisode = target || episodeNumber;
  const episode = episodeInfo(displayedEpisode);
  const rawStill = series ? episode.still ?? null : artwork;
  const picture = tmdbImageUrl(rawStill, "w342", viewScope);
  const showPicture = Boolean(picture && brokenStill !== picture);
  const subtitles = displayedEpisode === episodeNumber ? playingTracks : tracksForEpisode(displayedEpisode);
  const targetCode = resolveTargetCode(series, target, seasonNumber);
  const viaHost = cap?.lookupMode === "host";
  const matches =
    cap && cap.lookupMode !== "none" && matchesState?.hostEpoch === cap.hostEpoch
      ? matchesState.items
      : null;

  const updateCap = useCallback(
    (value: SubtitleCapabilities) => {
      setSnapshot({ base: capabilities, value });
      if (value.lookupMode === "none" || value.hostEpoch !== cap?.hostEpoch) {
        setMatchesState(null);
        setStage((cur) => (cur === "matches" ? "browse" : cur));
      }
    },
    [capabilities, cap?.hostEpoch],
  );

  const abortAndReset = useCallback(() => {
    generationRef.current += 1;
    pending.current?.abort();
    pending.current = null;
    setBusy(null);
    setStage("browse");
    setMatchesState(null);
    setRemaining(0);
    setVersions(null);
    setNotice("");
    setError("");
    setSearchError(null);
    setDeleting(null);
    setReadyOutcome(null);
    setSetupError("");
  }, []);

  const identityKey = `${tmdbId}:${mediaType}:${seasonNumber}:${episodeNumber}:${viewScope ?? ""}`;
  const currentHostEpoch = cap?.hostEpoch;
  const currentCanConfigure = cap?.canConfigureSources;
  const storageKey = `mediary.subtitle.import:${tmdbId}:${mediaType}:${seasonNumber}:${viewScope ?? ""}:${currentHostEpoch}:${target}`;
  const listPath = `/api/subtitles?tmdbId=${tmdbId}&mediaType=${mediaType}`;
  const preference = useRef<SubtitleHints["preference"]>(undefined);

  useEffect(() => {
    if (isDemo || !cap?.hostOnline || !targetCode) return;
    const ctrl = new AbortController();
    void fetch("/api/subtitles/activity", {
      method: "POST", cache: "no-store", signal: ctrl.signal,
      headers: { "Content-Type": "application/json", ...(viewScope ? { "X-Mediary-View": viewScope } : {}) },
      body: JSON.stringify({ tmdbId, mediaType, seasonNumber: series ? seasonNumber : 0, episodeCode: targetCode }),
    }).catch(() => undefined);
    return () => ctrl.abort();
  }, [isDemo, cap?.hostOnline, targetCode, viewScope, tmdbId, mediaType, series, seasonNumber, currentHostEpoch]);

  useEffect(() => {
    let current = true;
    const apply = (value?: string) => {
      if (current) preference.current = value === "hans" || value === "hant" || value === "bilingual" ? value : undefined;
    };
    if (desktop) void getDesktopBridge()?.getDevicePreferences?.().then(p => apply(p.subtitles)).catch(() => undefined);
    else apply(readWebPlaybackPreferences().subtitles);
    return () => { current = false; };
  }, [desktop]);

  // Abort in-flight work when target episode, title, season, scope, host epoch, permissions, or unmount changes.
  useEffect(() => {
    return () => {
      if (pending.current) abortedInFlightRef.current = true;
      generationRef.current += 1;
      setupSeqRef.current += 1;
      pending.current?.abort();
      pending.current = null;
      versionsRequest.current?.abort();
      versionsRequest.current = null;
    };
  }, [identityKey, currentHostEpoch, currentCanConfigure]);

  useEffect(() => {
    const prev = prevResetKeyRef.current;
    prevResetKeyRef.current = {
      identity: identityKey,
      hostEpoch: currentHostEpoch,
      canConfigureSources: currentCanConfigure,
    };
    if (!prev) return;
    const identityChanged = prev.identity !== identityKey;
    const epochChanged = prev.hostEpoch !== currentHostEpoch;
    const permChanged = prev.canConfigureSources !== currentCanConfigure;
    if (!identityChanged && !epochChanged && !permChanged) return;
    const aborted = abortedInFlightRef.current;
    abortedInFlightRef.current = false;
    setBusy(null);
    setSetupBusy(false);
    setStage((cur) => {
      if ((aborted || identityChanged || epochChanged) && (cur === "looking" || cur === "importing")) {
        return "browse";
      }
      if (permChanged && cur === "setup" && !manager) return "browse";
      if (identityChanged && (cur === "delete" || cur === "setup" || cur === "ready" || cur === "matches")) {
        return "browse";
      }
      return cur;
    });
    if (identityChanged || epochChanged) {
      setMatchesState((cur) => (!identityChanged && cur && cur.hostEpoch === currentHostEpoch ? cur : null));
    }
  }, [identityKey, currentHostEpoch, currentCanConfigure, manager]);

  useEffect(() => {
    if (stage === "matches" && !matches) {
      setStage("browse");
    }
  }, [stage, matches]);

  const fetchCapabilitiesAndList = useCallback(
    async (signal?: AbortSignal) => {
      if (isDemo) return null;
      const params = new URLSearchParams({ tmdbId: String(tmdbId), mediaType });
      const id = ++generationRef.current;
      const initiatedScope = viewScope;
      try {
        const response = await fetch(`/api/subtitles?${params.toString()}`, {
          cache: "no-store",
          ...(signal ? { signal } : {}),
          ...(initiatedScope ? { headers: { "X-Mediary-View": initiatedScope } } : {}),
        });
        if (!response.ok) return null;
        const result = (await response.json()) as ResponseData;
        if (signal?.aborted || pending.current || id !== generationRef.current || activeScopeRef.current !== initiatedScope) {
          return null;
        }
        if (result.subtitles) setDetails(result.subtitles);
        if (result.capabilities) {
          const nextCap = result.capabilities;
          setSnapshot({ base: capabilities, value: nextCap });
          if (nextCap.lookupMode === "none") {
            setMatchesState(null);
            setStage((cur) => (cur === "matches" ? "browse" : cur));
          } else {
            const staleMatches = matchesEpochRef.current !== null && matchesEpochRef.current !== nextCap.hostEpoch;
            setMatchesState((prev) => (prev && prev.hostEpoch === nextCap.hostEpoch ? prev : null));
            if (staleMatches) {
              setStage((cur) => (cur === "matches" ? "browse" : cur));
            }
          }
          return nextCap;
        }
      } catch {
        return null;
      }
      return null;
    },
    [tmdbId, mediaType, isDemo, viewScope, capabilities],
  );

  useEffect(() => {
    if (isDemo) return;
    const ctrl = new AbortController();
    const refresh = () => {
      if (pending.current) return;
      void fetchCapabilitiesAndList(ctrl.signal);
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      ctrl.abort();
      window.removeEventListener("focus", refresh);
    };
  }, [isDemo, fetchCapabilitiesAndList]);

  // Keep modal header title & back navigation synchronized with stage.
  const modalTitle =
    stage === "setup"
      ? "连接字幕来源"
      : stage === "importing"
        ? "正在导入"
        : stage === "ready"
          ? "字幕已就绪"
          : stage === "delete"
            ? "移除字幕？"
            : "更多字幕";
  const canBack = stage === "setup" || stage === "delete";
  const backDisabled = Boolean(busy || setupBusy);
  useEffect(() => {
    if (!onHeaderChange) return;
    onHeaderChange({
      title: modalTitle,
      onBack: canBack ? () => { if (!backDisabled) abortAndReset(); } : undefined,
      backDisabled: canBack ? backDisabled : undefined,
    });
  }, [onHeaderChange, modalTitle, canBack, backDisabled, abortAndReset]);

  async function request(
    action: string,
    path: string,
    init: RequestInit,
    meta?: { track?: MediaSheetSubtitle; displayName?: string; packageKey?: string },
  ) {
    if (isDemo || !cap) return;
    const isVersions = action === "versions";
    if (isVersions) {
      versionsRequest.current?.abort();
    } else if (pending.current) {
      if (pending.current !== searchRequest.current) return;
      pending.current.abort();
    }
    const ctrl = new AbortController();
    if (isVersions) {
      versionsRequest.current = ctrl;
    } else {
      pending.current = ctrl;
      if (action === "search") searchRequest.current = ctrl;
    }
    const seq = isVersions ? generationRef.current : ++generationRef.current;
    const initiatedScope = viewScope;
    const initiatedTargetEpisode = series ? target : 1;
    if (!isVersions) {
      setRemaining(0);
      setChecking(action === "resume");
      setBusy(action);
      setNotice("");
    }
    setError("");
    setSearchError(null);
    const importing = action === "upload" || action.startsWith("import") || action === "resume";
    if (action === "search") setStage("looking");
    else if (importing) setStage("importing");
    let hasPage = false;
    try {
      const headers = new Headers(init.headers);
      if (initiatedScope) headers.set("X-Mediary-View", initiatedScope);
      const current = () => !ctrl.signal.aborted && seq === generationRef.current && activeScopeRef.current === initiatedScope;
      const read = async () => {
        if (action === "search") headers.set("Accept", "application/x-ndjson");
        const response = await fetch(path, { ...init, headers, signal: ctrl.signal, cache: "no-store" });
        const data = await readSubtitlePages<ResponseData>(response, page => {
          if (!current() || !page.candidates?.length || typeof page.pending !== "number") return;
          hasPage = true;
          setMatchesState({ hostEpoch: cap.hostEpoch, items: page.candidates });
          setStage("matches");
          setBusy(null);
          setRemaining(page.pending);
        });
        return { response, data };
      };
      const { response, data } = importing
        ? await subtitleImportResponse<ResponseData>(storageKey, listPath, path, init, headers, ctrl.signal,
          action === "resume", () => { if (current()) setChecking(true); })
        : await read();
      if (ctrl.signal.aborted || seq !== generationRef.current || activeScopeRef.current !== initiatedScope) return;
      if (data?.capabilities) updateCap(data.capabilities);
      if (action === "versions" && meta?.packageKey) {
        if (!response.ok || data.ok === false || !data.candidates?.length) {
          setError(data.error ?? "这份合集没有可选版本，请换一个来源。");
        } else setVersions({ key: meta.packageKey, items: data.candidates });
        return;
      }
      if (!response.ok || !data || data.ok === false) {
        if (hasPage && data?.code !== "partition_changed") {
          setNotice("另一来源未能完成查询，已找到的字幕仍可选用。");
          return;
        }
        if (series && (data?.ambiguous?.length || data?.unmatched?.length)) {
          setError("没能确认集号，请选中对应的一集再导入单个文件。");
          setStage("browse");
        } else if (data?.code === "unconfigured") {
          updateCap({ ...cap, lookupMode: "none", availability: "unconfigured" });
          setMatchesState(null);
          setStage("browse");
        } else if (data?.code === "offline" || data?.code === "unsupported") {
          updateCap({
            ...cap,
            lookupMode: "none",
            uploadMode: "session",
            availability: data.code,
            hostOnline: data.code !== "offline",
          });
          setMatchesState(null);
          setError(data.error ?? formatAvailabilityMessage({ ...cap, availability: data.code }, manager));
          setStage("browse");
        } else if (action === "search") {
          const message =
            data?.error ??
            (response.status === 429
              ? "字幕来源请求过于频繁，请稍后重试。"
              : response.status === 504
                ? "查找字幕超时，请稍后重试。"
                : "字幕查找失败，请重试。");
          setSearchError({ code: data?.code ?? String(response.status), message });
          setStage("browse");
        } else if (data?.code && data.error) {
          setError(data.error);
          if (data.code === "candidate_expired") setMatchesState(null);
          setStage("browse");
        } else if (response.status === 413) {
          setError("字幕文件过大。单文件上限 20 MiB，ZIP 字幕包上限 25 MiB。");
          setStage("browse");
        } else if (response.status === 422) {
          setError("这份字幕没有匹配的剧集或有效台词，请换一份。");
          setStage("browse");
        } else {
          setError("字幕处理失败，请重试或换一个文件。");
          setStage("browse");
        }
        return;
      }

      if (action === "search") {
        const nextCap = data.capabilities ?? cap;
        setNotice(data.warning ?? "");
        if (nextCap.lookupMode !== "none") {
          const items = data.candidates ?? [];
          setMatchesState({ hostEpoch: nextCap.hostEpoch, items });
          setStage("matches");
        } else {
          setMatchesState(null);
          setStage("browse");
        }
        return;
      }

      if (meta?.track && init.method === "PATCH") {
        if (desktop || displayedEpisode === episodeNumber) onDefault(meta.track, !meta.track.userDefault);
        setNotice(meta.track.userDefault ? "已恢复自动选择。" : data.scope === "cinema" ? "已设为影院首选字幕。" : "已设为这台设备的首选字幕。");
        onReload();
        return;
      }

      if (init.method === "DELETE") {
        setDeleting(null);
        setStage("browse");
        setNotice("已移除。");
        onReload();
        return;
      }

      if (data.subtitles) setDetails(data.subtitles);
      const selected = data.subtitles?.find((row) => row.id === data.selectedId);
      if (selected && (desktop || selected.ext !== "sup")) onSelect(selected.id);
      const confirmedShared = data.scope === "cinema" && !data.hydrationPending;
      const countSummary = [
        data.landedCount ? `已导入 ${data.landedCount} 份字幕` : "",
        data.skippedCount ? `跳过 ${data.skippedCount} 份` : "",
        data.deduplicatedCount ? `${data.deduplicatedCount} 份已存在` : "",
      ]
        .filter(Boolean)
        .join("，");
      const baseOutcome = data.notice
        ? data.notice
        : data.scope === "session"
          ? "只在本机使用 · 不会上传"
          : confirmedShared
            ? data.deduplicatedCount && !data.landedCount
              ? "影院已有同一份字幕，已设为首选。"
              : "主机已收录 · 影院可用"
            : countSummary || "已就绪";
      const includeCounts =
        Boolean(countSummary) &&
        baseOutcome !== countSummary &&
        ((data.skippedCount ?? 0) > 0 || (data.landedCount ?? 0) > 1);
      const warningText = data.warning?.trim();
      const outcomeMessage = [
        baseOutcome,
        includeCounts ? countSummary : "",
        warningText && !baseOutcome.includes(warningText) ? warningText : "",
      ]
        .filter(Boolean)
        .join(" · ");
      setMatchesState(null);
      setReadyOutcome({
        display: selected?.ext ? `${selected.title || "外挂字幕"} · ${selected.ext.toUpperCase()}` : meta?.displayName || "字幕文件",
        message: outcomeMessage,
        targetEpisode: initiatedTargetEpisode,
        selectedId: data.selectedId ?? selected?.id,
        selectedTrack: selected,
        scope: data.scope === "session" ? "session" : data.scope === "cinema" ? "cinema" : "local",
      });
      setStage("ready");
      onReload();
    } catch {
      if (!ctrl.signal.aborted && seq === generationRef.current && activeScopeRef.current === initiatedScope) {
        if (hasPage) {
          setNotice("另一来源未能完成查询，已找到的字幕仍可选用。");
          return;
        }
        const message = action === "search" ? "暂时无法连接字幕服务，请稍后重试。" :
          importing ? "暂时无法确认收录结果，恢复连接后会按原请求核对。" : "暂时无法完成操作，请稍后重试。";
        if (action === "search") setSearchError({ code: "network", message });
        else setError(message);
        setStage("browse");
      }
    } finally {
      if (isVersions) {
        if (versionsRequest.current === ctrl) versionsRequest.current = null;
      } else {
        if (pending.current === ctrl) pending.current = null;
        if (searchRequest.current === ctrl) searchRequest.current = null;
        if (!ctrl.signal.aborted && seq === generationRef.current && activeScopeRef.current === initiatedScope) {
          setRemaining(0);
          setBusy(null);
        }
      }
    }
  }

  useEffect(() => {
    const recover = () => {
      if (pendingSubtitleRequest(storageKey) && !pending.current && !isDemo && cap && cap.availability !== "restricted")
        void request("resume", listPath, {});
    };
    recover();
    window.addEventListener("online", recover);
    return () => window.removeEventListener("online", recover);
  }, [storageKey, cap?.availability, isDemo]);

  function upload(file: File) {
    if (!cap?.canUpload || isDemo || pending.current) return;
    setError("");
    setNotice("");
    const extMatch = ALLOWED_EXT_RE.exec(file.name);
    if (!extMatch) {
      setError("支持 SRT、ASS、SSA、VTT、SUP 和 ZIP 字幕文件。");
      return;
    }
    const isZip = extMatch[1]!.toLowerCase() === "zip";
    const maxBytes = isZip ? MAX_ZIP_BYTES : MAX_SINGLE_BYTES;
    if (file.size <= 0 || file.size > maxBytes) {
      setError(isZip ? "请选择不超过 25 MiB 的非空 ZIP 字幕包。" : "请选择不超过 20 MiB 的非空字幕文件。");
      return;
    }
    const form = new FormData();
    form.set("file", file);
    form.set("tmdbId", String(tmdbId));
    form.set("mediaType", mediaType);
    form.set("seasonNumber", String(series ? seasonNumber : 0));
    if (series) form.set("allowedSeasons", String(seasonNumber));
    if (targetCode && (!manager || !isZip)) form.set("episodeCode", targetCode);
    void request("upload", "/api/subtitles", { method: "POST", body: form }, { displayName: file.name });
  }

  function search(overrideQuery?: string) {
    const q = (overrideQuery ?? query).trim();
    if (!q || cap?.lookupMode === "none") return;
    if (overrideQuery !== undefined) setQuery(overrideQuery);
    setMatchesState(null);
    setVersions(null);
    const params = new URLSearchParams({ q, tmdbId: String(tmdbId), mediaType });
    const release = releaseForEpisode?.(displayedEpisode);
    hints.current = {
      ...(safeSubtitleLabel(release, 96) ? { release } : {}),
      ...(preference.current ? { preference: preference.current } : {}),
    };
    for (const [name, value] of Object.entries(hints.current)) params.set(name, value);
    if (series) {
      params.set("seasonNumber", String(seasonNumber));
      if (target) params.set("episodeNumber", String(target));
    }
    void request("search", `/api/subtitles/assrt?${params.toString()}`, {});
  }

  function candidateAction(item: Candidate, inspect = false) {
    const key = candidateKey(item);
    if (inspect && versions?.key === key) { setVersions(null); return; }
    const format = item.format ?? subtitleFormat(item.title);
    const displayName = [item.lang || "外挂字幕", format && format !== "zip" && format.toUpperCase()].filter(Boolean).join(" · ");
    const body = "ref" in item
      ? { tmdbId, mediaType, ref: item.ref, episodeCode: targetCode, seasonNumber: series ? seasonNumber : 0 }
      : {
          tmdbId, mediaType, candidateId: item.id, source: item.source, externalId: item.externalId, version: item.version,
          ...hints.current, ...(series ? { seasonNumber, allowedSeasons: [seasonNumber], matchEpisodeCode: targetCode } : {}),
        };
    void request(inspect ? "versions" : `import${key}`, "/api/subtitles/assrt", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, ...(inspect ? { op: "versions" } : {}) }),
    }, { displayName, ...(inspect ? { packageKey: key } : {}) });
  }

  async function saveInlineSource(ev: React.FormEvent) {
    ev.preventDefault();
    const token = setupKey.trim();
    if (!token || setupBusy || !manager) return;
    const seq = ++setupSeqRef.current;
    const initiatedScope = viewScope;
    const providerLabel = setupProvider === "assrt" ? "射手网" : "SubDL";
    setSetupBusy(true);
    setSetupError("");
    try {
      const result =
        setupProvider === "assrt"
          ? await saveAssrtTokenAction(token)
          : await saveSubdlApiKeyAction(token);
      if (seq !== setupSeqRef.current || activeScopeRef.current !== initiatedScope) return;
      if (!result.success) {
        setSetupError(result.message || "保存失败，请检查凭据后重试。");
        return;
      }
      setSetupKey("");
      const nextCap = await fetchCapabilitiesAndList();
      if (seq !== setupSeqRef.current || activeScopeRef.current !== initiatedScope) return;
      onReload();
      if (nextCap?.lookupMode !== "local") {
        setSetupError(`凭据已保存，但${providerLabel}暂未就绪，请检查配置或稍后重试。`);
        return;
      }
      const probeQuery = (query.trim() || title.trim() || "test").slice(0, 200);
      const probeParams = new URLSearchParams({ q: probeQuery, tmdbId: String(tmdbId), mediaType });
      if (series) {
        probeParams.set("seasonNumber", String(seasonNumber));
        if (target) probeParams.set("episodeNumber", String(target));
      }
      const probeRes = await fetch(`/api/subtitles/assrt?${probeParams.toString()}`, {
        cache: "no-store",
        ...(initiatedScope ? { headers: { "X-Mediary-View": initiatedScope } } : {}),
      });
      if (seq !== setupSeqRef.current || activeScopeRef.current !== initiatedScope) return;
      const probeData = (await probeRes.json().catch(() => null)) as ResponseData | null;
      if (!probeRes.ok || probeData?.ok === false) {
        setSetupError(
          probeData?.error
            ? `凭据已保存，但连接验证失败：${probeData.error}`
            : `凭据已保存，但暂时无法连接到${providerLabel}，请检查凭据或网络后重试。`,
        );
        return;
      }
      if (probeData?.warning) {
        setSetupError(`凭据已保存，但连接验证未完整通过：${probeData.warning}`);
        return;
      }
      setStage("browse");
      setNotice(`${providerLabel}已连接，可以直接查找。`);
    } catch {
      if (seq === setupSeqRef.current && activeScopeRef.current === initiatedScope) {
        setSetupError(`凭据可能已保存，但连接验证失败，请检查网络或重试。`);
      }
    } finally {
      if (seq === setupSeqRef.current && activeScopeRef.current === initiatedScope) {
        setSetupBusy(false);
      }
    }
  }

  if (isDemo || cap?.availability === "restricted") {
    return (
      <p className="m-0 text-sm text-[var(--m2-ink-2)]">
        {isDemo ? "演示模式下无法更改字幕。" : "当前设备无法管理字幕。"}
      </p>
    );
  }
  if (!cap) {
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-[var(--m2-ink-2)]" role="status">
        <Loader2 size={15} className="animate-spin text-[var(--m2-accent-text)]" aria-hidden="true" />
        <span>正在读取字幕信息…</span>
      </div>
    );
  }

  const targetOptionLabel = series
    ? target === 0
      ? `第 ${seasonNumber} 季 · 按集号匹配`
      : `第 ${seasonNumber} 季 · 第 ${target} 集　${episode.name ?? ""}`
    : "电影正片";

  return (
    <section
      aria-label="查找与管理字幕"
      className="m2-sub-panel"
      aria-busy={Boolean(busy || setupBusy)}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        event.preventDefault();
        if (!cap.canUpload || stage === "setup" || stage === "delete" || stage === "importing") return;
        const file = event.dataTransfer.files[0];
        if (event.dataTransfer.files.length > 1) setError("一次请上传一个文件，多集字幕可以打成 ZIP 包。");
        else if (file) upload(file);
      }}
    >
      {!onHeaderChange && canBack ? (
        <div className="mb-2 flex items-center gap-2">
          <button
            type="button"
            className="m2-sub-textbtn"
            disabled={backDisabled}
            onClick={() => {
              if (!backDisabled) abortAndReset();
            }}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            返回
          </button>
        </div>
      ) : null}

      <div className="m2-sub-context">
        <div className="m2-sub-thumb">
          {showPicture && picture ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img key={picture} src={picture} alt="" onError={() => setBrokenStill(picture)} />
          ) : (
            <Captions size={21} aria-hidden="true" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <b>{title}</b>
          <small className="m2-tabular">
            {series
              ? `${targetCode ?? "按集号匹配"}${targetCode && episode.name ? `　${episode.name}` : ""}`
              : "电影正片"}
          </small>
        </div>
      </div>

      {["browse", "looking", "matches"].includes(stage) && (
        <>
          {series && episodeNumbers.length > 0 && (
            <Popover.Root open={epPickerOpen} onOpenChange={setEpPickerOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  aria-label="字幕目标集数"
                  aria-haspopup="listbox"
                  aria-expanded={epPickerOpen}
                  className="m2-sub-ep-picker"
                >
                  <span className="truncate">{targetOptionLabel}</span>
                  <ChevronDown size={15} aria-hidden="true" />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  sideOffset={6}
                  align="start"
                  collisionPadding={12}
                  className="z-[600] max-h-[min(320px,var(--radix-popover-content-available-height))] w-[var(--radix-popover-trigger-width)] overflow-y-auto rounded-[14px] border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] p-1.5 shadow-[var(--m2-shadow-overlay)]"
                >
                  <div role="listbox" aria-label="字幕目标集数">
                    {manager && (
                      <button
                        type="button"
                        role="option"
                        aria-selected={target === 0}
                        className="m2-sub-ep-option"
                        onClick={() => {
                          setTarget(0);
                          setEpPickerOpen(false);
                          abortAndReset();
                        }}
                      >
                        <span>第 {seasonNumber} 季 · 按集号匹配</span>
                        {target === 0 && <Check size={14} aria-hidden="true" />}
                      </button>
                    )}
                    {episodeNumbers.map((n) => (
                      <button
                        type="button"
                        key={n}
                        role="option"
                        aria-selected={target === n}
                        className="m2-sub-ep-option"
                        onClick={() => {
                          setTarget(n);
                          setEpPickerOpen(false);
                          abortAndReset();
                        }}
                      >
                        <span className="truncate">
                          第 {seasonNumber} 季 · 第 {n} 集{episodeInfo(n).name ? `　${episodeInfo(n).name}` : ""}
                        </span>
                        {target === n && <Check size={14} aria-hidden="true" />}
                      </button>
                    ))}
                  </div>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          )}

          {cap.lookupMode !== "none" ? (
            <>
              <div className="m2-sub-heading">
                <h4>{viaHost ? "由主机查找" : "在线查找"}</h4>
                <span className="m2-sub-state-ok">
                  <span className="m2-sub-dot" aria-hidden="true" />
                  {viaHost ? "主机在线" : "来源可用"}
                </span>
              </div>
              <form
                className="m2-sub-search-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  search();
                }}
              >
                <input
                  className="m2-input h-11 min-w-0 flex-1 bg-[var(--m2-paper)] text-sm"
                  aria-label="字幕片名"
                  placeholder="片名或原名"
                  value={query}
                  maxLength={200}
                  disabled={Boolean(busy)}
                  onChange={(event) => {
                    if (searchRequest.current) abortAndReset();
                    setQuery(event.target.value);
                    setMatchesState(null);
                    setSearchError(null);
                    setNotice("");
                    if (stage === "matches") setStage("browse");
                  }}
                />
                <Button
                  type="submit"
                  variant="primary"
                  className="h-11 rounded-[12px] px-4"
                  disabled={Boolean(busy) || !query.trim()}
                >
                  {busy === "search" ? (
                    <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Search size={16} aria-hidden="true" />
                  )}
                  查找
                </Button>
              </form>
              {stage === "looking" && (
                <p className="m2-sub-wait" role="status">
                  {viaHost ? "主机正在找这一集的字幕…" : "正在查找匹配的字幕…"}
                </p>
              )}
            </>
          ) : (
            <div className="m2-sub-notice is-warn" role="status">
              {cap.availability === "offline" ? (
                <WifiOff size={16} aria-hidden="true" className="shrink-0" />
              ) : (
                <Info size={16} aria-hidden="true" className="shrink-0" />
              )}
              <span>
                {formatAvailabilityMessage(cap, manager)}
                {manager && cap.availability === "unconfigured" && (
                  <button
                    type="button"
                    data-act="setup-source"
                    className="m2-sub-link"
                    onClick={() => {
                      setSetupError("");
                      setStage("setup");
                    }}
                  >
                    连接来源
                  </button>
                )}
              </span>
            </div>
          )}

          {searchError && (
            <div className="m2-sub-notice is-warn" role="alert">
              <TriangleAlert size={16} aria-hidden="true" className="shrink-0" />
              <span>
                {searchError.message}
                <button
                  type="button"
                  data-act="retry-search"
                  className="m2-sub-link"
                  onClick={() => search()}
                >
                  重试
                </button>
              </span>
            </div>
          )}

          {stage === "matches" && matches && (
            <div className="m2-sub-results">
              <div className="m2-sub-results-head">
                <small role="status">
                  {remaining ? `已找到 ${matches.length} 份，${remaining === 1 ? "另一来源" : "其他来源"}仍在查找…` : matches.length
                    ? `找到 ${matches.length} 份${series && targetCode ? ` · ${targetCode}` : ""}`
                    : "没有找到匹配的字幕，试试影片原名。"}
                </small>
                <div className="flex items-center gap-3">
                  {!matches.length && originalTitle && originalTitle !== query && (
                    <button
                      type="button"
                      className="m2-sub-textbtn"
                      onClick={() => search(originalTitle)}
                    >
                      用原名查找
                    </button>
                  )}
                  <button
                    type="button"
                    data-act="hide-results"
                    className="m2-sub-textbtn"
                    onClick={abortAndReset}
                  >
                    收起
                  </button>
                </div>
              </div>
              <div className="m2-sub-list">
              {matches.map((candidate) => {
                const key = candidateKey(candidate);
                const expanded = versions?.key === key ? versions.items : null;
                const format = candidate.format ?? subtitleFormat(candidate.title);
                const count = expanded?.length ?? candidate.versions;
                const pack = (count ?? 0) > 1 || (!count && format === "zip");
                const canInspect = candidate.source !== "connector" && candidate.source !== "xunlei";
                const languages = expanded?.map(item => item.lang).join(" ") ?? candidate.lang;
                const summary = [/简体/.test(languages) && "简", /繁[体體]/.test(languages) && "繁", /双语/.test(languages) && "双语"]
                  .filter(Boolean).join(" / ");
                const label = pack ? `${summary || candidate.lang || "字幕"} 合集` :
                  [candidate.lang || "外挂字幕", format && format !== "zip" && format.toUpperCase()].filter(Boolean).join(" · ");
                const secondary = [sourceLabels[candidate.source ?? "assrt"], count && `${count} 个版本`,
                  candidate.title !== candidate.lang && candidate.title !== query && candidate.title !== title && candidate.title,
                  candidate.matched && "与当前片源匹配"].filter(Boolean).join(" · ");
                return (
                  <div key={key}>
                    <div className="m2-sub-candidate">
                      <span className="m2-sub-badge" aria-hidden="true">
                        {format ? format.toUpperCase() : <Captions size={17} />}
                      </span>
                      <div className="min-w-0 flex-1">
                        <b>{label}</b>
                        <small title={secondary}>{secondary}</small>
                      </div>
                      <div className="m2-sub-pick">
                        <Button variant="secondary" size="sm" className="h-8 shrink-0 px-3.5"
                          disabled={Boolean(busy)} onClick={() => candidateAction(candidate)}>
                          选用
                        </Button>
                        {canInspect && <button type="button" className="m2-sub-textbtn" disabled={Boolean(busy)}
                          aria-expanded={!!expanded} onClick={() => candidateAction(candidate, true)}>
                          {expanded ? "收起版本" : "查看版本"}
                        </button>}
                      </div>
                    </div>
                    {expanded && <div role="group" aria-label="包内版本" className="m2-sub-versions">
                      {expanded.map((item, index) => {
                        const heading = [item.lang || "外挂字幕", item.format?.toUpperCase()].filter(Boolean).join(" · ");
                        return <button type="button" key={item.version ?? candidateKey(item)}
                          disabled={Boolean(busy)} aria-label={`选用 ${heading}`} onClick={() => candidateAction(item)}>
                          <span className="min-w-0 flex-1">
                            <b>{heading}</b>
                            <small>{[index === 0 && "推荐", item.title !== item.lang && item.title,
                              item.matched && "与当前片源匹配"].filter(Boolean).join(" · ")}</small>
                          </span>
                          <span>选用</span>
                        </button>;
                      })}
                    </div>}
                  </div>
                );
              })}
              </div>
            </div>
          )}

          <input
            hidden
            ref={picker}
            type="file"
            tabIndex={-1}
            aria-label="选择字幕文件"
            accept=".srt,.ass,.ssa,.vtt,.sup,.zip"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) upload(file);
            }}
          />

          {stage !== "matches" && stage !== "looking" && cap.canUpload && (
            <section className="m2-sub-upload">
              <button
                type="button"
                className="m2-sub-upload-btn"
                data-act="local-file"
                disabled={Boolean(busy)}
                onClick={() => picker.current?.click()}
              >
                {busy === "upload" ? (
                  <Loader2 size={17} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Upload size={17} aria-hidden="true" />
                )}
                <span>导入本地字幕</span>
              </button>
              <div className="m2-sub-upload-hint">
                <small>UTF-8 · SRT / ASS / SSA / VTT / SUP / ZIP</small>
                <small>
                  {cap.uploadMode === "host"
                    ? "默认加入影院"
                    : cap.uploadMode === "session"
                      ? "仅在本机使用"
                      : "保存到本机"}
                </small>
              </div>
            </section>
          )}

          {stage !== "matches" && stage !== "looking" && subtitles.length > 0 && (
            <section className="m2-sub-owned" aria-label={series ? "这集的字幕" : "已有字幕"}>
              <div className="m2-sub-owned-head">
                <h4>{series ? "这集的字幕" : "已有字幕"}</h4>
                <small>{subtitles.some(row => row.origin === "cinema") ? "选择影院首选" : "选择本机首选"}</small>
              </div>
              {subtitles.map((track) => {
                const file = details.find((d) => d.id === track.id);
                const name = file?.fileName || track.displayTitle;
                const path = `/api/subtitles/${encodeURIComponent(track.id)}`;
                const origin = formatOriginLabel(track);
                const removable =
                  track.deletable &&
                  track.source !== "drive" &&
                  (track.origin === "session" || (cap.canRemoveShared && manager));
                const preferred = Boolean(track.cinemaPreferred || track.userDefault);
                const labelText = subtitleLabel(track);
                const evidence = file?.versionLabel ?? track.versionLabel ??
                  (!/^subtitle\.(?:MOVIE|S\d+E\d+)\./i.test(name) && name !== labelText && safeSubtitleLabel(name, 160) ? name : "");
                const heading = `${labelText} · ${track.ext.toUpperCase()}`;
                const hint = [origin, evidence, track.isForced && "强制", track.isHearingImpaired && "听障",
                  track.availability === "needs_network" && "需联网"].filter(Boolean).join(" · ");
                const ariaName = `${heading}（${hint}）`;
                return (
                  <div key={track.id} className="m2-owned-sub">
                    {cap.canSetLocalDefault ? (
                      <button
                        type="button"
                        data-act={`prefer-${track.id}`}
                        aria-pressed={preferred}
                        aria-label={`${preferred ? "取消默认" : "设为默认"} ${ariaName}`}
                        disabled={Boolean(busy)}
                        className="m2-owned-select"
                        onClick={() =>
                          void request(
                            `patch-${track.id}`,
                            path,
                            {
                              method: "PATCH",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ isDefault: !preferred }),
                            },
                            { track },
                          )
                        }
                      >
                        <span className="m2-owned-ring" aria-hidden="true">
                          {preferred && <Check size={12} strokeWidth={3} />}
                        </span>
                        <span className="m2-owned-copy">
                          <span>{heading}</span>
                          <small title={hint}>{hint}</small>
                        </span>
                      </button>
                    ) : (
                      <div className="m2-owned-select">
                        <span className="m2-owned-copy">
                          <span>{heading}</span>
                          <small title={hint}>{hint}</small>
                        </span>
                      </div>
                    )}
                    <a
                      href={path}
                      download={name}
                      title="下载字幕"
                      aria-label={`下载字幕 ${ariaName}`}
                      className="m2-owned-icon"
                    >
                      <Download size={15} aria-hidden="true" />
                    </a>
                    {removable && (
                      <button
                        type="button"
                        title="移除字幕"
                        aria-label={`删除字幕 ${ariaName}`}
                        disabled={Boolean(busy)}
                        className="m2-owned-icon"
                        onClick={() => {
                          setDeleting({ track, name: ariaName });
                          setStage("delete");
                        }}
                      >
                        <Trash2 size={15} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                );
              })}
            </section>
          )}

          {notice && (
            <p className="m2-sub-status" role="status">
              {notice}
            </p>
          )}
        </>
      )}

      {stage === "delete" && deleting && (
        <div className="m2-sub-confirm">
          <p>
            {deleting.track.origin === "cinema"
              ? "这会从影院移除共享字幕，其他设备将不再看到它。"
              : "只会从当前设备移除这份字幕。"}
          </p>
          <small className="block truncate text-[var(--m2-ink-2)]">{deleting.name}</small>
          <div className="m2-sub-actions">
            <Button variant="secondary" disabled={Boolean(busy)} onClick={abortAndReset}>
              取消
            </Button>
            <Button
              variant="danger"
              disabled={Boolean(busy)}
              onClick={() =>
                void request(
                  `delete-${deleting.track.id}`,
                  `/api/subtitles/${encodeURIComponent(deleting.track.id)}`,
                  { method: "DELETE" },
                )
              }
            >
              {deleting.track.origin === "cinema" ? "从影院删除" : "移除"}
            </Button>
          </div>
        </div>
      )}

      {stage === "setup" && manager && (
        <form className="m2-sub-setup" onSubmit={(event) => void saveInlineSource(event)}>
          <div className="m2-sub-field">
            <label htmlFor="subtitle-setup-provider">选择来源</label>
            <Popover.Root open={setupMenuOpen} onOpenChange={setSetupMenuOpen}>
              <Popover.Trigger asChild>
                <button
                  id="subtitle-setup-provider"
                  type="button"
                  aria-haspopup="listbox"
                  aria-expanded={setupMenuOpen}
                  className="m2-sub-ep-picker"
                >
                  <span>{setupProvider === "assrt" ? "射手网 (assrt)" : "SubDL"}</span>
                  <ChevronDown size={15} aria-hidden="true" />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  sideOffset={6}
                  align="start"
                  collisionPadding={12}
                  className="z-[600] w-[var(--radix-popover-trigger-width)] rounded-[14px] border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] p-1.5 shadow-[var(--m2-shadow-overlay)]"
                >
                  <div role="listbox" aria-label="来源服务">
                    {(["assrt", "subdl"] as const).map((provider) => (
                      <button
                        key={provider}
                        type="button"
                        role="option"
                        aria-selected={setupProvider === provider}
                        className="m2-sub-ep-option"
                        onClick={() => {
                          setSetupProvider(provider);
                          setSetupKey("");
                          setSetupError("");
                          setSetupMenuOpen(false);
                        }}
                      >
                        <span>{provider === "assrt" ? "射手网 (assrt)" : "SubDL"}</span>
                        {setupProvider === provider && <Check size={14} aria-hidden="true" />}
                      </button>
                    ))}
                  </div>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          </div>
          <div className="m2-sub-field">
            <label htmlFor="subtitle-setup-token">
              {setupProvider === "assrt" ? "assrt Token" : "SubDL API Key"}
            </label>
            <input
              id="subtitle-setup-token"
              type="password"
              autoComplete="off"
              className="m2-input h-11 w-full bg-[var(--m2-paper)] text-sm"
              placeholder={setupProvider === "assrt" ? "填写射手网 Token" : "填写 SubDL API Key"}
              value={setupKey}
              disabled={setupBusy}
              onChange={(event) => {
                setSetupKey(event.target.value);
                setSetupError("");
              }}
            />
          </div>
          {setupError && (
            <div className="m2-sub-notice is-warn" role="alert">
              <TriangleAlert size={15} aria-hidden="true" className="shrink-0" />
              <span>{setupError}</span>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <Link
              onClick={onCloseSheet}
              href={`/settings?tab=drives${storageId ? `&w=${encodeURIComponent(storageId)}` : ""}#subtitle-sources`}
              className="m2-sub-textbtn"
            >
              管理影院连接器
            </Link>
            <div className="flex items-center gap-2">
              <Button variant="secondary" disabled={setupBusy} onClick={abortAndReset}>
                取消
              </Button>
              <Button type="submit" variant="primary" disabled={setupBusy || !setupKey.trim()}>
                {setupBusy ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : null}
                连接并返回
              </Button>
            </div>
          </div>
        </form>
      )}

      {stage === "importing" && (
        <div className="m2-sub-outcome" role="status">
          <Loader2 className="animate-spin text-[var(--m2-accent-text)]" size={26} aria-hidden="true" />
          <h3>{checking ? "正在核对收录结果…" : cap.uploadMode === "session" ? "正在挂载到本机…" : "等待主机确认收录…"}</h3>
          <small>确认前不会显示为已共享。</small>
        </div>
      )}

      {stage === "ready" && readyOutcome && (() => {
        const readyTrack = readyOutcome.selectedTrack;
        const readyEpisode = readyOutcome.targetEpisode;
        const readyMatchesEpisode =
          !series || (readyEpisode > 0 && (episodeNumbers.length === 0 || episodeNumbers.includes(readyEpisode)));
        const readyTrackMatches = Boolean(
          readyOutcome.selectedId &&
            readyTrack &&
            readyTrack.id === readyOutcome.selectedId &&
            matchesEpisodeCoordinate(readyTrack, series, seasonNumber, readyEpisode),
        );
        const readyFormatSupported = Boolean(readyTrack && (desktop || readyTrack.ext.toLowerCase() !== "sup"));
        const readyEpisodePlayable = canPlayEpisode
          ? canPlayEpisode(series ? seasonNumber : 1, series ? readyEpisode : 1)
          : true;
        const canWatchReady = Boolean(
          onWatch && readyMatchesEpisode && readyTrackMatches && readyFormatSupported && readyEpisodePlayable,
        );
        const watchBlockedHint = !onWatch || canWatchReady
          ? null
          : readyTrack && !desktop && readyTrack.ext.toLowerCase() === "sup"
            ? "网页端暂不支持 SUP 图形字幕，请先选其他字幕轨或使用桌面端播放。"
            : !readyMatchesEpisode || !readyTrackMatches
              ? "请先选择对应剧集和可用字幕轨后再带字幕播放。"
              : "当前剧集暂不可播放。";
        return (
          <div className="m2-sub-outcome">
            <CircleCheck size={34} className="text-[var(--m2-accent)]" aria-hidden="true" />
            <h3>{readyOutcome.display}</h3>
            <p data-sub-result role="status">
              {readyOutcome.message}
            </p>
            {watchBlockedHint && (
              <small className="block text-xs text-[var(--m2-ink-2)]">{watchBlockedHint}</small>
            )}
            <div className="m2-sub-actions">
              <Button variant="secondary" onClick={abortAndReset}>
                管理字幕
              </Button>
              {canWatchReady && onWatch && (
                <Button
                  variant="primary"
                  onClick={() =>
                    onWatch({
                      seasonNumber,
                      episodeNumber: readyEpisode,
                      subtitleId: readyOutcome.selectedId,
                      selectedTrack: readyOutcome.selectedTrack,
                    })
                  }
                >
                  <Play size={15} fill="currentColor" aria-hidden="true" />
                  带字幕播放
                </Button>
              )}
            </div>
          </div>
        );
      })()}

      {error && (
        <div className="m2-sub-notice is-bad" role="alert">
          <TriangleAlert size={16} aria-hidden="true" className="shrink-0" />
          <span>{error}</span>
        </div>
      )}
    </section>
  );
}
