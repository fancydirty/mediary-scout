/**
 * Hardened out-of-process `mpv` JSON IPC hardware player controller for Mediary Desktop (Electron).
 *
 * Design grounded in official `mpv` v0.42 IPC spec (`DOCS/man/ipc.rst`), Jellyfin MPV Shim,
 * SPlayer, Feishin, and 网易爆米花 (Filmly) live teardown findings:
 *  - ZERO secrets/URLs/tokens on process `argv`: launches `--idle=once`, connects over
 *    a verified `0o700`-only Unix socket (with macOS 104-byte `sun_path` guard) or Windows
 *    named pipe, sets properties over IPC, and calls `["loadfile", url, "replace"]`.
 *  - After `file-loaded`, switches `idle=yes` over IPC so real `mpv` stays alive through
 *    transient `end-file (reason: "error")` to execute up to 3x in-window URL-refresh reloads,
 *    with in-window replay for Cinema, or IPC `quit` on legacy EOF or an unrecoverable error.
 *  - Dedicated zero-dep `MpvIpcClient` with sequential exponential-backoff connect (1 socket
 *    at a time, zero microtask error-handler window), UTF-8 resilient partial-chunk `\n` framing,
 *    `request_id` correlation, and single-fire `onClose`.
 *  - Serialized `launch()`/`stop()` via `stoppingPromise` + `launchGeneration` preventing
 *    orphan processes on rapid double-clicks; cached `finalFlushPromise` + `endedEventEmitted`
 *    guaranteeing final progress lands in SQLite BEFORE `ended` reaches renderer.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  choosePreferredAudioTrack,
  extractAudioPreference,
  FileAudioPreferenceStore,
  normalizeAudioLanguage,
  type AudioPreferenceStore,
} from "./audio-preferences.js";
import { CinemaOsc, cinemaArgs, cinemaSnapshot, externalMpvOptions, guardDesktopGeometry } from "./mpv-osc.js";
import { cinemaLabel, type CinemaCatalog, type CinemaResolver, type ResolvedCinemaTrack } from "./cinema-catalog.js";
import { loadfileSignature } from "./cinema-load.js";
import { isLocalPlaybackUrl } from "./playback-cutoff.js";
import { CinemaSession } from "./cinema-session.js";
import type { CinemaArt } from "./cinema-stills.js";
import type { CinemaInput } from "./cinema-types.js";
import type { DevicePreferences } from "./device-preferences.js";
import type { PlaybackReceipt } from "@media-track/workflow";
import {
  CHINESE_SUBTITLE_LANGUAGES,
  embeddedSubtitles,
  orderMpvSubtitles,
  selectedMpvSubtitle,
  type MpvLocalSubtitleFile,
  type MpvStructuredSubtitleRef,
} from "./mpv-subtitles.js";

export {
  choosePreferredAudioTrack,
  FileAudioPreferenceStore,
  normalizeAudioLanguage,
  orderMpvSubtitles,
  type AudioPreferenceStore,
  type MpvLocalSubtitleFile,
  type MpvStructuredSubtitleRef,
};

export interface MpvQueueTrack {
  url: string;
  title: string;
  startSeconds?: number;
  knownDurationSeconds?: number;
  subtitleUrls?: string[];
  subtitles?: MpvStructuredSubtitleRef[];
  localSubtitles?: MpvLocalSubtitleFile[];
  preferredSubtitleId?: string;
  embyItemId?: string;
  tmdbId?: number;
  mediaType?: "movie" | "tv" | "anime";
  seasonNumber?: number;
  episodeNumber?: number;
}

export interface MpvLaunchRequest {
  url: string;
  title: string;
  cinema?: CinemaInput;
  startSeconds?: number;
  knownDurationSeconds?: number;
  headers?: Record<string, string>;
  /** Legacy fallback HTTP subtitle URLs (stripped by main.ts when using pre-fetched local files). */
  subtitleUrls?: string[];
  /** Structured subtitle descriptors pre-fetched by Electron main into a 0o700 temp dir. */
  subtitles?: MpvStructuredSubtitleRef[];
  /** Pre-fetched local subtitle files attached via IPC `sub-add` after `file-loaded`. */
  localSubtitles?: MpvLocalSubtitleFile[];
  /** One-shot explicit external subtitle selection for this launch only; never mutates device preferences. */
  preferredSubtitleId?: string;
  /** Optional consecutive playable episode queue for seamless in-window auto-advance on EOF. */
  queue?: MpvQueueTrack[];
  embyItemId?: string;
  tmdbId?: number;
  mediaType?: "movie" | "tv" | "anime";
  seasonNumber?: number;
  episodeNumber?: number;
}

export interface MpvTrackIdentity {
  title: string;
  embyItemId?: string;
  tmdbId?: number;
  mediaType?: "movie" | "tv" | "anime";
  seasonNumber?: number;
  episodeNumber?: number;
}

export interface MpvProgressEvent {
  clientSessionId: string;
  clientTimestampMs: number;
  event: "timeupdate" | "pause" | "seek" | "close" | "ended";
  positionSeconds: number;
  durationSeconds: number;
  played: boolean;
  ended: boolean;
  track?: MpvTrackIdentity;
}

export interface MpvUiEvent {
  type: "started" | "progress" | "progress-saved" | "progress-save-failed" | "ended" | "error";
  receipt?: PlaybackReceipt;
  clientSessionId?: string;
  title?: string;
  embyItemId?: string;
  tmdbId?: number;
  mediaType?: "movie" | "tv" | "anime";
  seasonNumber?: number;
  episodeNumber?: number;
  positionSeconds?: number;
  durationSeconds?: number;
  played?: boolean;
  paused?: boolean;
  reason?: string;
  message?: string;
}

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const MIN_TRACKED_DURATION_SECONDS = 60;

/** Only an authenticated write for this exact sample can produce a saved event.
 * Keep the URL, headers and token entirely in the main process. */
export async function postMpvProgress(
  sample: MpvProgressEvent,
  send: (body: string) => Promise<Response>,
): Promise<{ kind: "denied" | "failed" | "permanent_failed" | "ignored" } | { kind: "committed"; receipt: PlaybackReceipt }> {
  const { track, clientSessionId, clientTimestampMs, event, positionSeconds, durationSeconds } = sample;
  if (!track?.tmdbId || !track.mediaType) return { kind: "permanent_failed" };
  const { tmdbId, mediaType } = track;
  const seasonNumber = mediaType === "movie" ? 1 : track.seasonNumber ?? 1;
  const episodeNumber = mediaType === "movie" ? 1 : track.episodeNumber ?? 1;
  try {
    const response = await send(JSON.stringify({ tmdbId, mediaType, seasonNumber, episodeNumber,
      positionSeconds, durationSeconds, event, clientSessionId, clientTimestampMs }));
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if ([401, 402, 403].includes(response.status)) return { kind: "denied" };
      if ([400, 415, 422].includes(response.status)) return { kind: "permanent_failed" };
      return { kind: "failed" };
    }
    const saved = await response.json();
    if (saved?.ok !== true) return { kind: "failed" };
    if (saved.ignored) return { kind: "ignored" };
    if (saved.tmdbId !== tmdbId || saved.mediaType !== mediaType || saved.seasonNumber !== seasonNumber ||
        saved.episodeNumber !== episodeNumber || saved.clientSessionId !== clientSessionId ||
        saved.clientTimestampMs !== clientTimestampMs || typeof saved.played !== "boolean" ||
        typeof saved.lastPlayedAt !== "string" || !ISO_TIMESTAMP_RE.test(saved.lastPlayedAt) ||
        !Number.isFinite(Date.parse(saved.lastPlayedAt)) ||
        ![saved.positionTicks, saved.durationTicks, saved.playCount, saved.progressPercent, saved.remainingMinutes]
          .every(n => Number.isSafeInteger(n) && n >= 0) ||
        saved.progressPercent > 100 ||
        (durationSeconds > 0 && saved.durationTicks <= 0) ||
        (saved.durationTicks > 0 && saved.positionTicks > saved.durationTicks)) return { kind: "failed" };
    const { positionTicks, durationTicks, played, playCount, progressPercent, remainingMinutes, lastPlayedAt } = saved;
    return { kind: "committed", receipt: { tmdbId, mediaType, seasonNumber, episodeNumber, clientSessionId,
      clientTimestampMs, positionTicks, durationTicks, played, playCount, progressPercent, remainingMinutes, lastPlayedAt } };
  } catch {
    return { kind: "failed" };
  }
}

export interface MpvResolutionDeps {
  platform?: NodeJS.Platform;
  darwinMajor?: number;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  customBinaryPath?: string;
  isExecutable?: (candidate: string) => boolean;
}

export interface MpvIpcMessage {
  event?: string;
  args?: string[];
  playlist_entry_id?: number;
  name?: string;
  id?: number;
  data?: unknown;
  reason?: string;
  file_error?: string;
  request_id?: number;
  error?: string;
}

export interface MpvSessionState {
  interruption?: { kind: "promo" | "cut"; position: number; reference: number; minute: boolean };
  fileLoaded: boolean;
  positionSeconds: number;
  durationSeconds: number;
  paused: boolean;
  seeking: boolean;
  eofReached: boolean;
  endFileReason: string | null;
}

const MACOS_SUN_PATH_SAFE_BYTES = 96; // macOS struct sockaddr_un.sun_path max is 104 bytes incl. NUL
const MAX_IPC_BUFFER_BYTES = 1024 * 1024;
const STDERR_RING_MAX_CHARS = 4096;
const DEFAULT_MAX_URL_REFRESH_RETRIES = 3;
// Headers that MUST NEVER be forwarded to mpv (FFmpeg persists custom headers across 302 CDN redirects!)
const BLOCKED_IPC_HEADERS = new Set(["authorization", "cookie", "host"]);
type MpvPlaybackPreferences = Pick<DevicePreferences, "speed" | "subtitles" | "subtitleSize">;

function defaultIsExecutable(candidate: string): boolean {
  try {
    // Check isFile() BEFORE accessSync: on Windows, X_OK falls back to F_OK and matches directories!
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function getMpvInstallHint(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") {
    return "macOS：在终端运行 brew install mpv，安装后再次点击播放。";
  }
  if (platform === "win32") {
    return "Windows：在终端运行 winget install shinchiro.mpv（或 scoop install mpv），安装后再次点击播放。";
  }
  return "Linux：使用系统包管理器安装 mpv（如 sudo apt install mpv），安装后再次点击播放。";
}

function bundledMpvPath(
  resourcesPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
  darwinMajor?: number,
): string | undefined {
  if (!resourcesPath) return undefined;
  if (platform === "win32") {
    return path.join(resourcesPath, "bin", "mpv.exe");
  }
  if (platform === "darwin" && (darwinMajor ?? Number.parseInt(os.release(), 10)) >= 24) {
    return path.join(resourcesPath, "bin", "mpv.app", "Contents", "MacOS", "mpv");
  }
  return undefined;
}

/**
 * Locate bundled or system `mpv` binary deterministically across macOS / Windows / Linux.
 * NEVER returns `iina-cli` (IINA uses its own URL scheme and rejects raw mpv IPC flags).
 */
export function resolveMpvBinary(deps: MpvResolutionDeps = {}): string | null {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const check = deps.isExecutable ?? defaultIsExecutable;
  const exeName = platform === "win32" ? "mpv.exe" : "mpv";

  const candidates: string[] = [];
  const envOverride = env.MEDIA_TRACK_MPV_PATH?.trim();
  if (envOverride) candidates.push(envOverride);

  const customPath = deps.customBinaryPath?.trim();
  if (customPath) candidates.push(customPath);

  if (deps.resourcesPath) {
    // mpv's official arm64 build for macOS 15+ needs its adjacent dylibs.
    const bundled = bundledMpvPath(deps.resourcesPath, platform, deps.darwinMajor);
    if (bundled) candidates.push(bundled);
    const flatBundled = path.join(deps.resourcesPath, "bin", exeName);
    if (flatBundled !== bundled) candidates.push(flatBundled);
  }

  if (platform === "darwin") {
    const home = env.HOME?.trim() || os.homedir();
    candidates.push(
      "/opt/homebrew/bin/mpv",
      "/usr/local/bin/mpv",
      "/opt/local/bin/mpv",
      "/Applications/mpv.app/Contents/MacOS/mpv",
      ...(home ? [path.join(home, "Applications", "mpv.app", "Contents", "MacOS", "mpv")] : []),
    );
  } else if (platform === "win32") {
    const programFiles = env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const localAppData = env.LOCALAPPDATA ?? "";
    const userProfile = env.USERPROFILE ?? "";
    const programData = env.ProgramData ?? "C:\\ProgramData";
    if (localAppData) {
      candidates.push(
        path.join(localAppData, "Microsoft", "WinGet", "Links", "mpv.exe"),
        path.join(localAppData, "Programs", "mpv", "mpv.exe"),
      );
    }
    if (userProfile) {
      candidates.push(
        path.join(userProfile, "scoop", "shims", "mpv.exe"),
        path.join(userProfile, "scoop", "apps", "mpv", "current", "mpv.exe"),
        path.join(userProfile, "scoop", "apps", "mpv-git", "current", "mpv.exe"),
      );
    }
    candidates.push(
      path.join(programFiles, "mpv", "mpv.exe"),
      path.join(programFiles, "MPV Player", "mpv.exe"),
      path.join(programFilesX86, "mpv", "mpv.exe"),
      path.join(programData, "chocolatey", "bin", "mpv.exe"),
    );
  } else {
    candidates.push("/usr/bin/mpv", "/usr/local/bin/mpv", "/snap/bin/mpv");
  }

  for (const candidate of candidates) {
    if (candidate && check(candidate)) {
      return candidate;
    }
  }

  const pathEnv = env.PATH ?? "";
  const sep = platform === "win32" ? ";" : ":";
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const full = path.join(trimmed, exeName);
    if (check(full)) return full;
  }

  return null;
}

export function sanitizeMpvHeaderValue(raw: string): string {
  return raw.replace(/[\r\n\u0000]/g, "").trim();
}

export function redactSensitiveText(raw: string): string {
  return raw
    .replace(
      /([?&](?:api_key|ticket|token|access_token|auth|auth_key|sign|signature|sig|secret|password)=)[^&\s"'<>]+/gi,
      "$1[REDACTED]",
    )
    .replace(/(Authorization\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(/(X-Emby-Token\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(/(X-MediaBrowser-Token\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(/(Cookie\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(/(Token\s*=\s*"?)[^",\s\r\n]+("?)/gi, "$1[REDACTED]$2");
}

/**
 * Filmly-aligned resume guard: do not seek if <= 5s from start OR <= 5s from end
 * (otherwise starting right at credits triggers immediate EOF exit).
 */
export function shouldResetResumeOnStartup(startSeconds?: number, durationSeconds?: number): boolean {
  if (typeof startSeconds !== "number" || !Number.isFinite(startSeconds) || startSeconds <= 5) {
    return true;
  }
  if (
    typeof durationSeconds === "number" &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > 10 &&
    durationSeconds - startSeconds <= 5
  ) {
    return true;
  }
  return false;
}

/**
 * Verify or create a non-symlink directory strictly owned by current UID with `0o700` permissions.
 * If an existing directory has loose permissions (e.g. `0o755`), explicitly tightens it via `chmodSync(0o700)`
 * and re-verifies with `lstatSync`!
 */
function ensureOwnerOnlyDir(dirPath: string): boolean {
  try {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    let st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o077) !== 0) {
      chmodSync(dirPath, 0o700);
      st = lstatSync(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      if ((st.mode & 0o077) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Exclusively create a brand-new `0o700` owner-only directory (`mkdirSync` WITHOUT `recursive: true`
 * so an already-existing directory throws `EEXIST` and is NEVER claimed as owned by this session!).
 */
function createExclusiveOwnerOnlyDir(dirPath: string): boolean {
  try {
    mkdirSync(dirPath, { mode: 0o700 });
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o077) !== 0) {
      chmodSync(dirPath, 0o700);
      const st2 = lstatSync(dirPath);
      if (st2.isSymbolicLink() || !st2.isDirectory() || (st2.mode & 0o077) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface MpvIpcPathResult {
  socketPath: string;
  /** Non-null ONLY when this call exclusively created a fresh per-session fallback directory. */
  createdDir: string | null;
}

/**
 * Build a secure, length-bounded IPC endpoint path with explicit fallback-directory ownership:
 *  - Windows: `\\.\pipe\mediary-mpv-<pid>-<suffix>`
 *  - POSIX: verified `0o700` owner-only non-symlink directory + strict `<= 96` byte check
 *    (macOS 104-byte `sun_path` cap), failing closed if no secure directory can be guaranteed.
 */
export function buildMpvIpcPathWithOwner(
  platform: NodeJS.Platform = process.platform,
  id?: string,
  options?: { tmpDir?: string; createDir?: boolean },
): MpvIpcPathResult {
  const cleanedId = (id ?? "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16);
  const suffix = cleanedId || randomBytes(6).toString("hex");
  if (platform === "win32") {
    return { socketPath: `\\\\.\\pipe\\mediary-mpv-${process.pid}-${suffix}`, createdDir: null };
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const baseTmp = options?.tmpDir ?? os.tmpdir();
  const primaryDir = path.join(baseTmp, `mt-${uid}`);
  const primaryPath = path.join(primaryDir, `m-${suffix}.sock`);

  let chosenDir = primaryDir;
  let chosenPath = primaryPath;
  if (Buffer.byteLength(primaryPath, "utf8") > MACOS_SUN_PATH_SAFE_BYTES) {
    chosenDir = path.join("/tmp", `mt-${uid}`);
    chosenPath = path.join(chosenDir, `m-${suffix}.sock`);
  }

  if (options?.createDir !== false) {
    if (!ensureOwnerOnlyDir(chosenDir)) {
      for (let attempt = 0; attempt < 4; attempt++) {
        const fallbackDir = path.join("/tmp", `mt-${uid}-${process.pid}-${randomBytes(3).toString("hex")}`);
        if (!createExclusiveOwnerOnlyDir(fallbackDir)) continue;
        const candidatePath = path.join(fallbackDir, `m-${suffix}.sock`);
        if (Buffer.byteLength(candidatePath, "utf8") > MACOS_SUN_PATH_SAFE_BYTES) {
          try {
            rmSync(fallbackDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
          throw new Error("MPV_IPC_PATH_TOO_LONG: IPC socket path exceeds macOS sun_path limit");
        }
        return { socketPath: candidatePath, createdDir: fallbackDir };
      }
      throw new Error("MPV_IPC_DIR_INSECURE: unable to create private 0700 directory for mpv IPC socket");
    }
  }

  return { socketPath: chosenPath, createdDir: null };
}

export function buildMpvIpcPath(
  platform: NodeJS.Platform = process.platform,
  id?: string,
  options?: { tmpDir?: string; createDir?: boolean },
): string {
  return buildMpvIpcPathWithOwner(platform, id, options).socketPath;
}

export function isAllowedMpvMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Build comma-safe `--http-header-fields-append` CLI arguments when CLI header injection is needed,
 * stripping sensitive headers (`Authorization` / `Cookie` / `Host`) that FFmpeg forwards across 302s.
 */
export function buildHeaderAppendArgs(headers?: Record<string, string>): string[] {
  return formatIpcHttpHeaderFields(headers).map((entry) => `--http-header-fields-append=${entry}`);
}

export function formatIpcHttpHeaderFields(headers?: Record<string, string>): string[] {
  if (!headers) return [];
  const list: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    const cleanKey = sanitizeMpvHeaderValue(k);
    const cleanVal = sanitizeMpvHeaderValue(v);
    if (!cleanKey || !cleanVal) continue;
    if (BLOCKED_IPC_HEADERS.has(cleanKey.toLowerCase())) continue;
    list.push(`${cleanKey}: ${cleanVal}`);
  }
  return list;
}

/**
 * Build static, secret-free `mpv` spawn arguments.
 * Media URLs, `?api_key=...`, and custom HTTP headers are NEVER placed in `argv` — they are
 * delivered over the private JSON IPC socket after connect (`--idle=once` + IPC `loadfile`).
 */
export function buildMpvArgs(input: {
  ipcPath: string;
  cinemaDir?: string;
  supported?: Set<string>;
  userAgent?: string;
  playbackPreferences?: MpvPlaybackPreferences;
}): string[] {
  const ua = sanitizeMpvHeaderValue(input.userAgent || "MediaryDesktop/2.0");
  const preferences = input.playbackPreferences;
  const subtitleScale = preferences?.subtitleSize === "sm" ? 0.8 : preferences?.subtitleSize === "lg" ? 1.25 : 1;
  return [
    "--no-config",
    "--load-scripts=no",
    ...(input.cinemaDir ? cinemaArgs(input.cinemaDir, input.supported) : []),
    "--resume-playback=no",
    "--title=${media-title} · Mediary",
    "--idle=once",
    "--force-window=immediate",
    "--no-terminal",
    "--hwdec=auto-safe",
    "--keep-open=no",
    "--loop-file=no",
    "--loop-playlist=no",
    "--save-position-on-quit=no",
    "--cache=yes",
    // Bound desktop memory while allowing ~45 s ahead at 96 Mbps.
    "--cache-secs=60",
    "--demuxer-max-bytes=512MiB",
    "--demuxer-max-back-bytes=100MiB",
    "--demuxer-readahead-secs=60",
    // Let the demuxer choose how much to probe for each container and track set.
    "--network-timeout=30",
    "--stream-lavf-o=reconnect=1,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_delay_max=5,rw_timeout=10000000,multiple_requests=1",
    "--tls-verify=yes",
    "--sub-codepage=auto",
    "--sub-auto=no",
    "--secondary-sid=no",
    "--sub-ass-force-margins=yes",
    ...(preferences ? [`--speed=${preferences.speed}`] : []),
    ...(subtitleScale !== 1 ? [`--sub-scale=${subtitleScale}`] : []),
    ...(preferences && ["zh", "hans", "hant", "bilingual"].includes(preferences.subtitles)
      ? [`--slang=${CHINESE_SUBTITLE_LANGUAGES.join(",")}`] : []),
    ...(preferences?.subtitles === "off" ? ["--sid=no"] : []),
    `--user-agent=${ua}`,
    `--input-ipc-server=${input.ipcPath}`,
  ];
}

export function createInitialSessionState(startSeconds = 0): MpvSessionState {
  return {
    fileLoaded: false,
    positionSeconds: Math.max(0, Number.isFinite(startSeconds) ? startSeconds : 0),
    durationSeconds: 0,
    paused: false,
    seeking: false,
    eofReached: false,
    endFileReason: null,
  };
}

export type MpvLineMutationKind =
  | "none"
  | "file_loaded"
  | "position"
  | "pause_flush"
  | "seek_finished"
  | "eof"
  | "end_quit"
  | "end_error";

/**
 * Parse one newline-delimited mpv JSON IPC message and update session state.
 */
export function applyMpvIpcMessage(state: MpvSessionState, msg: MpvIpcMessage): MpvLineMutationKind {
  if (msg.event === "file-loaded") {
    state.fileLoaded = true;
    state.eofReached = false;
    state.endFileReason = null;
    return "file_loaded";
  }

  if (msg.event === "end-file") {
    const reason = typeof msg.reason === "string" ? msg.reason : "unknown";
    state.endFileReason = reason;
    // mpv can emit eof-reached=true just before a fatal output/stream
    // error. Only the final end-file reason can confirm EOF and advance.
    if (reason === "eof") {
      state.eofReached = true;
      state.seeking = false;
      return "eof";
    }
    if (reason === "error") {
      return "end_error";
    }
    if (reason === "quit" || reason === "stop") {
      return "end_quit";
    }
    return "none";
  }

  if (msg.event === "property-change") {
    if (msg.name === "time-pos" && typeof msg.data === "number" && Number.isFinite(msg.data)) {
      state.positionSeconds = Math.max(0, msg.data);
      return "position";
    }
    if (msg.name === "duration" && typeof msg.data === "number" && Number.isFinite(msg.data)) {
      state.durationSeconds = Math.max(0, msg.data);
      return "position";
    }
    if (msg.name === "pause" && typeof msg.data === "boolean") {
      const wasPaused = state.paused;
      state.paused = msg.data;
      return !wasPaused && msg.data ? "pause_flush" : "none";
    }
    if (msg.name === "seeking" && typeof msg.data === "boolean") {
      const wasSeeking = state.seeking;
      state.seeking = msg.data;
      return wasSeeking && !msg.data ? "seek_finished" : "none";
    }
  }
  return "none";
}

export function applyMpvIpcLine(state: MpvSessionState, line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  try {
    const parsed = JSON.parse(trimmed) as MpvIpcMessage;
    return applyMpvIpcMessage(state, parsed) !== "none";
  } catch {
    return false;
  }
}

export function computePlayedFlag(state: MpvSessionState): boolean {
  if (state.interruption) return false;
  if (state.eofReached) return true;
  if (state.durationSeconds > 60 && state.positionSeconds / state.durationSeconds >= 0.9) {
    return true;
  }
  return false;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Disciplined, zero-dep typed `mpv` JSON IPC client over `node:net` (Unix socket & Windows pipe).
 * - Strictly ONE connect attempt in-flight at a time with exponential backoff
 * - Synchronous socket listener attachment on `connect` (zero unprotected microtask window)
 * - Resilient partial-chunk `\n` framing with 1 MiB cap and UTF-8/JSON fault tolerance
 * - Integer `request_id` correlation with bounded timeout & single-fire `onClose`
 */
export class MpvIpcClient {
  private socket: net.Socket | null = null;
  private buffer = "";
  private nextRequestId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (reason: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly eventListeners = new Set<(msg: MpvIpcMessage) => void>();
  private readonly closeListeners = new Set<() => void>();
  private closed = false;
  private closeNotified = false;

  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed && !this.closed;
  }

  onEvent(listener: (msg: MpvIpcMessage) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async connect(
    ipcPath: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    const totalTimeoutMs = options.timeoutMs ?? 8_000;
    const deadline = Date.now() + totalTimeoutMs;
    const delays = [25, 50, 50, 50, 100, 200, 400, 500];
    let attempt = 0;

    while (!this.closed && !options.signal?.aborted) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error("MPV_IPC_TIMEOUT: timed out waiting for mpv IPC socket");
      }

      try {
        await this.connectAndAttachOnce(ipcPath, Math.min(remaining, 1_500), options.signal);
        return;
      } catch (err) {
        if (this.closed || options.signal?.aborted) {
          throw err instanceof Error ? err : new Error(String(err));
        }
        const waitMs = Math.min(
          delays[Math.min(attempt, delays.length - 1)]!,
          Math.max(10, deadline - Date.now()),
        );
        attempt += 1;
        await sleepAbortable(waitMs, options.signal);
      }
    }

    throw new Error("MPV_IPC_ABORTED");
  }

  private connectAndAttachOnce(
    ipcPath: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted || this.closed) {
        reject(new Error("MPV_IPC_ABORTED"));
        return;
      }
      const sock = net.createConnection(ipcPath);
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        sock.removeListener("connect", onConnect);
        sock.removeListener("error", onError);
        fn();
      };

      const onConnect = () =>
        finish(() => {
          if (this.closed || signal?.aborted) {
            sock.destroy();
            reject(new Error("MPV_IPC_ABORTED"));
            return;
          }
          // Attach permanent listeners SYNCHRONOUSLY before resolving — zero unprotected window!
          this.attachSocket(sock);
          resolve();
        });
      const onError = (err: Error) =>
        finish(() => {
          sock.destroy();
          reject(err);
        });
      const onAbort = () =>
        finish(() => {
          sock.destroy();
          reject(new Error("MPV_IPC_ABORTED"));
        });

      const timer = setTimeout(() => {
        finish(() => {
          sock.destroy();
          reject(new Error("MPV_IPC_ATTEMPT_TIMEOUT"));
        });
      }, timeoutMs);

      signal?.addEventListener("abort", onAbort, { once: true });
      sock.once("connect", onConnect);
      sock.once("error", onError);
    });
  }

  private attachSocket(sock: net.Socket): void {
    this.socket = sock;
    this.closeNotified = false;
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      if (this.buffer.length + chunk.length > MAX_IPC_BUFFER_BYTES) {
        this.buffer = "";
        return;
      }
      this.buffer += chunk;
      let nl = this.buffer.indexOf("\n");
      while (nl >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line) {
          this.handleLine(line);
        }
        nl = this.buffer.indexOf("\n");
      }
    });
    sock.on("error", () => {
      this.handleDisconnect();
    });
    sock.on("close", () => {
      this.handleDisconnect();
    });
  }

  private handleLine(line: string): void {
    let msg: MpvIpcMessage;
    try {
      msg = JSON.parse(line) as MpvIpcMessage;
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    } catch {
      return;
    }

    if (typeof msg.request_id === "number" && this.pending.has(msg.request_id)) {
      const entry = this.pending.get(msg.request_id)!;
      this.pending.delete(msg.request_id);
      clearTimeout(entry.timer);
      if (msg.error && msg.error !== "success") {
        entry.reject(new Error(`mpv command failed: ${redactSensitiveText(msg.error)}`));
      } else {
        entry.resolve(msg.data);
      }
      return;
    }

    for (const listener of this.eventListeners) {
      try {
        listener(msg);
      } catch {
        // Never allow listener errors to disrupt IPC frame loop
      }
    }
  }

  private handleDisconnect(): void {
    for (const [reqId, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("mpv IPC disconnected"));
      this.pending.delete(reqId);
    }
    this.socket = null;
    if (this.closeNotified) return;
    this.closeNotified = true;
    for (const listener of this.closeListeners) {
      try {
        listener();
      } catch {
        // ignore
      }
    }
  }

  sendCommand(command: unknown[], timeoutMs = 5_000): Promise<unknown> {
    if (!this.connected || !this.socket) {
      return Promise.reject(new Error("mpv IPC socket is not connected"));
    }
    const reqId = this.nextRequestId++;
    const payload = `${JSON.stringify({ command, request_id: reqId })}\n`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error("mpv IPC command timed out"));
      }, timeoutMs);

      this.pending.set(reqId, { resolve, reject, timer });
      this.socket!.write(payload, (err) => {
        if (err && this.pending.has(reqId)) {
          this.pending.delete(reqId);
          clearTimeout(timer);
          reject(new Error(`mpv IPC write error: ${redactSensitiveText(err.message)}`));
        }
      });
    });
  }

  close(): void {
    this.closed = true;
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.handleDisconnect();
  }
}

export interface MpvLaunchOptions {
  /** A live capability from the main process, never from the renderer. */
  authorize?: () => boolean;
  localServer?: string;
  binaryPath?: string;
  resourcesPath?: string;
  cinemaDir?: string;
  catalog?: CinemaCatalog;
  artwork?: CinemaArt;
  resolveCinemaTrack?: CinemaResolver;
  oscTimeoutMs?: number;
  customBinaryPath?: string;
  userAgent?: string;
  playbackPreferences?: MpvPlaybackPreferences;
  subtitleUpdates?: {
    subscribe(notify: () => void): () => void;
    resolve(track: MpvQueueTrack, signal: AbortSignal): Promise<{ file: MpvLocalSubtitleFile | null; cleanup?: () => void } | null>;
  };
  audioPreferences?: AudioPreferenceStore;
  connectTimeoutMs?: number;
  maxUrlRefreshRetries?: number;
  /** Override escalation timeouts for fast deterministic tests. */
  quitWaitMs?: number;
  termWaitMs?: number;
  onProgress?: (event: MpvProgressEvent) => Promise<void> | void;
  onEvent?: (event: MpvUiEvent) => void;
  onExit?: (code: number | null) => void;
  onCleanup?: () => void;
  /** Optional custom spawner for deterministic real-socket integration tests. */
  spawnImpl?: typeof spawn;
  /** Optional hook to resolve a fresh URL on transient `end-file` error retries. */
  resolveFreshUrl?: (currentUrl: string, attempt: number) => Promise<string> | string;
  /** Optional hook invoked after EOF final-progress flush to hot-load the next episode inside the same mpv window. */
  resolveNextTrack?: () => Promise<ResolvedCinemaTrack | null>;
}

interface ActiveSession {
  id: number;
  proc: ChildProcess;
  ipc: MpvIpcClient;
  ipcPath: string;
  createdSocketDir?: string | undefined;
  abortController: AbortController;
  state: MpvSessionState;
  currentTrack: MpvTrackIdentity;
  clientSessionId: string;
  lastTimestamp: number;
  clockSeen: boolean;
  progressQueue: Promise<void>;
  itemGenerations: Map<string, number>;
  finalFlushPromise: Promise<void> | null;
  endedEventEmitted: boolean;
  quitWaitMs: number;
  termWaitMs: number;
  onProgress?: ((event: MpvProgressEvent) => Promise<void> | void) | undefined;
  onCleanup?: (() => void) | undefined;
  emitEndedOnStop?: (() => void) | undefined;
  cleanedUp: boolean;
}

function progressItemKey(track: MpvTrackIdentity): string {
  const mediaType = track.mediaType ?? "";
  const id = track.tmdbId ?? track.embyItemId ?? track.title;
  const season = mediaType === "movie" ? 1 : (track.seasonNumber ?? 1);
  const episode = mediaType === "movie" ? 1 : (track.episodeNumber ?? 1);
  return JSON.stringify([mediaType, id, season, episode]);
}

function appendCacheBustAttempt(rawUrl: string, attempt: number): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.searchParams.set("_r", String(attempt));
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export class MpvPlayerManager {
  private session: ActiveSession | null = null;
  private readonly stopping = new Set<ActiveSession>();
  private stoppingPromise: Promise<void> | null = null;
  private nextSessionId = 1;
  private launchGeneration = 0;
  private readonly itemProgressQueues = new Map<string, Promise<void>>();
  // A normal quit has a best-effort timeout. An installer must leave the
  // server running if a queued checkpoint outlives that timeout.
  get hasPendingProgress() { return this.itemProgressQueues.size !== 0; }
  private readonly itemProgressGenerations = new Map<string, number>();
  private readonly itemPendingCheckpoints = new Map<string, {
    positionSeconds: number; durationSeconds: number; played: boolean; gen: number;
  }>();

  private claimItemGeneration(session: ActiveSession, track: MpvTrackIdentity): void {
    const itemKey = progressItemKey(track);
    const nextGen = (this.itemProgressGenerations.get(itemKey) ?? 0) + 1;
    this.itemProgressGenerations.set(itemKey, nextGen);
    session.itemGenerations.set(itemKey, nextGen);
  }

  private async waitForItemProgress(track: MpvTrackIdentity, signal: AbortSignal, timeoutMs = 2_500): Promise<boolean> {
    const pending = this.itemProgressQueues.get(progressItemKey(track));
    if (!pending) return true;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    await Promise.race([
      pending.then(() => { settled = true; }, () => { settled = true; }),
      new Promise<void>((resolve) => {
        onAbort = resolve;
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    });
    return settled;
  }

  private queueProgress(session: ActiveSession, event: MpvProgressEvent["event"]): Promise<void> {
    const { state, currentTrack, clientSessionId } = session;
    if (state.interruption) return Promise.resolve();
    session.lastTimestamp = Math.max(Date.now(), session.lastTimestamp + 1);
    const payload: MpvProgressEvent = {
      clientSessionId, clientTimestampMs: session.lastTimestamp, event, track: { ...currentTrack },
      positionSeconds: state.positionSeconds, durationSeconds: state.durationSeconds,
      played: computePlayedFlag(state), ended: event === "ended" || event === "close",
    };
    const itemKey = progressItemKey(payload.track!);
    const itemGen = session.itemGenerations.get(itemKey) ?? this.itemProgressGenerations.get(itemKey) ?? 0;
    const prevItem = this.itemProgressQueues.get(itemKey) ?? Promise.resolve();
    const prevSession = session.progressQueue;
    this.itemPendingCheckpoints.set(itemKey, {
      positionSeconds: payload.positionSeconds,
      durationSeconds: payload.durationSeconds,
      played: payload.played,
      gen: itemGen,
    });
    // Serialize sends per item across sessions so an in-flight old close can never
    // overtake a replacement session's newer checkpoint, and drop queued stale writes.
    const run = async () => {
      if ((this.itemProgressGenerations.get(itemKey) ?? 0) !== itemGen) return;
      if (!session.onProgress) return;
      try {
        await session.onProgress(payload);
      } catch {
        // Ignore progress transport errors so the serial queue never stalls or rejects unhandled.
      }
    };
    // Capture the track and time now, never when a preceding HTTP request finishes.
    const task = Promise.all([prevSession, prevItem]).then(run, run);
    session.progressQueue = task;
    this.itemProgressQueues.set(itemKey, task);
    void task.finally(() => {
      if (this.itemProgressQueues.get(itemKey) === task) {
        this.itemProgressQueues.delete(itemKey);
        if (this.itemPendingCheckpoints.get(itemKey)?.gen === itemGen) {
          this.itemPendingCheckpoints.delete(itemKey);
        }
      }
    });
    return task;
  }

  private cleanupSessionFiles(session: ActiveSession): void {
    if (session.cleanedUp) return;
    session.cleanedUp = true;
    if (session.ipcPath && process.platform !== "win32") {
      try {
        unlinkSync(session.ipcPath);
      } catch {
        // ignore missing socket
      }
      if (session.createdSocketDir) {
        try {
          rmSync(session.createdSocketDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup errors
        }
      }
    }
    try {
      session.onCleanup?.();
    } catch {
      // ignore cleanup errors
    }
  }

  /**
   * Flush final playback progress EXACTLY ONCE per session, caching the in-flight Promise so
   * concurrent `end-file`, `exit`, and `stop()` callers ALL await the actual DB write before
   * emitting `ended` or killing the local server!
   */
  private flushFinalProgress(session: ActiveSession, timeoutMs: number): Promise<void> {
    if (!session.finalFlushPromise) {
      if (!session.onProgress || !session.state.fileLoaded || session.state.durationSeconds <= 0 ||
          (!session.clockSeen && !session.state.eofReached)) {
        // CRITICAL DATA-CORRUPTION GUARD: NEVER overwrite DB progress when file never loaded or duration <= 0!
        session.finalFlushPromise = Promise.resolve();
      } else {
        session.finalFlushPromise = this.queueProgress(session, session.state.eofReached ? "ended" : "close");
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      session.finalFlushPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(timeoutMs, 100));
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  private waitForProcessExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const onExit = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        proc.removeListener("exit", onExit);
        resolve(false);
      }, timeoutMs);
      proc.once("exit", onExit);
    });
  }

  /**
   * Internal teardown of a SPECIFIC `ActiveSession` without mutating `launchGeneration`
   * or ever touching a newer superseded session!
   * Skips `quitWaitMs` when IPC was never connected (no 1.5s dead wait on rapid switch).
   */
  private async stopSessionInternal(active: ActiveSession, flushTimeoutMs: number): Promise<void> {
    this.stopping.add(active);
    if (this.session?.id === active.id) {
      this.session = null;
    }

    const run = async () => {
      active.abortController.abort();
      await this.flushFinalProgress(active, flushTimeoutMs);

      const { proc, ipc } = active;
      if (proc.exitCode === null && proc.signalCode === null) {
        let exitedAfterQuit = false;
        if (ipc.connected) {
          await ipc.sendCommand(["quit"], Math.min(1_000, active.quitWaitMs)).catch(() => undefined);
          exitedAfterQuit = await this.waitForProcessExit(proc, active.quitWaitMs);
        }
        if (!exitedAfterQuit && proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
          const exitedAfterTerm = await this.waitForProcessExit(proc, active.termWaitMs);
          if (!exitedAfterTerm && proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
        }
      }

      ipc.close();
      this.cleanupSessionFiles(active);
      if (active.state.fileLoaded && !active.endedEventEmitted) {
        active.endedEventEmitted = true;
        active.emitEndedOnStop?.();
      }
    };

    const stopJob = run().finally(() => this.stopping.delete(active));
    // Only register on `stoppingPromise` if nothing else is already registered
    if (!this.stoppingPromise) {
      this.stoppingPromise = stopJob;
      try {
        await stopJob;
      } finally {
        if (this.stoppingPromise === stopJob) {
          this.stoppingPromise = null;
        }
      }
    } else {
      await stopJob;
    }
  }

  /**
   * Gracefully stop the active mpv session (serialized via `stoppingPromise` so concurrent
   * `stop()` / `before-quit` calls share and await the exact same shutdown & final flush!):
   *  1. Flush final playback progress (capped at `flushTimeoutMs`)
   *  2. Send IPC `quit` (if connected) -> `SIGTERM` -> `SIGKILL`
   *  3. Close socket, unlink POSIX socket, and clean up temp subtitle files
   */
  async stop(opts?: { flushTimeoutMs?: number; cutoff?: boolean }): Promise<void> {
    // Public stop invalidates any in-flight launch waiting to spawn
    this.launchGeneration += 1;
    if (opts?.cutoff) {
      // No progress flush or quit grace can extend a viewer's deadline.
      // This includes an old mpv still flushing during a track switch.
      const sessions = new Set(this.stopping);
      if (this.session) sessions.add(this.session);
      for (const active of sessions) {
        active.abortController.abort();
        active.onProgress = undefined;
        active.endedEventEmitted = true;
        if (active.proc.exitCode === null && active.proc.signalCode === null) {
          try { active.proc.kill("SIGKILL"); } catch { /* may have exited concurrently */ }
        }
        active.ipc.close();
        this.cleanupSessionFiles(active);
      }
      const results = await Promise.all([...sessions].map(async active => ({
        active,
        exited: await this.waitForProcessExit(active.proc, 1_000),
      })));
      const survivors = results.filter(item => !item.exited).map(item => item.active);
      if (survivors.length > 0) {
        this.session = survivors[0] ?? null;
        throw new Error("Failed to terminate mpv process during playback cutoff");
      }
      this.session = null;
      return;
    }

    if (this.stoppingPromise) {
      await this.stoppingPromise;
    }

    const active = this.session;
    if (!active) return;
    await this.stopSessionInternal(active, opts?.flushTimeoutMs ?? 4_500);
  }

  async launch(
    request: MpvLaunchRequest,
    options: MpvLaunchOptions = {},
  ): Promise<{ ok: true; binary: string } | { ok: false; error: string }> {
    const authorized = () => options.authorize?.() !== false;
    if (!authorized()) {
      options.onCleanup?.();
      return { ok: false, error: "需要联网确认通行证" };
    }
    let binary =
      options.binaryPath ??
      resolveMpvBinary({
        ...(options.resourcesPath ? { resourcesPath: options.resourcesPath } : {}),
        ...(options.customBinaryPath ? { customBinaryPath: options.customBinaryPath } : {}),
      });
    if (!binary) {
      options.onCleanup?.();
      return {
        ok: false,
        error: `未检测到本机 mpv 播放器。${getMpvInstallHint()}`,
      };
    }

    if (!isAllowedMpvMediaUrl(request.url)) {
      options.onCleanup?.();
      return { ok: false, error: "播放地址无效，仅支持 http/https 媒体流。" };
    }

    // Reserve a monotonic launch generation BEFORE stopping any prior session
    const myGen = ++this.launchGeneration;

    // Wait for any previous mpv session (and any concurrent stop) to flush & tear down cleanly!
    while (this.stoppingPromise || this.session) {
      if (this.stoppingPromise) {
        await this.stoppingPromise;
      }
      if (myGen !== this.launchGeneration) {
        options.onCleanup?.();
        return { ok: false, error: "已切换至新的播放任务" };
      }
      if (this.session) {
        await this.stopSessionInternal(this.session, 2_500);
      }
      if (myGen !== this.launchGeneration) {
        options.onCleanup?.();
        return { ok: false, error: "已切换至新的播放任务" };
      }
    }

    if (myGen !== this.launchGeneration || !authorized()) {
      options.onCleanup?.();
      return { ok: false, error: "已切换至新的播放任务" };
    }

    const bundled = bundledMpvPath(options.resourcesPath);
    let supported: Set<string> | undefined;
    if (options.cinemaDir && binary !== bundled && !options.spawnImpl) {
      supported = await externalMpvOptions(binary).catch(() => new Set<string>());
      if (myGen !== this.launchGeneration || !authorized()) {
        options.onCleanup?.();
        return { ok: false, error: "已切换至新的播放任务或播放权限已过期" };
      }
      if (!supported.has("--osc")) {
        // With Lua compiled out there may be no built-in OSC either. Do
        // not give this binary media or launch an uncontrollable window.
        if (!bundled || !defaultIsExecutable(bundled)) {
          options.onCleanup?.();
          return { ok: false, error: "外部 mpv 未提供原生控制器，请检查播放器版本。" };
        }
        binary = bundled;
        supported = new Set(["--osc", "--autofit", "--autofit-smaller", "--keepaspect-window",
          "--auto-window-resize", "--hidpi-window-scale", "--drag-and-drop"]);
      }
    }
    const sessionId = this.nextSessionId++;
    let ipcPath: string;
    let createdSocketDir: string | undefined;
    try {
      const built = buildMpvIpcPathWithOwner();
      ipcPath = built.socketPath;
      createdSocketDir = built.createdDir ?? undefined;
    } catch (err) {
      options.onCleanup?.();
      return {
        ok: false,
        error: `准备播放器通信路径失败：${redactSensitiveText(err instanceof Error ? err.message : String(err))}`,
      };
    }
    const args = buildMpvArgs({
      ipcPath,
      ...(options.cinemaDir ? { cinemaDir: options.cinemaDir } : {}),
      ...(supported ? { supported } : {}),
      ...(options.userAgent ? { userAgent: options.userAgent } : {}),
      ...(options.playbackPreferences ? { playbackPreferences: options.playbackPreferences } : {}),
    });
    const subtitlePreference = options.playbackPreferences?.subtitles ?? "preferred";

    const spawnFn = options.spawnImpl ?? spawn;
    const abortController = new AbortController();
    const ipc = new MpvIpcClient();
    const state = createInitialSessionState(request.startSeconds ?? 0);

    let stderrRing = "";
    // The macOS Vulkan loader otherwise also discovers system/Homebrew
    // MoltenVK drivers. Loading two Obj-C implementations can abort at launch.
    const driver = path.resolve(path.dirname(binary), "../Resources/vulkan/icd.d/MoltenVK_icd.json");
    const proc = spawnFn(binary, args, {
      stdio: ["ignore", "ignore", "pipe"],
      ...(process.platform === "darwin" && binary === bundled ? { env: { ...process.env, VK_DRIVER_FILES: driver } } : {}),
    });

    // Start the very same ticket check and link resolution while the window
    // and OSC start. Never follow a redirect or forward any renderer headers.
    if (options.localServer && isLocalPlaybackUrl(request.url, options.localServer) && authorized()) {
      void fetch(request.url, {
        headers: { "User-Agent": options.userAgent || "MediaryDesktop/2.0", Range: "bytes=0-2097151", "X-Mediary-Prepare": "1" },
        redirect: "error", signal: abortController.signal,
      }).then(r => r.body?.cancel()).catch(() => {});
    }

    let activeTrack: MpvQueueTrack = {
      url: request.url,
      title: request.title,
      ...(request.startSeconds !== undefined ? { startSeconds: request.startSeconds } : {}),
      ...(request.knownDurationSeconds !== undefined ? { knownDurationSeconds: request.knownDurationSeconds } : {}),
      ...(request.subtitleUrls ? { subtitleUrls: request.subtitleUrls } : {}),
      ...(request.localSubtitles ? { localSubtitles: request.localSubtitles } : {}),
      ...(request.preferredSubtitleId ? { preferredSubtitleId: request.preferredSubtitleId } : {}),
      ...(request.embyItemId ? { embyItemId: request.embyItemId } : {}),
      ...(request.tmdbId !== undefined ? { tmdbId: request.tmdbId } : {}),
      ...(request.mediaType ? { mediaType: request.mediaType } : {}),
      ...(request.seasonNumber !== undefined ? { seasonNumber: request.seasonNumber } : {}),
      ...(request.episodeNumber !== undefined ? { episodeNumber: request.episodeNumber } : {}),
    };
    let activeTrackCleanup: (() => void) | undefined = options.onCleanup;
    let unsubscribeSubtitles: (() => void) | undefined;

    const toTrackIdentity = (t: MpvQueueTrack): MpvTrackIdentity => ({
      title: t.title,
      ...(t.embyItemId ? { embyItemId: t.embyItemId } : {}),
      ...(t.tmdbId !== undefined ? { tmdbId: t.tmdbId } : {}),
      ...(t.mediaType ? { mediaType: t.mediaType } : {}),
      ...(t.seasonNumber !== undefined ? { seasonNumber: t.seasonNumber } : {}),
      ...(t.episodeNumber !== undefined ? { episodeNumber: t.episodeNumber } : {}),
    });

    const session: ActiveSession = {
      id: sessionId,
      proc,
      ipc,
      ipcPath,
      ...(createdSocketDir ? { createdSocketDir } : {}),
      abortController,
      state,
      currentTrack: toTrackIdentity(activeTrack),
      clientSessionId: randomBytes(16).toString("hex"),
      lastTimestamp: 0,
      clockSeen: false,
      progressQueue: Promise.resolve(),
      itemGenerations: new Map(),
      finalFlushPromise: null,
      endedEventEmitted: false,
      quitWaitMs: options.quitWaitMs ?? 1_500,
      termWaitMs: options.termWaitMs ?? 1_000,
      onProgress: options.onProgress,
      onCleanup: () => {
        unsubscribeSubtitles?.();
        const fn = activeTrackCleanup;
        activeTrackCleanup = undefined;
        fn?.();
      },
      emitEndedOnStop: () => {
        options.onEvent?.({
          type: "ended",
          ...session.currentTrack,
          reason: state.endFileReason ?? "stop",
          played: computePlayedFlag(state),
        });
      },
      cleanedUp: false,
    };
    this.session = session;
    this.claimItemGeneration(session, session.currentTrack);

    const emitEndedOnce = (reason: string, played: boolean) => {
      if (session.endedEventEmitted) return;
      session.endedEventEmitted = true;
      options.onEvent?.({
        type: "ended",
        ...session.currentTrack,
        reason,
        played,
      });
    };

    // Drain stderr continuously into bounded redacted ring buffer (never blocks mpv pipe!)
    proc.stderr?.on("data", (chunk: Buffer | string) => {
      const text = redactSensitiveText(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      stderrRing = (stderrRing + text).slice(-STDERR_RING_MAX_CHARS);
    });

    const procLifecycle: {
      spawnError: Error | null;
      exitedEarly: boolean;
      earlyExitCode: number | null;
    } = {
      spawnError: null,
      exitedEarly: false,
      earlyExitCode: null,
    };

    // ALWAYS attach `error` handler so ENOENT / EACCES / Gatekeeper never crash Electron main!
    proc.once("error", (err) => {
      procLifecycle.spawnError = err;
      abortController.abort();
      if (this.session?.id === sessionId) {
        this.session = null;
      }
      ipc.close();
      this.cleanupSessionFiles(session);
      options.onEvent?.({
        type: "error",
        message: `无法启动桌面播放器：${redactSensitiveText(err.message)}`,
      });
    });

    let lastEmitAt = 0;
    let lastSentPosition = 0;
    let progressAnchorAtMs = 0;
    let progressAnchorPos = -1;
    let lastObservedPos = -1;
    let seekSawPosition = false;
    let seekHadClock = false;
    let seekStartPosition: number | null = null;
    let subtitlesAttached = false;
    let subtitleLoad = 0;
    let manualSubtitle: string | null | undefined;
    let watchSubtitle: ((tracks: unknown) => void) | undefined;
    let audioAttached = false;
    let audioLoad = 0;
    let applyingAudio = false;
    let automaticAid: number | undefined;
    let urlRefreshRetries = 0;
    const maxRetries = options.maxUrlRefreshRetries ?? DEFAULT_MAX_URL_REFRESH_RETRIES;

    const emitPeriodic = (event: "timeupdate" | "pause" | "seek") => {
      if (state.interruption || !state.fileLoaded || !session.clockSeen || state.seeking || session.finalFlushPromise) return;
      const now = Date.now();
      // Reset URL-refresh retry budget ONLY after actual forward playback progress over >= 10s
      // (a stalled stream emitting periodic/pause events at the same position can NEVER reset it).
      if (state.positionSeconds > lastObservedPos) {
        if (progressAnchorAtMs === 0) {
          progressAnchorAtMs = now;
          progressAnchorPos = state.positionSeconds;
        }
        lastObservedPos = state.positionSeconds;
        if (
          urlRefreshRetries > 0 &&
          now - progressAnchorAtMs >= 10_000 &&
          state.positionSeconds - progressAnchorPos >= 3
        ) {
          urlRefreshRetries = 0;
      recoveryResumePos = null;
        }
      }
      // Wait until duration is confirmed > 60s before announcing Continue Watching clocks
      // so short clips never flash a provisional shortcut before their duration arrives.
      if (state.durationSeconds <= MIN_TRACKED_DURATION_SECONDS) return;
      // The Electron main process ships without the workflow runtime. These
      // thresholds affect sampling only. The server decides whether to save.
      const floor = Math.max(15, Math.min(30, Math.floor(state.durationSeconds * 0.05)));
      const crossed = [15, floor, state.durationSeconds * 0.9].some(
        at => lastSentPosition < at && state.positionSeconds >= at,
      );
      if (event === "timeupdate" && lastEmitAt && !crossed && now - lastEmitAt < 5_000) return;
      const played = computePlayedFlag(state);
      options.onEvent?.({
        type: "progress",
        ...session.currentTrack,
        clientSessionId: session.clientSessionId,
        positionSeconds: state.positionSeconds,
        durationSeconds: state.durationSeconds,
        played,
        paused: state.paused,
      });
      lastEmitAt = now;
      lastSentPosition = state.positionSeconds;
      if (options.onProgress) void this.queueProgress(session, event);
    };

    const readTrackList = () => ipc.sendCommand(["get_property", "track-list"], 2_000).catch(() => undefined);
    const attachSubtitlesViaIpc = async (initialSidOff = subtitlePreference === "off", list?: Promise<unknown>) => {
      if (subtitlesAttached || !ipc.connected || abortController.signal.aborted) return;
      subtitlesAttached = true;

      const track = activeTrack;
      const load = ++subtitleLoad;
      const current = () => authorized() && load === subtitleLoad && track === activeTrack &&
        !abortController.signal.aborted && ipc.connected && !session.endedEventEmitted;
      const tracks = await (list ?? readTrackList());
      if (!current()) return;
      if (osc.enabled && Array.isArray(tracks)) cinema.updateTracks(tracks);
      const locals = track.localSubtitles ?? [];
      const choices = orderMpvSubtitles([...embeddedSubtitles(tracks), ...locals], subtitlePreference, track.preferredSubtitleId);
      const identity = (sub: (typeof choices)[number]) => "sid" in sub ? sub.identity : sub.localPath;
      const explicitPreferred = manualSubtitle === undefined && track.preferredSubtitleId
        ? choices.find((s): s is MpvLocalSubtitleFile => "localPath" in s && s.id === track.preferredSubtitleId)
        : undefined;
      const matches = manualSubtitle ? choices.filter(s => identity(s) === manualSubtitle) : [];
      const restore = matches.length === 1 ? matches[0] : explicitPreferred;
      if (restore) choices.unshift(...choices.splice(choices.indexOf(restore), 1));
      else if (manualSubtitle) manualSubtitle = undefined;
      const retained = manualSubtitle;
      let automatic = selectedMpvSubtitle(tracks) ?? null;
      watchSubtitle = (updated) => {
        if (!current()) return;
        const selected = selectedMpvSubtitle(updated);
        if (selected !== undefined) manualSubtitle = selected === automatic ? retained : selected;
      };
      let decided = retained === null;
      let revision = 0;
      let initialAttachDone = false;
      let pendingSharedCheck = false;
      let sharedCheckInFlight = false;
      const updates = options.subtitleUpdates;
      const applyAutomaticFallback = async () => {
        const inventory = await readTrackList();
        if (!current() || !Array.isArray(inventory)) return;
        const selected = selectedMpvSubtitle(inventory);
        if (selected !== undefined && selected !== automatic) return;
        if (subtitlePreference === "off") {
          automatic = null;
          const ok = await ipc.sendCommand(["set_property", "sid", "no"], 2_000).then(() => true, () => false);
          if (ok && current() && osc.enabled) {
            const refreshed = await readTrackList();
            if (current() && Array.isArray(refreshed)) cinema.updateTracks(refreshed);
          }
          return;
        }
        const fallbackChoices = orderMpvSubtitles(
          [...embeddedSubtitles(inventory), ...(track.localSubtitles ?? [])],
          subtitlePreference,
        );
        const top = fallbackChoices[0];
        if (top && "sid" in top) {
          automatic = top.identity;
          await ipc.sendCommand(["set_property", "sid", top.sid], 2_000).catch(() => undefined);
        } else if (top && "localPath" in top) {
          const present = inventory.find(t => t?.type === "sub" && t.external &&
            t["external-filename"] === top.localPath && Number.isSafeInteger(t.id));
          if (present) {
            automatic = top.localPath;
            await ipc.sendCommand(["set_property", "sid", present.id], 2_000).catch(() => undefined);
          } else if (!top.ready || await top.ready.catch(() => false)) {
            automatic = top.localPath;
            await ipc.sendCommand([
              "sub-add", top.localPath, "select", sanitizeMpvHeaderValue(top.displayTitle || "外挂字幕"), sanitizeMpvHeaderValue(top.language || "und"),
            ], 3_000).catch(() => undefined);
          }
        } else {
          automatic = null;
          await ipc.sendCommand(["set_property", "sid", "no"], 2_000).catch(() => undefined);
        }
        if (current() && osc.enabled) {
          const refreshed = await readTrackList();
          if (current() && Array.isArray(refreshed)) cinema.updateTracks(refreshed);
        }
      };
      const followSharedChoice = async () => {
        if (!initialAttachDone) {
          pendingSharedCheck = true;
          return;
        }
        if (sharedCheckInFlight) {
          pendingSharedCheck = true;
          return;
        }
        sharedCheckInFlight = true;
        try {
          do {
            pendingSharedCheck = false;
            const request = ++revision;
            const live = () => current() && request === revision && state.fileLoaded &&
              manualSubtitle === undefined && !track.preferredSubtitleId;
            if (!updates || !live()) return;
            const next = await updates.resolve(track, abortController.signal);
            if (!next) return;
            if (!next.file) {
              if (!live()) return;
              const hadPreferred = (track.localSubtitles ?? []).some(s => s.cinemaPreferred);
              if (!hadPreferred) continue;
              for (const other of track.localSubtitles ?? []) other.cinemaPreferred = false;
              await applyAutomaticFallback();
              continue;
            }
            const { file } = next;
            let adopted = false;
            try {
              if (!file.cinemaPreferred || file.origin !== "cinema" || !live() || file.localPath === automatic ||
                  (file.ready && !await file.ready) || !live()) continue;
              const inventory = await readTrackList();
              if (!live() || !Array.isArray(inventory)) continue;
              const selected = selectedMpvSubtitle(inventory);
              if (selected !== undefined && selected !== automatic) continue;
              const present = inventory.find(t => t?.type === "sub" && t.external &&
                t["external-filename"] === file.localPath && Number.isSafeInteger(t.id));
              const previous = automatic;
              automatic = file.localPath;
              const applied = await ipc.sendCommand(present ? ["set_property", "sid", present.id] :
                ["sub-add", file.localPath, "select", sanitizeMpvHeaderValue(file.displayTitle), sanitizeMpvHeaderValue(file.language)],
              3_000).then(() => true, () => false);
              if (!applied) { automatic = previous; continue; }
              if (!current()) return;
              decided = true;
              for (const other of track.localSubtitles ?? []) other.cinemaPreferred = other.id === file.id;
              if (!track.localSubtitles?.includes(file)) track.localSubtitles = [file, ...(track.localSubtitles ?? [])];
              if (next.cleanup) {
                const cleanup = activeTrackCleanup;
                activeTrackCleanup = () => { next.cleanup?.(); cleanup?.(); };
              }
              adopted = true;
              if (osc.enabled) {
                const refreshed = await readTrackList();
                if (current() && Array.isArray(refreshed)) cinema.updateTracks(refreshed);
              }
            } finally { if (!adopted) next.cleanup?.(); }
          } while (pendingSharedCheck && current() && state.fileLoaded);
        } finally {
          sharedCheckInFlight = false;
        }
      };
      unsubscribeSubtitles?.();
      unsubscribeSubtitles = updates?.subscribe(() => { void followSharedChoice().catch(() => undefined); });
      try {
        for (const sub of choices) {
          if (!current()) return;
          if (subtitlePreference === "off" && sub !== restore && !sub.cinemaPreferred) decided = true;
          if ("sid" in sub && (decided || sub.selected)) {
            decided = true;
            continue;
          }
          if ("ready" in sub && !(await sub.ready.catch(() => false))) continue;
          if (!current()) return;
          if (!decided) {
            // mpv's sid reports a number even in automatic mode. options/sid
            // stays "auto" until a person picks a track (or explicitly turns it
            // off). Check after every download, right before changing selection.
            const mode = await ipc.sendCommand(["get_property", "options/sid"], 2_000).catch(() => null);
            if (!current()) return;
            decided = mode !== (initialSidOff ? false : "auto");
          }
          if ("sid" in sub) {
            if (!decided) {
              automatic = sub.identity;
              decided = await ipc.sendCommand(["set_property", "sid", sub.sid], 2_000)
                .then(() => true, () => false);
            }
            continue;
          }
          const safeTitle = sanitizeMpvHeaderValue(sub.displayTitle || "外挂字幕");
          const safeLang = sanitizeMpvHeaderValue(sub.language || "und");
          if (!decided) automatic = sub.localPath;
          const added = await ipc.sendCommand([
            "sub-add", sub.localPath, decided ? "auto" : "select", safeTitle, safeLang,
          ], 3_000).then(() => true, () => false);
          if (added) decided = true;
        }
        if (locals.length) return;
        for (const subUrl of track.subtitleUrls ?? []) {
          if (!current()) return;
          if (isAllowedMpvMediaUrl(subUrl)) {
            await ipc.sendCommand(["sub-add", subUrl, "auto"], 3_000).catch(() => undefined);
          }
        }
      } finally {
        initialAttachDone = true;
        if (current() && osc.enabled) osc.subtitlesReady();
        if (current() && updates && pendingSharedCheck) {
          void followSharedChoice().catch(() => undefined);
        }
      }
    };

    const applyPreferredAudioViaIpc = async (list: Promise<unknown>) => {
      if (audioAttached || !ipc.connected || abortController.signal.aborted) return;
      audioAttached = true;

      const track = activeTrack;
      const load = ++audioLoad;
      applyingAudio = true;
      automaticAid = undefined;
      const current = () => authorized() && load === audioLoad && track === activeTrack &&
        !abortController.signal.aborted && ipc.connected && !session.endedEventEmitted;
      try {
        const tracks = await list;
        if (!current() || !Array.isArray(tracks)) return;
        const saved = options.audioPreferences?.get(session.currentTrack);
        const chosen = choosePreferredAudioTrack(tracks, saved);
        if (!chosen) return;
        let resolvedAid = chosen.selectedAid ?? chosen.aid;
        if (chosen.aid !== chosen.selectedAid) {
          const switched = await ipc.sendCommand(["set_property", "aid", chosen.aid], 2_000)
            .then(() => true, () => false);
          if (!current()) return;
          if (switched) {
            resolvedAid = chosen.aid;
            if (osc.enabled) {
              cinema.updateTracks(tracks.map((t) =>
                t && typeof t === "object" && (t as { type?: unknown }).type === "audio"
                  ? { ...(t as Record<string, unknown>), selected: (t as { id?: unknown }).id === chosen.aid }
                  : t,
              ));
            }
          }
        }
        automaticAid = resolvedAid;
      } finally {
        if (load === audioLoad) applyingAudio = false;
      }
    };

    const watchAudio = (updated: unknown) => {
      if (applyingAudio || automaticAid === undefined || !Array.isArray(updated)) return;
      const selected = updated.find(
        (t): t is Record<string, unknown> & { id: number } =>
          Boolean(
            t &&
            typeof t === "object" &&
            (t as { type?: unknown }).type === "audio" &&
            (t as { selected?: unknown }).selected === true &&
            typeof (t as { id?: unknown }).id === "number" &&
            Number.isSafeInteger((t as { id?: number }).id) &&
            (t as { id: number }).id > 0,
          ),
      );
      if (!selected || selected.id === automaticAid) return;
      automaticAid = selected.id;
      const pref = extractAudioPreference(selected);
      if (pref) options.audioPreferences?.set(session.currentTrack, pref);
    };

    // A track has exactly one terminal outcome. An acknowledged loadfile
    // command does not mean mpv has opened that track.
    const failStreamAndQuit = (fallbackMsg: string) => {
      if (session.endedEventEmitted || this.session?.id !== sessionId) return;
      session.endedEventEmitted = true;
      options.onEvent?.({ type: "error", ...session.currentTrack, message: fallbackMsg });
      if (ipc.connected) {
        void ipc.sendCommand(["quit"], 1_000).catch(() => undefined);
      }
    };

    // sid is a per-file track number. Even a refreshed stream for this
    // episode may have different tracks in a different order.
    const resetSubtitleTracks = async () => {
      const off = manualSubtitle === null || subtitlePreference === "off";
      await ipc.sendCommand(["set_property", "sid", off ? "no" : "auto"], 3_000);
      await ipc.sendCommand(["set_property", "secondary-sid", "no"], 3_000);
    };

    let recoveryResumePos: number | null = null;
    const attemptStreamRecovery = async () => {
      if (abortController.signal.aborted || !authorized()) return;
      if (urlRefreshRetries >= maxRetries || !ipc.connected) {
        failStreamAndQuit("桌面播放器加载视频失败，请重试或选择其他片源。");
        return;
      }
      urlRefreshRetries += 1;
      const resumePos = Math.floor(state.positionSeconds);
      let freshUrl: string;
      try {
        freshUrl = options.resolveFreshUrl
          ? await Promise.resolve(options.resolveFreshUrl(activeTrack.url, urlRefreshRetries))
          : appendCacheBustAttempt(activeTrack.url, urlRefreshRetries);
      } catch {
        failStreamAndQuit("刷新视频直链失败，请重新点击播放。");
        return;
      }
      if (!isAllowedMpvMediaUrl(freshUrl) || !ipc.connected) {
        failStreamAndQuit("桌面播放器连接已断开，请重试或选择其他片源。");
        return;
      }

      subtitlesAttached = false;
      audioAttached = false;
      const shouldReset = shouldResetResumeOnStartup(resumePos, state.durationSeconds);
      recoveryResumePos = shouldReset ? 0 : resumePos;
      try {
        await ipc.sendCommand(
          ["set_property", "start", shouldReset ? "none" : String(resumePos)],
          3_000,
        );
        await resetSubtitleTracks();
        if (!authorized() || abortController.signal.aborted) return;
        await ipc.sendCommand(["loadfile", freshUrl, "replace"], 5_000);
      } catch {
        failStreamAndQuit("桌面播放器重试加载片源失败，请重试或选择其他片源。");
      }
    };

    let advancingTrack = false;
    let entry: number | undefined;
    let speed: number = options.playbackPreferences?.speed ?? 1;
    let streamRecovery = false;
    const live = () => !abortController.signal.aborted && this.session?.id === sessionId && ipc.connected && authorized();
    const osc = new CinemaOsc(ipc, sessionId);

    // Both explicit choices and real EOF use the same track/progress handoff.
    // A different cut of the same episode keeps its writer and ordering.
    const adoptTrack = (resolved: ResolvedCinemaTrack, newEpisode: boolean) => {
      const prevCleanup = activeTrackCleanup;
      const previous = activeTrack;
      activeTrack = resolved.track;
      activeTrackCleanup = resolved.onCleanup;
      session.currentTrack = toTrackIdentity(activeTrack);
      if (newEpisode) {
        this.claimItemGeneration(session, session.currentTrack);
        session.clientSessionId = randomBytes(16).toString("hex");
        manualSubtitle = undefined;
      } else {
        if (manualSubtitle) {
          const old = previous.localSubtitles?.find(sub => sub.localPath === manualSubtitle);
          if (old) manualSubtitle = old.id ? activeTrack.localSubtitles?.find(sub => sub.id === old.id)?.localPath : undefined;
        }
        if (previous.preferredSubtitleId && !activeTrack.preferredSubtitleId &&
            activeTrack.localSubtitles?.some(sub => sub.id === previous.preferredSubtitleId)) {
          activeTrack.preferredSubtitleId = previous.preferredSubtitleId;
        }
      }
      try { prevCleanup?.(); } catch { /* best effort */ }
      session.clockSeen = false;
      session.finalFlushPromise = null;
      session.endedEventEmitted = false;
      subtitlesAttached = false;
      watchSubtitle = undefined;
      audioAttached = false;
      audioLoad += 1;
      applyingAudio = false;
      automaticAid = undefined;
      urlRefreshRetries = 0;
      recoveryResumePos = null;
      lastEmitAt = 0;
      lastSentPosition = 0;
      progressAnchorAtMs = 0;
      progressAnchorPos = -1;
      lastObservedPos = -1;
      seekSawPosition = false;
      seekHadClock = false;
      seekStartPosition = null;
      delete state.interruption;
      Object.assign(state, createInitialSessionState(activeTrack.startSeconds));
    };
    let hasLoadfileIndex = true;
    const resolveForCinema: CinemaResolver | undefined = options.resolveCinemaTrack
      ? async (target, cancel) => {
          const targetTrack: MpvTrackIdentity = {
            title: target.episode.title,
            embyItemId: target.episode.itemId,
            ...(options.catalog?.tmdbId !== undefined ? { tmdbId: options.catalog.tmdbId } : {}),
            ...(options.catalog?.mediaType ? { mediaType: options.catalog.mediaType } : {}),
            seasonNumber: target.episode.seasonNumber,
            episodeNumber: target.episode.episodeNumber,
          };
          const targetKey = progressItemKey(targetTrack);
          const isSameEpisode = targetKey === progressItemKey(session.currentTrack);
          let drained = true;
          if (!isSameEpisode) {
            drained = await this.waitForItemProgress(targetTrack, cancel);
            if (cancel.aborted || !live()) return null;
          }
          const resolved = await options.resolveCinemaTrack!(target, cancel);
          if (!resolved || isSameEpisode || drained) return resolved;
          const pending = this.itemPendingCheckpoints.get(targetKey);
          if (!pending) return resolved;
          const fallbackStart = pending.played || shouldResetResumeOnStartup(pending.positionSeconds, pending.durationSeconds)
            ? 0
            : pending.positionSeconds;
          return { ...resolved, track: { ...resolved.track, startSeconds: fallbackStart } };
        }
      : undefined;
    const cinema = new CinemaSession({
      ipc, osc, catalog: options.catalog, resolve: resolveForCinema, artwork: options.artwork,
      signal: abortController.signal, state, live, title: () => activeTrack.title,
      controls: () => ({ speed, off: manualSubtitle === null || subtitlePreference === "off", entry }),
      defaultSubtitlesOff: () => subtitlePreference === "off",
      subtitleSourceHints: () => (activeTrack.localSubtitles ?? []).map(s => ({
        ...(s.id ? { id: s.id } : {}),
        ...(s.origin ? { origin: s.origin } : {}),
        ...(s.syncPending !== undefined ? { syncPending: s.syncPending } : {}),
        displayTitle: s.displayTitle,
        ...(s.ext ? { ext: s.ext } : {}),
        ...(s.versionLabel ? { versionLabel: s.versionLabel } : {}),
        language: s.language,
        localPath: s.localPath,
      })),
      savedAudioPreference: (track) => options.audioPreferences?.get(track),
      loadfileIndex: () => hasLoadfileIndex,
      beforeReplace: () => {
        subtitleLoad++;
        watchSubtitle = undefined;
        audioLoad++;
        applyingAudio = false;
        automaticAid = undefined;
      },
      commit: (resolved, loaded, paused, newEpisode, appliedAid) => {
        if (newEpisode && session.clockSeen && state.durationSeconds > 0 && !session.finalFlushPromise) {
          void this.queueProgress(session, "close");
        }
        adoptTrack(resolved, newEpisode);
        audioAttached = true;
        automaticAid = appliedAid;
        entry = loaded.entry;
        Object.assign(state, { fileLoaded: true, paused, positionSeconds: loaded.position, durationSeconds: loaded.duration });
        session.clockSeen = loaded.position > 0;
        options.onEvent?.({ type: "started", ...session.currentTrack });
        void attachSubtitlesViaIpc(loaded.subtitlesOff);
      },
      afterCommit: () => emitPeriodic("timeupdate"),
      fail: failStreamAndQuit,
    });

    ipc.onEvent((msg) => {
      if (!live()) return;
      if (msg.event === "client-message") {
        if (msg.args?.[0] === "mediary.osc.preload" && !state.fileLoaded && osc.enabled) {
          void readTrackList().then(tracks => {
            if (!live() || state.fileLoaded) return;
            const choice = choosePreferredAudioTrack(tracks, options.audioPreferences?.get(session.currentTrack), "preload");
            const candidates = subtitlePreference !== "off" && !activeTrack.localSubtitles?.length
              ? embeddedSubtitles(tracks) : [];
            const sub = orderMpvSubtitles(candidates, subtitlePreference)[0];
            // mpv has not applied its own language choice yet. Only pin a
            // winner which outranks even an automatically selected rival.
            const decisive = sub && !sub.selected && orderMpvSubtitles(candidates.map(track =>
              track === sub ? track : { ...track, selected: true }), subtitlePreference)[0] === sub;
            return ipc.sendCommand(["script-message", "mediary.preselected",
              choice && choice.aid !== choice.selectedAid ? String(choice.aid) : "",
              decisive ? String(sub.sid) : ""]);
          }).catch(() => {}); // The OSC timeout resumes normal file-loaded selection.
          return;
        }
        const intent = osc.intent(msg);
        if (intent && !advancingTrack && !streamRecovery && (!session.endedEventEmitted || cinema.finished)) {
          void cinema.choose(intent).catch(() => osc.result(intent.requestId, { state: "failed", code: "unavailable" }));
        }
        return;
      }
      if (cinema.loading || session.endedEventEmitted) return;
      if (msg.event === "start-file") entry = msg.playlist_entry_id;
      if (msg.event === "end-file" && entry !== undefined && msg.playlist_entry_id !== undefined &&
          entry !== msg.playlist_entry_id) return;
      if (msg.event === "end-file" && ((advancingTrack && state.fileLoaded) ||
          (streamRecovery && msg.reason === "stop"))) return;
      if (msg.event === "property-change" && msg.name === "speed" && typeof msg.data === "number" && msg.data > 0) speed = msg.data;
      if (msg.event === "property-change" && msg.name === "track-list" && state.fileLoaded) {
        watchSubtitle?.(msg.data);
        if (!advancingTrack && !streamRecovery) watchAudio(msg.data);
        if (osc.enabled) cinema.updateTracks(msg.data);
      }
      const wasSeeking = state.seeking;
      const prevPosBeforeMsg = state.positionSeconds;
      // mpv 0.42 can deliver seek → time-pos → seeking=true → playback-restart
      // → seeking=false, with no further clock while paused. Capture the old
      // value on the seek event, before the first changed time-pos is lost.
      const explicitSeek = msg.event === "seek" && state.fileLoaded && session.clockSeen;
      const kind = applyMpvIpcMessage(state, explicitSeek || (msg.event === "playback-restart" && wasSeeking)
        ? { event: "property-change", name: "seeking", data: explicitSeek } : msg);
      if (kind === "file_loaded") {
        advancingTrack = false;
        streamRecovery = false;
        progressAnchorAtMs = 0;
        progressAnchorPos = -1;
        lastObservedPos = -1;
        seekSawPosition = false;
        seekHadClock = false;
        seekStartPosition = null;
        // Do NOT reset `urlRefreshRetries = 0` here: a stream that emits `file-loaded` and
        // immediately fails with `end-file (error)` would otherwise retry forever.
        // Switch to `idle=yes` after first load so real mpv stays open on transient `end-file (error)`
        // and across next-episode transitions. Cinema can also replay the final episode.
        void ipc.sendCommand(["set_property", "idle", "yes"], 2_000).catch(() => undefined);
        options.onEvent?.({
          type: "started",
          ...session.currentTrack,
        });
        // Both selections belong to the same file-loaded event. Read the
        // track list once, before either asynchronous selection can alter it.
        if (!subtitlesAttached || !audioAttached) {
          const tracks = readTrackList();
          void attachSubtitlesViaIpc(undefined, tracks);
          void applyPreferredAudioViaIpc(tracks);
        }
        const inspectPos = state.positionSeconds > 0
          ? state.positionSeconds
          : (recoveryResumePos ?? activeTrack.startSeconds ?? 0);
        cinema.inspectDuration(inspectPos, activeTrack.knownDurationSeconds ?? 0);
        cinema.publish();
        return;
      }
      if (state.fileLoaded && msg.name === "duration") {
        const inspectPos = state.positionSeconds > 0
          ? state.positionSeconds
          : (recoveryResumePos ?? activeTrack.startSeconds ?? 0);
        cinema.inspectDuration(inspectPos, activeTrack.knownDurationSeconds ?? 0);
      }
      if (state.interruption && kind !== "end_quit" && kind !== "end_error") {
        if (msg.name === "pause" && !state.paused) void ipc.sendCommand(["set_property", "pause", true]).catch(() => {});
        if (kind === "eof") state.eofReached = false;
        return;
      }
      if (!wasSeeking && state.seeking) {
        seekSawPosition = false;
        seekHadClock = session.clockSeen;
        seekStartPosition = prevPosBeforeMsg;
      }
      if (kind === "position") {
        if (msg.name === "time-pos" && state.fileLoaded) {
          if (state.seeking) seekSawPosition = true;
          if (state.positionSeconds > 0) session.clockSeen = true;
        }
        emitPeriodic("timeupdate");
        return;
      }
      if (kind === "pause_flush" || kind === "seek_finished") {
        if (kind === "seek_finished") {
          const confirmedUserSeek =
            seekHadClock &&
            seekSawPosition &&
            seekStartPosition !== null &&
            state.positionSeconds !== seekStartPosition;
          seekSawPosition = false;
          seekHadClock = false;
          seekStartPosition = null;
          emitPeriodic(confirmedUserSeek ? "seek" : "timeupdate");
        } else {
          emitPeriodic("pause");
        }
        return;
      }
      if (kind === "eof") {
        if (advancingTrack || !state.fileLoaded) return;
        state.seeking = false;
        seekSawPosition = false;
        seekHadClock = false;
        seekStartPosition = null;
        advancingTrack = true;
        cinema.cancel();
        subtitleLoad += 1;
        void (async () => {
          await this.flushFinalProgress(session, 2_500);
          const target = cinema.automaticNext();
          const resolveNext = options.catalog
            ? async () => target && options.resolveCinemaTrack
              ? options.resolveCinemaTrack(target, abortController.signal) : null
            : options.resolveNextTrack;
          if (
            resolveNext &&
            authorized() &&
            ipc.connected &&
            !abortController.signal.aborted &&
            this.session?.id === sessionId
          ) {
            const nextResolved = await resolveNext().catch(() => null);
            if (
              nextResolved &&
              authorized() &&
              isAllowedMpvMediaUrl(nextResolved.track.url) &&
              ipc.connected &&
              !abortController.signal.aborted &&
              this.session?.id === sessionId
            ) {
              // Notify UI that the finished episode completed (`played: true`) before swapping track
              emitEndedOnce("eof_next", true);
              cinema.recordEpisodeProgress(session.currentTrack.embyItemId, state.positionSeconds, state.durationSeconds, true);

              adoptTrack(nextResolved, true);
              cinema.adopt(target);
              const nextShouldReset = shouldResetResumeOnStartup(
                nextResolved.track.startSeconds,
                nextResolved.track.knownDurationSeconds,
              );
              try {
                await ipc.sendCommand(
                  ["set_property", "force-media-title", sanitizeMpvHeaderValue(nextResolved.track.title || "巡影播放")],
                  3_000,
                );
                await ipc.sendCommand(
                  ["set_property", "start", nextShouldReset ? "none" : String(Math.floor(nextResolved.track.startSeconds!))],
                  3_000,
                );
                await ipc.sendCommand(["set_property", "sub-delay", 0], 3_000);
                await resetSubtitleTracks();
                if (!authorized() || abortController.signal.aborted) return;
                await ipc.sendCommand(["loadfile", nextResolved.track.url, "replace"], 5_000);
                return;
              } catch {
                failStreamAndQuit("下一集未能打开，请重新选择片源或重试。");
                return;
              }
            } else if (nextResolved?.onCleanup) {
              try {
                nextResolved.onCleanup();
              } catch {
                // ignore
              }
            }
          }
          advancingTrack = false;
          emitEndedOnce("eof", true);
          if (cinema.finish()) return;
          if (ipc.connected) {
            void ipc.sendCommand(["quit"], 1_000).catch(() => undefined);
          }
        })();
        return;
      }
      if (kind === "end_quit") {
        if (advancingTrack) return;
        if (!state.fileLoaded) {
          failStreamAndQuit("播放已取消。");
          return;
        }
        const played = computePlayedFlag(state);
        const reason = state.endFileReason ?? "quit";
        void this.flushFinalProgress(session, 2_500).finally(() => {
          emitEndedOnce(reason, played);
        });
        return;
      }
      if (kind === "end_error") {
        if (state.fileLoaded) {
          streamRecovery = true;
          cinema.adopt();
          subtitleLoad += 1;
          void attemptStreamRecovery();
        } else {
          // Never loaded — surface actionable error, close idle window, and DO NOT overwrite DB progress
          failStreamAndQuit("桌面播放器无法打开该片源，请重试或选择其他片源。");
        }
      }
    });

    proc.once("exit", (code) => {
      procLifecycle.exitedEarly = true;
      procLifecycle.earlyExitCode = code;
      abortController.abort();
      void (async () => {
        await this.flushFinalProgress(session, 2_500);
        if (this.session?.id === sessionId) {
          if (!state.fileLoaded) {
            failStreamAndQuit(code === 0 ? "播放已取消。" : "播放器在载入视频前退出，请重试。");
          } else if (state.endFileReason !== "error") {
            emitEndedOnce(state.endFileReason ?? "quit", computePlayedFlag(state));
          } else {
            failStreamAndQuit("视频连接已断开，请重试。");
          }
          this.session = null;
        }
        ipc.close();
        this.cleanupSessionFiles(session);
        options.onExit?.(code);
      })();
    });

    // Connect IPC socket and issue safe IPC `set_property` + `loadfile`
    try {
      await ipc.connect(ipcPath, {
        timeoutMs: options.connectTimeoutMs ?? 8_000,
        signal: abortController.signal,
      });

      if (myGen !== this.launchGeneration || this.session?.id !== sessionId) {
        // Only tear down THIS superseded session — NEVER call public `stop()` or touch a newer session!
        await this.stopSessionInternal(session, 500);
        return { ok: false, error: "已切换至新的播放任务" };
      }

      if (options.cinemaDir) {
        let oscSupported = !supported || supported.has("--script");
        if (binary !== bundled) {
          const cmdList = await ipc.sendCommand(["get_property", "command-list"], 1500).catch(() => undefined);
          const sig = loadfileSignature(cmdList);
          hasLoadfileIndex = sig.hasIndex;
          if (!sig.supported) oscSupported = false;
        }
        await Promise.all([
          guardDesktopGeometry(ipc),
          osc.start(abortController.signal, options.oscTimeoutMs, oscSupported),
        ]);
        if (!live()) throw new Error("Playback authorization changed");
        await osc.snapshot(cinemaSnapshot(options.catalog, options.catalog?.initial, activeTrack.title, [], false));
        await ipc.sendCommand(["observe_property", 6, "speed"]);
      }

      // Observe key playback properties
      await ipc.sendCommand(["observe_property", 1, "time-pos"]);
      await ipc.sendCommand(["observe_property", 2, "duration"]);
      await ipc.sendCommand(["observe_property", 3, "pause"]);
      await ipc.sendCommand(["observe_property", 4, "seeking"]);
      await ipc.sendCommand(["observe_property", 5, "track-list"]);

      // Set title, resume point (with 5s tail guard), and safe headers over IPC (ZERO argv leakage!)
      await ipc.sendCommand([
        "set_property",
        "force-media-title",
        cinemaLabel(request.title, 200) || "巡影播放",
      ]);

      const shouldReset = shouldResetResumeOnStartup(request.startSeconds, request.knownDurationSeconds);
      if (!shouldReset && typeof request.startSeconds === "number") {
        await ipc.sendCommand(["set_property", "start", String(Math.floor(request.startSeconds))]);
      } else {
        await ipc.sendCommand(["set_property", "start", "none"]);
      }

      const headerList = formatIpcHttpHeaderFields(request.headers);
      if (headerList.length > 0) {
        await ipc.sendCommand(["set_property", "http-header-fields", headerList]);
      }

      // 2-argument `loadfile <url> replace` works across ALL mpv versions (0.35 through 0.42+)!
      if (!authorized() || abortController.signal.aborted) throw new Error("Playback authorization changed");
      await ipc.sendCommand(["loadfile", request.url, "replace"]);

      if (myGen !== this.launchGeneration || this.session?.id !== sessionId) {
        await this.stopSessionInternal(session, 500);
        return { ok: false, error: "已切换至新的播放任务" };
      }

      return { ok: true, binary };
    } catch (err) {
      await this.stopSessionInternal(session, 500);

      const detail = procLifecycle.spawnError
        ? redactSensitiveText(procLifecycle.spawnError.message)
        : procLifecycle.exitedEarly
          ? `播放器提前退出（code ${procLifecycle.earlyExitCode ?? "null"}）${stderrRing.trim() ? `：${stderrRing.trim().slice(-140)}` : ""}`
          : redactSensitiveText(err instanceof Error ? err.message : String(err));

      return {
        ok: false,
        error: `启动桌面播放器失败：${detail}`,
      };
    }
  }
}
