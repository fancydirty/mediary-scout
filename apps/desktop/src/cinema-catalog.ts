import type { CinemaEdition, CinemaEpisode, CinemaInput } from "./cinema-types.js";
import { isLocalPlaybackUrl } from "./playback-cutoff.js";
import { sanitizeSubtitleRefs, type MpvStructuredSubtitleRef } from "./mpv-subtitles.js";
import type { MpvQueueTrack } from "./mpv-player.js";

export type CinemaSelection = { episode: CinemaEpisode; edition: CinemaEdition };
export type CinemaCatalog = CinemaInput & { initial: CinemaSelection; tmdbId: number; mediaType: "movie" | "tv" | "anime" };
export type ResolvedCinemaTrack = { track: MpvQueueTrack; onCleanup?: () => void };
export type CinemaResolver = (target: CinemaSelection, signal: AbortSignal) => Promise<ResolvedCinemaTrack | null>;

type PlayableRow = {
  embyItemId?: string;
  obtained: boolean;
  allMissingOnDrive?: boolean;
  driveBadges?: Array<Pick<CinemaEdition, "mediaSourceId" | "storageId"> & { playable?: boolean }>;
};
type PlaybackSheet = {
  desktopPlayback?: boolean;
  view: { tmdbId: number } & (PlayableRow & { kind: "movie" } | {
    kind: "tv"; mediaType?: "tv" | "anime"; seasons: { seasonNumber: number; episodes: PlayableRow[] }[];
  });
  playbackTokens: Record<string, string>;
  progressByEpisode?: Record<string, { played: boolean; positionTicks: number; progressPercent: number }>;
  subtitles: Array<MpvStructuredSubtitleRef & {
    source: "local" | "drive"; mediaSourceId?: string; episodeCode: string; seasonNumber: number; userDefault?: boolean;
  }>;
};

const drives = new Map([
  ["115", "115 网盘"], ["夸克", "夸克网盘"], ["123", "123 云盘"],
  ["UC", "UC 网盘"], ["天翼", "天翼云盘"], ["光鸭", "光鸭云盘"], ["PikPak", "PikPak 网盘"],
]);

// Never reflect a URL, a credential, or the path of a temporary subtitle as a label.
export function cinemaLabel(value: unknown, max = 80): string {
  if (typeof value !== "string" || /:\/\/|(?:^|\s)(?:[A-Za-z]:[\\/]|\/\S+\/|\\\\)|(?:ticket|cookie|authorization|api_key|token)\s*[:=]/i.test(value)) return "";
  return Array.from(value.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u206f]/g, " ")
    .replaceAll("\\", "＼").replaceAll("{", "｛").replaceAll("}", "｝").trim()).slice(0, max).join("");
}

function positive(n: unknown): n is number { return typeof n === "number" && Number.isFinite(n) && n > 0; }
function validSource(id: unknown): id is string { return typeof id === "string" && /^ms_[A-Za-z0-9_-]{1,1024}$/.test(id); }
function validStorageId(id: unknown): id is string { return typeof id === "string" && id.length > 0 && id.length <= 256; }

const TICKS_PER_SECOND = 10_000_000;

export function sheetResumeSeconds(
  progress: { played: boolean; positionTicks: number; progressPercent: number } | undefined,
): number {
  if (!progress || progress.played || progress.progressPercent <= 0) return 0;
  if (!positive(progress.positionTicks)) return 0;
  return progress.positionTicks / TICKS_PER_SECOND;
}

function resolveStartSeconds(
  progressByEpisode: PlaybackSheet["progressByEpisode"],
  key: string,
  fallbackSeconds: number,
): number {
  if (!progressByEpisode) return fallbackSeconds;
  return sheetResumeSeconds(progressByEpisode[key]);
}

export function cinemaCatalog(raw: CinemaInput | undefined, launch: MpvQueueTrack, base: string | null): CinemaCatalog | undefined {
  const { tmdbId, mediaType } = launch;
  if (!raw || !Array.isArray(raw.episodes) || !tmdbId || !Number.isSafeInteger(tmdbId) || !mediaType ||
      !isLocalPlaybackUrl(launch.url, base)) return;
  const url = new URL(launch.url);
  if (url.pathname !== "/api/playback/local/" + launch.embyItemId) return;
  const episodes: CinemaEpisode[] = [];
  const seen = new Set<string>();
  for (const ep of raw.episodes.slice(0, 4096)) {
    if (!ep || !Array.isArray(ep.editions)) continue;
    const { itemId, seasonNumber, episodeNumber } = ep;
    if (!Number.isSafeInteger(seasonNumber) || seasonNumber < 0 || !Number.isSafeInteger(episodeNumber) ||
        episodeNumber <= 0 || seen.has(itemId)) continue;
    if (mediaType === "movie" ? itemId !== "mov_" + tmdbId || seasonNumber !== 1 || episodeNumber !== 1 :
        itemId !== ["ep", mediaType === "anime" ? "an" : "tv", tmdbId, seasonNumber, episodeNumber].join("_")) continue;
    const editions: CinemaEdition[] = [];
    for (const source of ep.editions.slice(0, 64)) {
      if (!source || !validSource(source.mediaSourceId) || typeof source.storageId !== "string" ||
          !source.storageId || source.storageId.length > 256 ||
          editions.some(e => e.mediaSourceId === source.mediaSourceId)) continue;
      editions.push({
        mediaSourceId: source.mediaSourceId,
        storageId: source.storageId,
        brandLabel: drives.get(source.brandLabel) ?? "网盘",
        quality: cinemaLabel(source.quality, 28) || null,
        ...(source.multipart === true && { multipart: true }),
        sizeBytes: positive(source.sizeBytes) && Number.isSafeInteger(source.sizeBytes) ? source.sizeBytes : null,
        ...(cinemaLabel(source.codec, 20) ? { codec: cinemaLabel(source.codec, 20) } : {}),
        ...(cinemaLabel(source.hdr, 20) ? { hdr: cinemaLabel(source.hdr, 20) } : {}),
        ...(positive(source.durationSeconds) && source.durationSeconds < 864000 ? { durationSeconds: source.durationSeconds } : {}),
        ...(typeof source.durationDiffSeconds === "number" && Number.isFinite(source.durationDiffSeconds) && Math.abs(source.durationDiffSeconds) < 864000
          ? { durationDiffSeconds: Math.round(source.durationDiffSeconds) }
          : {}),
        ...(cinemaLabel(source.cutEvidence, 40) ? { cutEvidence: cinemaLabel(source.cutEvidence, 40) } : {}),
        ...(cinemaLabel(source.audioSummary, 40) ? { audioSummary: cinemaLabel(source.audioSummary, 40) } : {}),
      });
    }
    if (!editions.length) continue;
    seen.add(itemId);
    episodes.push({ itemId, seasonNumber, episodeNumber, editions, title: cinemaLabel(ep.title, 48),
      runtimeMinutes: positive(ep.runtimeMinutes) ? Math.round(ep.runtimeMinutes) : null,
      still: typeof ep.still === "string" && /^\/?[A-Za-z0-9_-]{1,120}\.(?:jpg|jpeg|png|webp)$/i.test(ep.still)
        ? ep.still.replace(/^\//, "") : null,
      startSeconds: positive(ep.startSeconds) && ep.startSeconds < 864000 ? ep.startSeconds : 0,
      ...(validSource(ep.preferredSourceId) ? { preferredSourceId: ep.preferredSourceId } : {}),
      ...(typeof ep.nextItemId === "string" && ep.nextItemId.length <= 128 ? { nextItemId: ep.nextItemId } : {}) });
  }
  episodes.sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
  for (const [i, ep] of episodes.entries()) {
    const next = episodes[i + 1];
    if (!next || !ep.seasonNumber || next.itemId !== ep.nextItemId ||
        !(next.seasonNumber === ep.seasonNumber && next.episodeNumber === ep.episodeNumber + 1 ||
          next.seasonNumber === ep.seasonNumber + 1 && next.episodeNumber === 1)) delete ep.nextItemId;
  }
  const episode = episodes.find(ep => ep.itemId === launch.embyItemId &&
    ep.seasonNumber === launch.seasonNumber && ep.episodeNumber === launch.episodeNumber);
  const edition = episode?.editions.find(e => e.mediaSourceId === url.searchParams.get("MediaSourceId"));
  if (!episode || !edition) return;
  episode.preferredSourceId = edition.mediaSourceId;
  const preferredStorageId = validStorageId(raw.preferredStorageId) ? raw.preferredStorageId : edition.storageId;
  const from = cinemaLabel(raw.fallback?.from, 20);
  return { title: cinemaLabel(raw.title) || "巡影播放", autoplayNext: raw.autoplayNext === true,
    ...(from && { fallback: { from, duration: positive(raw.fallback?.duration) ? raw.fallback.duration : 0 } }),
    preferredStorageId, tmdbId, mediaType, episodes, initial: { episode, edition } };
}

export function selectEpisode(
  episode: CinemaEpisode,
  current: CinemaSelection,
  preferredStorageId?: string,
): CinemaSelection {
  const edition =
    episode.editions.find(e => e.mediaSourceId === episode.preferredSourceId) ??
    (preferredStorageId ? episode.editions.find(e => e.storageId === preferredStorageId) : undefined) ??
    episode.editions.find(e => e.storageId === current.edition.storageId) ??
    episode.editions[0]!;
  return { episode, edition };
}

// The loopback server, not the renderer's launch payload, issues a fresh scoped
// ticket and supplies the current inventory and subtitle bindings on each choice.
export async function resolveCinemaTrack(
  catalog: CinemaCatalog, { episode: ep, edition }: CinemaSelection,
  deps: { base: string; userAgent: string; signal: AbortSignal; denied: () => void; fetch: typeof fetch },
): Promise<MpvQueueTrack | null> {
  const { base, signal } = deps;
  const { tmdbId, mediaType, title } = catalog;
  const { itemId, seasonNumber, episodeNumber } = ep;
  const { mediaSourceId } = edition;
  const init = { signal, redirect: "manual", cache: "no-store", credentials: "omit" } as const;
  const response = await deps.fetch(base + "api/media/" + tmdbId + "?t=" + mediaType + "&intent=play", init);
  if (!response.ok) {
    if ([401, 402, 403].includes(response.status)) deps.denied();
    await response.body?.cancel();
    return null;
  }
  const sheet: PlaybackSheet = await response.json();
  const view = sheet?.view;
  if (signal.aborted || !sheet?.desktopPlayback || view?.tmdbId !== tmdbId ||
      (view.kind === "movie" ? "movie" : view.mediaType ?? "tv") !== mediaType) return null;
  const row = view.kind === "movie" ? view : view.seasons?.find(s => s.seasonNumber === seasonNumber)
    ?.episodes?.find(e => e.embyItemId === itemId);
  const badge = row?.driveBadges?.find(b => b.mediaSourceId === mediaSourceId && b.storageId === edition.storageId);
  const ticket = sheet.playbackTokens?.[itemId];
  if (row?.embyItemId !== itemId || !row.obtained || row.allMissingOnDrive || !badge?.playable ||
      typeof ticket !== "string" || !/^pt_[\w-]+\.[\w-]+$/.test(ticket)) return null;
  const url = new URL("api/playback/local/" + itemId, base);
  url.search = new URLSearchParams({ ticket, MediaSourceId: mediaSourceId, strictSource: "1" }).toString();
  if (!isLocalPlaybackUrl(url.href, base)) return null;

  // Check the exact copy *before* interrupting the old stream. Never follow a
  // signed redirect here, or send an agent bearer to either playback endpoint.
  const probe = await deps.fetch(url.href, { ...init, method: "HEAD", headers: { "User-Agent": deps.userAgent } });
  await probe.body?.cancel();
  if (probe.status === 402 || probe.status === 403) deps.denied();
  if (signal.aborted || !(probe.status === 200 || probe.status === 206 ||
      (probe.status === 302 && !!probe.headers.get("location")))) return null;
  const subs = Array.isArray(sheet.subtitles) ? sheet.subtitles.filter(sub => {
    if (sub.source === "drive" && sub.mediaSourceId && sub.mediaSourceId !== mediaSourceId) return false;
    if (mediaType === "movie") return true;
    const code = /^(?:S(\d+))?E(\d+)$/i.exec(sub.episodeCode?.trim());
    return code && sub.seasonNumber === seasonNumber && (!code[1] || Number(code[1]) === seasonNumber) &&
      Number(code[2]) === episodeNumber;
  }).map(s => ({ ...s, isDefault: s.userDefault ?? s.isDefault,
    displayTitle: s.displayTitle?.replace(/\s*\((?:ASS|SSA|SRT|VTT|SUP)\)(?: · 网盘)?(?=$| #\d+$)/i, "")
      .replace(/\s+#\d+$/i, m => s.versionLabel ? "" : m) }))
    .sort((a, b) => Number(!!b.cinemaPreferred) - Number(!!a.cinemaPreferred) ||
      Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault))) : [];
  const subtitles = sanitizeSubtitleRefs(subs);
  // The sheet has already applied the shared resume floor to progressPercent.
  // Avoid reusing launch-time progress when returning to an episode just left.
  const startSeconds = resolveStartSeconds(sheet.progressByEpisode, seasonNumber + ":" + episodeNumber, ep.startSeconds);
  // Episode progress and TMDB runtimes are shared by cuts. Only use an exact
  // per-copy duration from the provider or mpv itself.
  const duration = Number(probe.headers.get("Content-Duration"));
  return { url: url.href, title: mediaType === "movie" ? title : title + " S" + seasonNumber + "E" + episodeNumber,
    tmdbId, mediaType, seasonNumber, episodeNumber, embyItemId: itemId, startSeconds,
    ...(positive(duration) ? { knownDurationSeconds: duration } : {}), ...(subtitles ? { subtitles } : {}) };
}
