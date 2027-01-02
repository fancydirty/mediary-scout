import {
  app,
  BrowserWindow,
  Tray,
  Menu,
  Notification,
  dialog,
  ipcMain,
  nativeImage,
  net,
  powerMonitor,
  safeStorage,
  shell,
  type MenuItemConstructorOptions,
} from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readdir, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  pickFreePort,
  buildServerEnv,
  waitForHealthy,
  httpProbe,
  resolveServerEntry,
  resolveServerExecutable,
} from "./server-launch.js";
import { onWindowClose, trayMenuState, type TrayItem } from "./lifecycle.js";
import {
  assertDevicePreferenceSender,
  defaultLocalDevicePreferences,
  parseDevicePreferenceChange,
  readLocalDevicePreferences,
  writeLocalDevicePreferences,
  type DevicePreferences,
} from "./device-preferences.js";
import {
  loadOrCreateAgentToken,
  buildAgentManifest,
  agentManifestPath,
  writeAgentManifest,
} from "./agent-manifest.js";
import { APP_ID } from "./app-identity.js";
import { linkTarget, openAllowedExternal, openCinemaHost } from "./external-links.js";
import { attachPlaybackAuthority, isLocalPlaybackUrl } from "./playback-cutoff.js";
import { attachProtectedKeys } from "./sync-keys.js";
import { decideUpdateNotice, shouldCheckForUpdate, type LatestRelease } from "./update-check.js";
import { DesktopUpdater, platformDownload, removeStage, writableApp } from "./silent-update.js";
import { bootOkReceiptPath, installPreparedUpdate } from "./update-install.js";
import {
  FileAudioPreferenceStore,
  MpvPlayerManager,
  postMpvProgress,
  getMpvInstallHint,
  isAllowedMpvMediaUrl,
  orderMpvSubtitles,
  resolveMpvBinary,
  type MpvLaunchRequest,
  type MpvLocalSubtitleFile,
  type MpvQueueTrack,
  type MpvStructuredSubtitleRef,
  type MpvUiEvent,
} from "./mpv-player.js";
import { mpvSubtitleFetchSignal, sanitizePreferredSubtitleId, sanitizeSubtitleRefs } from "./mpv-subtitles.js";
import { cinemaCatalog, resolveCinemaTrack } from "./cinema-catalog.js";

let serverProc: ChildProcess | null = null;
let serverBaseUrl: string | null = null;
let serverAgentToken: string | null = null;
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let applyingUpdate = false;
let finalProgressFailed = false;
let updater: DesktopUpdater;
let serverBooted = false;
const mpvManager = new MpvPlayerManager();
let playback: ReturnType<typeof attachPlaybackAuthority> | undefined;
let audioPreferenceStore: FileAudioPreferenceStore | undefined;
let clearQueue: (() => void) | undefined;
const playerResources = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, "..", ".player");
const cinemaDir = path.join(app.isPackaged ? process.resourcesPath : path.resolve(__dirname, "..", "resources"), "cinema");
// A newer published release, once a check has found one (tray item + notification).
let offeredUpdate: LatestRelease | null = null;
let lastUpdateCheckAt: number | null = null;
// Held so its click handler is not garbage-collected with it.
let updateNotification: Notification | null = null;

const FIRST_UPDATE_CHECK_DELAY_MS = 60_000;
const UPDATE_TICK_MS = 60 * 60_000;

// Single-instance lock: a 2nd launch focuses the existing window instead of
// spawning a second server (which would fight over the SQLite DB + patrol).
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // Windows shows a notification only when this matches the AppUserModelID on the Start
  // Menu shortcut, which electron-builder's NSIS sets to the appId.
  if (process.platform === "win32") app.setAppUserModelId(APP_ID);

  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  // macOS: clicking the Dock icon after the window was closed-to-tray should bring
  // it back (the standard "activate" gesture), not require a relaunch.
  app.on("activate", () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  let quitCleanupStarted = false;
  let quitCleanupDone = false;
  app.on("before-quit", (event) => {
    isQuitting = true;
    if (quitCleanupDone) return;
    event.preventDefault();
    if (applyingUpdate) return;
    // Re-entrancy guard: double-pressing Cmd+Q MUST wait for the in-flight cleanup instead of
    // synchronously killing `serverProc` while final playback progress is still writing to SQLite!
    if (quitCleanupStarted) return;
    quitCleanupStarted = true;

    // Failsafe cap so quit can never hang indefinitely even if a child process stalls
    const failsafe = setTimeout(() => {
      quitCleanupDone = true;
      serverProc?.kill("SIGTERM");
      serverProc = null;
      app.exit(0);
    }, 7_000);
    failsafe.unref();

    void (async () => {
      try {
        // 1. Allow the best-effort final progress sync extra time before beginning mpv teardown.
        await Promise.all([mpvManager.stop({ flushTimeoutMs: 4_500 }), updater?.shutdown()]);
      } finally {
        clearTimeout(failsafe);
        // 2. Now SIGTERM the local Next.js server cleanly; WAL keeps SQLite durable.
        serverProc?.kill("SIGTERM");
        serverProc = null;
        quitCleanupDone = true;
        app.exit(0);
      }
    })();
  });

  app.whenReady().then(bootstrap).catch((error: unknown) => {
    dialog.showErrorBox(
      "Mediary Scout",
      `启动失败：${error instanceof Error ? error.message : String(error)}`,
    );
    app.quit();
  });
}

async function bootstrap(): Promise<void> {
  // Only the single-instance owner reaches bootstrap. A crash can leave
  // subtitle files behind even after the protected catalog was purged.
  try {
    rmSync(subtitleTempRoot(), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "EBUSY" && code !== "EPERM" && code !== "ENOENT") throw error;
    console.warn("[desktop] 无法清理残留字幕临时目录:", error instanceof Error ? error.message : String(error));
  }
  registerDevicePreferenceIpcHandlers();
  registerMpvIpcHandlers();
  registerUpdateIpcHandlers();
  const url = await startServer();
  void recordUpdateBootOk();
  powerMonitor.on("resume", () => {
    playback?.cutoff.wake();
    void playback?.authorize();
  });
  app.on("browser-window-focus", () => {
    if (playback?.cutoff.viewer) void playback.authorize();
  });
  createWindow(url);
  createTray();
  startUpdateChecks();
}

async function recordUpdateBootOk(): Promise<void> {
  try {
    const receipt = bootOkReceiptPath(app.getPath("userData"), app.getVersion());
    const dir = path.dirname(receipt);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = `${receipt}.tmp-${process.pid}`;
    await writeFile(temp, `${process.pid}\n`, { mode: 0o600 });
    await rename(temp, receipt);
  } catch (error: unknown) {
    console.warn("[desktop] 无法写入启动健康回执:", error instanceof Error ? error.message : String(error));
  }
  if (!app.isPackaged || process.platform !== "darwin") return;
  try {
    const targetApp = writableApp(process.execPath);
    if (!targetApp) return;
    const parentDir = path.dirname(targetApp);
    const base = path.basename(targetApp);
    const entries = await readdir(parentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const isPrev = entry.name.startsWith(`${base}.prev-`) && /^\d+$/.test(entry.name.slice(base.length + 6));
      const isFailed = entry.name.startsWith(`${base}.failed-`) && /^\d+$/.test(entry.name.slice(base.length + 8));
      if (!isPrev && !isFailed) continue;
      const fullPath = path.join(parentDir, entry.name);
      const info = await lstat(fullPath).catch(() => null);
      // Use ctimeMs so a recently moved bundle (swap helper still alive within its 45s window) is never raced.
      if (!info || Date.now() - info.ctimeMs <= 60_000) continue;
      await removeStage(fullPath).catch(() => {});
    }
  } catch (error: unknown) {
    console.warn("[desktop] 无法清理历史更新残留目录:", error instanceof Error ? error.message : String(error));
  }
}

function devicePreferencesPath(): string {
  return path.join(app.getPath("userData"), "device-preferences.json");
}

function localPreferencesForRuntime() {
  try {
    return readLocalDevicePreferences(devicePreferencesPath());
  } catch {
    console.warn("[desktop] 无法读取本机偏好");
    return defaultLocalDevicePreferences;
  }
}

function setOpenAtLogin(openAtLogin: boolean): boolean {
  try {
    if (app.getLoginItemSettings().openAtLogin !== openAtLogin) {
      app.setLoginItemSettings({ openAtLogin });
    }
    const current = app.getLoginItemSettings().openAtLogin;
    if (current !== openAtLogin) throw new Error("系统未能保存开机自启设置");
    return current;
  } finally {
    refreshTray();
  }
}

function requireAppWindow(event: Electron.IpcMainInvokeEvent) {
  const contents = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : undefined;
  assertDevicePreferenceSender(event, contents, serverBaseUrl);
}

function registerDevicePreferenceIpcHandlers(): void {
  ipcMain.handle("mediary:open-host-endpoint", async (event, scope: unknown, target: unknown) => {
    requireAppWindow(event);
    const base = serverBaseUrl;
    const cutoff = playback?.cutoff;
    if (!cutoff?.allowed() || !isLoopbackBaseUrl(base) || typeof scope !== "string" || !/^[a-f0-9]{32}$/.test(scope)) return false;
    const signal = cutoff.signal;
    return openCinemaHost(target, async () => {
      const res = await fetch(base + "api/sync/host-endpoints", { redirect: "error", cache: "no-store",
        headers: { "X-Mediary-View": scope }, signal: AbortSignal.timeout(4000) });
      return res.ok ? res.json() : null;
    }, url => {
      requireAppWindow(event);
      if (serverBaseUrl !== base || signal.aborted || !cutoff.allowed()) throw new Error("Cinema changed");
      return shell.openExternal(url);
    });
  });

  ipcMain.handle("mediary:get-device-preferences", (event): DevicePreferences => {
    requireAppWindow(event);
    return {
      ...readLocalDevicePreferences(devicePreferencesPath()),
      openAtLogin: app.getLoginItemSettings().openAtLogin,
    };
  });

  ipcMain.handle("mediary:set-device-preference", (event, key: unknown, value: unknown): DevicePreferences => {
    requireAppWindow(event);
    const change = parseDevicePreferenceChange(key, value);
    const file = devicePreferencesPath();
    const local = readLocalDevicePreferences(file);
    if (change.key === "openAtLogin") {
      return { ...local, openAtLogin: setOpenAtLogin(change.value) };
    }
    const openAtLogin = app.getLoginItemSettings().openAtLogin;
    const next = { ...local, [change.key]: change.value };
    writeLocalDevicePreferences(file, next);
    if (change.key === "autoDownloadUpdates" && !change.value) updater.stopAutomaticDownload();
    return { ...next, openAtLogin };
  });
}

const MAX_SUBTITLE_BYTES = 20 * 1024 * 1024;
let playRequestSeq = 0;
let activeSessionSeq = 0;

const ALLOWED_MPV_HEADER_NAMES = new Set([
  "user-agent",
  "referer",
  "accept",
  "accept-language",
  "origin",
]);

function filterAllowedMpvHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof k !== "string" || typeof v !== "string") continue;
    const lower = k.trim().toLowerCase();
    if (!ALLOWED_MPV_HEADER_NAMES.has(lower)) continue;
    // Reject CR/LF/NUL and commas so neither mpv CLI list syntax nor header smuggling can inject extra fields
    if (/[\r\n\u0000,]/.test(k) || /[\r\n\u0000,]/.test(v)) continue;
    const cleanVal = v.trim();
    if (!cleanVal || cleanVal.length > 512) continue;
    if ((lower === "referer" || lower === "origin") && !isAllowedMpvMediaUrl(cleanVal)) continue;
    out[k.trim()] = cleanVal;
    count += 1;
    if (count >= 8) break;
  }
  return count > 0 ? out : undefined;
}

function isAllowedMediaType(raw: unknown): raw is "movie" | "tv" | "anime" {
  return raw === "movie" || raw === "tv" || raw === "anime";
}

function sanitizeQueueTracks(raw: unknown): MpvQueueTrack[] {
  if (!Array.isArray(raw)) return [];
  const out: MpvQueueTrack[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.url !== "string" || !isAllowedMpvMediaUrl(rec.url)) continue;
    const startSeconds =
      typeof rec.startSeconds === "number" && Number.isFinite(rec.startSeconds) && rec.startSeconds >= 0
        ? rec.startSeconds
        : undefined;
    const knownDurationSeconds =
      typeof rec.knownDurationSeconds === "number" &&
      Number.isFinite(rec.knownDurationSeconds) &&
      rec.knownDurationSeconds > 0
        ? rec.knownDurationSeconds
        : undefined;
    const tmdbId =
      typeof rec.tmdbId === "number" && Number.isInteger(rec.tmdbId) && rec.tmdbId > 0
        ? rec.tmdbId
        : undefined;
    const seasonNumber =
      typeof rec.seasonNumber === "number" && Number.isInteger(rec.seasonNumber) && rec.seasonNumber >= 0
        ? rec.seasonNumber
        : undefined;
    const episodeNumber =
      typeof rec.episodeNumber === "number" && Number.isInteger(rec.episodeNumber) && rec.episodeNumber >= 1
        ? rec.episodeNumber
        : undefined;
    const safeSubtitles = sanitizeSubtitleRefs(rec.subtitles);
    out.push({
      url: rec.url,
      title: typeof rec.title === "string" && rec.title.trim() ? rec.title.slice(0, 200) : "巡影播放",
      ...(startSeconds !== undefined ? { startSeconds } : {}),
      ...(knownDurationSeconds !== undefined ? { knownDurationSeconds } : {}),
      ...(safeSubtitles ? { subtitles: safeSubtitles } : {}),
      ...(typeof rec.embyItemId === "string" ? { embyItemId: rec.embyItemId.slice(0, 128) } : {}),
      ...(tmdbId !== undefined ? { tmdbId } : {}),
      ...(isAllowedMediaType(rec.mediaType) ? { mediaType: rec.mediaType } : {}),
      ...(seasonNumber !== undefined ? { seasonNumber } : {}),
      ...(episodeNumber !== undefined ? { episodeNumber } : {}),
    });
    if (out.length >= 50) break;
  }
  return out;
}

function isLoopbackBaseUrl(rawUrl: string | null): rawUrl is string {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

function subtitleTempRoot() {
  return path.join(app.getPath("userData"), ".mpv-temporary-subtitles");
}

/**
 * Pre-fetch matched subtitles from the local loopback server using `serverAgentToken`
 * into a per-session `0o700` temp directory with real file extensions (`.ass`/`.srt`/`.sup`).
 * NEVER passes `serverAgentToken` to `mpv` HTTP headers (prevents 302 CDN credential leak!).
 */
function prefetchSubtitlesForMpv(
  subs: readonly MpvStructuredSubtitleRef[] | undefined,
  preference: DevicePreferences["subtitles"],
  preferredSubtitleId?: string,
) {
  const files: MpvLocalSubtitleFile[] = [];
  const base = serverBaseUrl;
  const cancel = new AbortController();
  const permit = playback?.cutoff.signal;
  let dir: string | undefined;
  const cleanup = () => {
    cancel.abort();
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  };
  if (!subs?.length || !isLoopbackBaseUrl(base)) return { files, cleanup };
  try {
    mkdirSync(subtitleTempRoot(), { recursive: true, mode: 0o700 });
    dir = mkdtempSync(path.join(subtitleTempRoot(), "session-"));
  } catch {
    return { files, cleanup };
  }
  const headers: Record<string, string> = {};
  if (serverAgentToken) headers.Authorization = `Bearer ${serverAgentToken}`;

  // Start the preferred track alongside the video. Queue alternatives behind
  // it so a subtitle pack never buffers twelve downloads at once.
  let previous = Promise.resolve(true);
  const ordered = orderMpvSubtitles(subs, preference, preferredSubtitleId);
  for (const [i, sub] of ordered.entries()) {
    const localPath = path.join(dir, `${String(i).padStart(2, "0")}.${sub.ext}`);
    const ready = previous.then(async () => {
      if (cancel.signal.aborted || !permit || permit.aborted || !playback?.cutoff.allowed()) return false;
      const res = await net.fetch(`${base}api/subtitles/${encodeURIComponent(sub.id)}`, {
        headers, redirect: "manual",
        signal: mpvSubtitleFetchSignal(cancel.signal, permit),
      });
      if (res.status !== 200 || Number(res.headers.get("content-length")) > MAX_SUBTITLE_BYTES) {
        await res.body?.cancel();
        return false;
      }
      const arr = await res.arrayBuffer();
      if (cancel.signal.aborted || permit.aborted || !playback?.cutoff.allowed() || !arr.byteLength || arr.byteLength > MAX_SUBTITLE_BYTES) return false;
      writeFileSync(localPath, Buffer.from(arr), { mode: 0o600 });
      return true;
    }).catch(() => false);
    files.push({ ...sub, localPath, ready, displayTitle: sub.displayTitle || "外挂字幕" });
    previous = ready;
  }
  return { files, cleanup };
}

function sendMpvEventToRenderer(ev: MpvUiEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("mediary:mpv-event", ev);
  }
}

function cutoffPlayback() {
  playRequestSeq++;
  activeSessionSeq++;
  clearQueue?.();
  clearQueue = undefined;
  void mpvManager.stop({ cutoff: true }).catch(err => {
    console.warn("[desktop] 切断 mpv 进程失败:", err instanceof Error ? err.message : String(err));
  });
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("mediary:playback-cutoff");
    sendMpvEventToRenderer({ type: "ended", reason: "sync_locked" });
    void mainWindow.webContents.session.clearCache().catch(() => {});
  }
}

function registerMpvIpcHandlers(): void {
  const requireWindow = (event: Electron.IpcMainInvokeEvent) =>
    assertDevicePreferenceSender(event, mainWindow?.webContents, serverBaseUrl);
  ipcMain.handle("mediary:mpv-status", async event => {
    requireWindow(event);
    if (!await playback?.authorize(false)) return { available: false, binary: null, installHint: "需要联网确认通行证" };
    const binary = resolveMpvBinary({ resourcesPath: playerResources });
    return {
      available: binary !== null,
      binary,
      installHint: getMpvInstallHint(process.platform),
    };
  });

  ipcMain.handle("mediary:mpv-stop", async event => {
    requireWindow(event);
    // Cancel any in-flight mpv-play request, but keep activeSessionSeq intact so
    // the stopping session's final close receipt can still reach the renderer
    // unless a newer session supersedes it or cutoffPlayback revokes access.
    playRequestSeq += 1;
    clearQueue?.();
    await mpvManager.stop();
    return { ok: true };
  });

  ipcMain.handle("mediary:mpv-play", async (event, input: MpvLaunchRequest) => {
    requireWindow(event);
    if (isQuitting) {
      return { ok: false, error: "应用正在退出" };
    }
    if (!input || typeof input.url !== "string" || !isAllowedMpvMediaUrl(input.url)) {
      return { ok: false, error: "播放地址无效，仅支持 http/https 媒体流。" };
    }
    const binary = resolveMpvBinary({ resourcesPath: playerResources });
    if (!binary) {
      return {
        ok: false,
        error: `未检测到本机 mpv 播放器。${getMpvInstallHint(process.platform)}`,
      };
    }

    const reqSeq = ++playRequestSeq;
    const authority = playback;
    // The local ticket route checks online before resolving even a cached link.
    // Open the window on a valid local permit without a second serial Sync round trip.
    const localTicket = isLocalPlaybackUrl(input.url, serverBaseUrl);
    if (!authority || !await authority.authorize(!localTicket) || reqSeq !== playRequestSeq ||
        (authority.cutoff.viewer && !localTicket)) {
      return { ok: false, error: "需要重新确认播放权限" };
    }
    const sessionSeq = reqSeq;
    activeSessionSeq = sessionSeq;
    const permit = authority.cutoff.signal;
    const authorized = () => !permit.aborted && authority.cutoff.allowed();
    const playbackPreferences = localPreferencesForRuntime();
    const safeSubtitles = sanitizeSubtitleRefs(input.subtitles);
    const preferredSubtitleId = sanitizePreferredSubtitleId(input.preferredSubtitleId, safeSubtitles);
    const prefetched = prefetchSubtitlesForMpv(safeSubtitles, playbackPreferences.subtitles, preferredSubtitleId);
    const safeHeaders = authority.cutoff.viewer ? undefined : filterAllowedMpvHeaders(input.headers);
    const startSeconds =
      typeof input.startSeconds === "number" && Number.isFinite(input.startSeconds) && input.startSeconds >= 0
        ? input.startSeconds
        : undefined;
    const knownDurationSeconds =
      typeof input.knownDurationSeconds === "number" &&
      Number.isFinite(input.knownDurationSeconds) &&
      input.knownDurationSeconds > 0
        ? input.knownDurationSeconds
        : undefined;
    const tmdbId =
      typeof input.tmdbId === "number" && Number.isInteger(input.tmdbId) && input.tmdbId > 0
        ? input.tmdbId
        : undefined;
    const seasonNumber =
      typeof input.seasonNumber === "number" && Number.isInteger(input.seasonNumber) && input.seasonNumber >= 0
        ? input.seasonNumber
        : undefined;
    const episodeNumber =
      typeof input.episodeNumber === "number" && Number.isInteger(input.episodeNumber) && input.episodeNumber >= 1
        ? input.episodeNumber
        : undefined;

    // Strict whitelist: NEVER trust renderer-supplied `localSubtitles`, unauthenticated `subtitleUrls`,
    // or credential-bearing HTTP headers (`X-Emby-Token`, `Authorization`, `Cookie`, etc.)!
    const launchRequest: MpvLaunchRequest = {
      url: input.url,
      title: typeof input.title === "string" && input.title.trim() ? input.title.slice(0, 200) : "巡影播放",
      ...(startSeconds !== undefined ? { startSeconds } : {}),
      ...(knownDurationSeconds !== undefined ? { knownDurationSeconds } : {}),
      ...(safeHeaders ? { headers: safeHeaders } : {}),
      ...(prefetched.files.length > 0 ? { localSubtitles: prefetched.files } : {}),
      ...(preferredSubtitleId ? { preferredSubtitleId } : {}),
      ...(typeof input.embyItemId === "string" ? { embyItemId: input.embyItemId.slice(0, 128) } : {}),
      ...(tmdbId !== undefined ? { tmdbId } : {}),
      ...(isAllowedMediaType(input.mediaType) ? { mediaType: input.mediaType } : {}),
      ...(seasonNumber !== undefined ? { seasonNumber } : {}),
      ...(episodeNumber !== undefined ? { episodeNumber } : {}),
    };

    const base = serverBaseUrl;
    const userAgent = `MediaryDesktop/${app.getVersion()}`;
    const catalog = cinemaCatalog(input.cinema, launchRequest, base);
    const sanitizedQueue = catalog ? [] : sanitizeQueueTracks(input.queue);
    if (catalog) {
      const initial = new URL(launchRequest.url);
      initial.searchParams.set("strictSource", "1");
      launchRequest.url = initial.href;
    }
    clearQueue?.();
    clearQueue = () => { sanitizedQueue.length = 0; };
    let queueCursor = 0;

    return mpvManager.launch(launchRequest, {
      authorize: authorized,
      ...(localTicket && base && authority.cutoff.viewer ? { localServer: base } : {}),
      binaryPath: binary,
      resourcesPath: playerResources,
      cinemaDir,
      userAgent,
      ...(catalog && base ? { catalog, artwork: {
        base, root: subtitleTempRoot(),
        decode: bytes => nativeImage.createFromBuffer(bytes).resize({ width: 256, height: 144, quality: "good" }).toBitmap(),
      } } : {}),
      resolveCinemaTrack: async (target, cancel) => {
        const current = () => !isQuitting && !cancel.aborted && authorized() && activeSessionSeq === sessionSeq;
        if (!catalog || !isLoopbackBaseUrl(base) || !current() || !await authority.authorize() || !current()) return null;
        const signal = AbortSignal.any([cancel, permit, AbortSignal.timeout(12_000)]);
        const track = await resolveCinemaTrack(catalog, target, {
          base, userAgent, signal, fetch,
          denied: () => { if (current()) authority.cutoff.invalidate(); },
        });
        if (!track || signal.aborted || !current()) return null;
        const subs = prefetchSubtitlesForMpv(track.subtitles, playbackPreferences.subtitles);
        return { track: { ...track, localSubtitles: subs.files }, onCleanup: subs.cleanup };
      },
      subtitleUpdates: {
        subscribe(notify) {
          const server = serverProc;
          const listener = (message: { type?: string } | null) => {
            if (message?.type === "sync:subtitles" && serverProc === server && authorized()) notify();
          };
          server?.on("message", listener);
          return () => { server?.off("message", listener); };
        },
        async resolve(track, cancel) {
          if (!isLoopbackBaseUrl(base) || !track.tmdbId || !track.mediaType || !authorized() || cancel.aborted) return null;
          const signal = AbortSignal.any([cancel, permit, AbortSignal.timeout(8000)]);
          const season = track.mediaType === "movie" ? 0 : track.seasonNumber;
          if (season === undefined || (track.mediaType !== "movie" && !track.episodeNumber)) return null;
          const code = track.mediaType === "movie" ? "MOVIE" :
            `S${String(season).padStart(2,"0")}E${String(track.episodeNumber).padStart(2,"0")}`;
          const params = new URLSearchParams({ tmdbId: String(track.tmdbId), mediaType: track.mediaType, seasonNumber: String(season) });
          const response = await fetch(base + "api/subtitles?" + params, { signal, redirect: "error", cache: "no-store" });
          if (!response.ok || !authorized()) { await response.body?.cancel(); return null; }
          const body = await response.json() as { subtitles?: Array<Record<string,unknown>> };
          const choice = body.subtitles?.find(s => s.tmdbId === track.tmdbId && s.mediaType === track.mediaType &&
            s.seasonNumber === season && s.episodeCode === code && s.cinemaPreferred === true && s.origin === "cinema");
          if (!choice || signal.aborted || !authorized()) return { file: null };
          const ref = sanitizeSubtitleRefs([{ ...choice, displayTitle: choice.title }])?.[0];
          if (!ref?.cinemaPreferred) return { file: null };
          const existing = track.localSubtitles?.find(s => s.id === ref.id && s.origin === "cinema");
          if (existing && (!existing.ready || await existing.ready.catch(() => false))) {
            existing.cinemaPreferred = true;
            return { file: existing };
          }
          const next = prefetchSubtitlesForMpv([ref], playbackPreferences.subtitles);
          if (!next.files[0]) { next.cleanup(); return null; }
          return { file: next.files[0], cleanup: next.cleanup };
        },
      },
      playbackPreferences,
      ...(audioPreferenceStore ? { audioPreferences: audioPreferenceStore } : {}),
      onCleanup: prefetched.cleanup,
      resolveNextTrack: async () => {
        if (isQuitting || !authorized() || sessionSeq !== activeSessionSeq || queueCursor >= sanitizedQueue.length ||
            !await authority.authorize() || !authorized() || sessionSeq !== activeSessionSeq) {
          return null;
        }
        const nextItem = sanitizedQueue[queueCursor++];
        if (!nextItem || (authority.cutoff.viewer && !isLocalPlaybackUrl(nextItem.url, serverBaseUrl))) return null;
        const nextPrefetched = prefetchSubtitlesForMpv(nextItem.subtitles, playbackPreferences.subtitles);
        return {
          track: {
            ...nextItem,
            ...(nextPrefetched.files.length > 0 ? { localSubtitles: nextPrefetched.files } : {}),
          },
          onCleanup: nextPrefetched.cleanup,
        };
      },
      onEvent: (ev) => {
        sendMpvEventToRenderer(ev);
      },
      onProgress: async (ev) => {
        if (!authorized() || !isLoopbackBaseUrl(serverBaseUrl)) {
          if (applyingUpdate && ev.ended) finalProgressFailed = true;
          return;
        }
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (serverAgentToken) headers.Authorization = `Bearer ${serverAgentToken}`;
        const sendOnce = () => postMpvProgress(ev, body => net.fetch(`${serverBaseUrl}api/playback/progress`, {
          method: "POST", headers, body, redirect: "manual",
          signal: AbortSignal.any([permit, AbortSignal.timeout(3_500)]),
        }));
        let result = await sendOnce();
        // Bounded idempotent retry reusing the exact clientSessionId + clientTimestampMs
        // on transient failures; never retry denial, permanent 4xx, or ignored receipts.
        const maxAttempts = ev.ended ? 3 : 2;
        for (let attempt = 1; result.kind === "failed" && attempt < maxAttempts && authorized(); attempt++) {
          await new Promise<void>(resolve => {
            const onAbort = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              permit.removeEventListener("abort", onAbort);
              resolve();
            }, attempt * 600);
            timer.unref?.();
            permit.addEventListener("abort", onAbort, { once: true });
          });
          if (!authorized()) break;
          result = await sendOnce();
        }
        const isFailure = result.kind === "failed" || result.kind === "permanent_failed";
        if (applyingUpdate && ev.ended && (isFailure || result.kind === "denied")) finalProgressFailed = true;
        if (!authorized()) return;
        if (result.kind === "denied") {
          authority.cutoff.invalidate();
        } else if (isFailure) {
          console.warn("[desktop] 未收到有效的本机播放进度回执");
          if (activeSessionSeq === sessionSeq) {
            sendMpvEventToRenderer({
              type: "progress-save-failed",
              ...(ev.track?.tmdbId ? { tmdbId: ev.track.tmdbId } : {}),
              ...(ev.track?.mediaType ? { mediaType: ev.track.mediaType } : {}),
              ...(ev.track?.seasonNumber !== undefined ? { seasonNumber: ev.track.seasonNumber } : {}),
              ...(ev.track?.episodeNumber !== undefined ? { episodeNumber: ev.track.episodeNumber } : {}),
              clientSessionId: ev.clientSessionId,
              reason: ev.event,
              message: "进度保存失败，请检查网络连接",
            });
          }
        } else if (result.kind === "committed" && activeSessionSeq === sessionSeq) {
          sendMpvEventToRenderer({ type: "progress-saved", receipt: result.receipt, reason: ev.event });
        }
      },
    });
  });
}

async function startServer(): Promise<string> {
  const port = await pickFreePort();
  const sqlitePath = path.join(app.getPath("userData"), "mediary.db");
  const agentToken = loadOrCreateAgentToken({
    tokenFilePath: path.join(app.getPath("userData"), "agent-token"),
    readFile: (p) => {
      try {
        return readFileSync(p, "utf8");
      } catch {
        return null;
      }
    },
    writeFile: (p, content, mode) => writeFileSync(p, content, { mode }),
    randomBytes,
  });
  const entry = resolveServerEntry({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    // dev: apps/desktop/dist/main.js → repo root is three levels up.
    repoRoot: path.resolve(__dirname, "..", "..", ".."),
  });
  const serverExecutable = resolveServerExecutable({
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    existsSync,
  });
  serverProc = spawn(serverExecutable, [entry], {
    // The standalone server reads BUILD_COMMIT relative to its own folder; Next's server.js also chdirs there, this just does not depend on it.
    cwd: path.dirname(entry),
    env: {
      ...buildServerEnv({
        port,
        sqlitePath,
        baseEnv: process.env,
        packaged: app.isPackaged,
        appVersion: app.getVersion(),
      }),
      MEDIA_TRACK_AGENT_TOKEN: agentToken,
    },
    stdio: ["inherit", "inherit", "inherit", "ipc"],
  });
  audioPreferenceStore = new FileAudioPreferenceStore(
    app.getPath("userData"),
    () => playback?.cutoff.partition ?? "solo",
  );
  attachProtectedKeys(
    serverProc,
    safeStorage,
    path.join(app.getPath("userData"), ".sync-keys"),
    (partitionId) => audioPreferenceStore?.destroyPartition(partitionId),
  );
  playback = attachPlaybackAuthority(serverProc, cutoffPlayback);
  serverProc.on("exit", (code) => {
    const wasBooted = serverBooted;
    serverProc = null;
    serverBooted = false;
    refreshTray(); // reflect the stopped server in the tray menu
    // Only surface an error for an UNEXPECTED exit AFTER a successful boot. A crash
    // DURING startup is already reported by bootstrap()'s catch — don't double-dialog.
    if (!isQuitting && wasBooted) {
      dialog.showErrorBox("Mediary Scout", `服务进程意外退出（code ${code ?? "null"}）。`);
    }
  });
  const url = `http://127.0.0.1:${port}/`;
  // Race the health wait against spawn failures AND an early child exit. spawn() reports
  // launch failures (ENOENT/EACCES) via an async "error" event; a booted-then-crashed
  // child (Next bundle error, missing native ABI, runtime exception) exits with a code.
  // Either must fail FAST (surfaced once by bootstrap()'s catch, with the exit code for
  // diagnosis) instead of hanging out the 60s health timeout with a generic message.
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (!settled) {
        settled = true;
        fn();
      }
    };
    serverProc!.once("error", (err) =>
      finish(() => reject(new Error(`无法启动服务进程：${err.message}`))),
    );
    serverProc!.once("exit", (code) =>
      finish(() => reject(new Error(`服务进程启动时退出（code ${code ?? "null"}）。`))),
    );
    waitForHealthy({ probe: httpProbe(url), timeoutMs: 60_000, intervalMs: 250 }).then(
      () => finish(resolve),
      (err: unknown) => finish(() => reject(err instanceof Error ? err : new Error(String(err)))),
    );
  });
  serverBooted = true;
  serverBaseUrl = url;
  serverAgentToken = agentToken;
  writeAgentManifest({
    manifestPath: agentManifestPath(os.homedir()),
    content: buildAgentManifest({ port, token: agentToken, version: app.getVersion() }),
    mkdir: (p) => mkdirSync(p, { recursive: true, mode: 0o700 }),
    writeFile: (p, content, mode) => writeFileSync(p, content, { mode }),
  });
  return url;
}

function createWindow(url: string): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: "#0a0d0c",
    ...(process.platform === "darwin" ? {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 18, y: 30 },
    } : { autoHideMenuBar: true }),
    // 显示用中文主名;技术标识(appId / productName)保持英文不变 —— 改那些会让
    // 系统认成另一个应用,老用户升级时装出两份、数据还不通。
    title: "巡影 · Mediary",
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const serverOrigin = () => new URL(serverBaseUrl ?? url).origin;
  const external = (target: string) => {
    void openAllowedExternal(target, !!playback?.cutoff.allowed() && !playback.cutoff.viewer,
      url => shell.openExternal(url),
      () => dialog.showErrorBox("未能打开结账页", "请检查系统默认浏览器，然后选择「重新打开结账页」。已付款请直接检查状态。"));
  };
  // Links out of the app (GitHub, installer downloads) open in the system
  // browser; Electron would otherwise open them in a new app window.
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    const kind = linkTarget(target, serverOrigin());
    if (kind === "external") external(target);
    else if (kind === "app") void mainWindow?.loadURL(target);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event) => {
    const kind = linkTarget(event.url, serverOrigin());
    // Only the app's own server may navigate this window. file:, javascript:, data:
    // and other schemes are dropped; http(s) elsewhere opens in the system browser.
    if (kind === "app") return;
    event.preventDefault();
    if (kind === "external") external(event.url);
  });
  mainWindow.on("close", (event) => {
    if (applyingUpdate) { event.preventDefault(); return; }
    const decision = onWindowClose({
      isQuitting,
      keepRunning: isQuitting || localPreferencesForRuntime().keepRunning,
    });
    if (decision === "close") return;
    event.preventDefault();
    if (decision === "hide") mainWindow?.hide();
    else app.quit();
  });
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  void mainWindow.loadURL(url);
}

// Embedded so closing the window always leaves an accessible tray.
const TRAY_TEMPLATE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABYAAAAWCAYAAADEtGw7AAAACXBIWXMAAAPoAAAD6AG1e1JrAAABIklEQVR4nNXUwSpEURzH8Q8LiZRsCJMFNSw0zVKz5A3kSWZHFPEYViMlz2ChrGh2KBazmwcQtkO3ztXpdmfmmhH51W/zv7/ft3vOuffwn7WCAxxiEyMFOklmC0fYx3I2UMU7PiLfodYDWguZuPOGShy6zARSd3COUpQthVmnS+ciBj93CaVOVjMbnF1Z1k8xuN0nnHgpuF+u/WfgZgFwcxDwWviU7nPAyZnshMxA4ERjqGMuuB5mhgVXMS9fQ4EbeMUuxn8CXI7A6ayF7ahX/i64g+kccOorTGIm5w/sCb6OnjVy7oO96JK6KQp+wXoOOHmzMyxm9rkSOj3BD1jNFE9xiw3dlXQe88AtHGMipzSFUf2VdE8C60sLBYpF9ZOsX9Qn0eTU7Oxc8HUAAAAASUVORK5CYII=";
const TRAY_ICON = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAACXBIWXMAAFiVAABYlQHZbTfTAAACQklEQVR4nO2WPW8TQRCGN5EAEagIH0GiQECVIgrcrB0kSgQUVDR0BAlkiSCKEHtmQ8HBT6AFKn4CH0oTpaCgsoLxjM1HAwiokJImKSIRHdoj55zP9vkuFycUHmmb1TvvPNqZ21ul+vFfhacGgI0GMQV/1ehsVj+nXjoX+OlqCTpqR8U9CEKvtZAXXsD0Hhivpa1tc0CwEvXTgi/HKjMHWhOEnreKQyBCC/lqcaxbYaux2lgvpqdNSRMyfUgzrsUl+YtxXQu9OF+ZORotbD1A6AkI/Ungs6brZriRrMVc6ZrUdBq4pAUnN/Nx8t9ecg/NeDkEQDdTJfvHiHOhfs+lzbc1Q/03hZ0GsDX7AMlOwE4s45vULbA5MV9Wihbgqq+pmYuakbsBAONnzaWrG1/H6rYB2HDKhT2+lul3G4BlLYbOfLm3L9jfdoAgxhdnj0TvAbvXEPQSYNwW8tSAShA9AdCMiyBYdoQu7AoACNU3TehV/iOd7DEArXQCCAA10yOn7A61AtBKZgAQ+hEPEOjwZ47pRng+NNOv7ABM80kAGovxcUi7kL0FTHcSATCug+Az59P9wyHt3UwAwCSj4u7tBgBMb+3bLzoD9lICxtqWAIDxK1TNqahpEwDTd2BzPe5ecLh4WjN9SwUATPNaiiPtDO2p2MkHoYcT76b3dyrcBFF/cDw6D20BQHAJuDSlPHewk1mOzaXcBzyh0obnDm7MxHILgGa6bR+b+ersMdXjCB6vOcZbjU37l1M7HLtRsx+qXfwF3o/wnxtKdsoAAAAASUVORK5CYII=";

function createTray(): void {
  const mac = process.platform === "darwin";
  const icon = nativeImage.createFromDataURL(mac ? TRAY_TEMPLATE : TRAY_ICON);
  if (mac) icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip("巡影 · Mediary Scout");
  refreshTray();
}

function refreshTray(): void {
  if (!tray) return;
  const state = trayMenuState({
    openAtLogin: app.getLoginItemSettings().openAtLogin,
    // Use serverBooted, not `serverProc !== null`: the process is non-null the instant
    // spawn() returns (before the health check passes), so serverProc would falsely show
    // "running" during startup / after an early crash.
    serverReady: serverBooted,
    update: offeredUpdate ? { tag: offeredUpdate.tag, ready: updater.state.canRestartToUpdate } : null,
  });
  const template: MenuItemConstructorOptions[] = state.items.map((item: TrayItem) => ({
    id: item.id,
    label: item.label,
    type: item.type,
    enabled: item.enabled,
    // Only set `checked` when the item actually has it (exactOptionalPropertyTypes forbids
    // passing an explicit `undefined` to an optional-only prop).
    ...(item.checked !== undefined ? { checked: item.checked } : {}),
    click: () => handleTrayClick(item.id),
  }));
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function handleTrayClick(id: TrayItem["id"]): void {
  if (id === "open") {
    mainWindow?.show();
    mainWindow?.focus();
  } else if (id === "update") {
    if (updater.state.canRestartToUpdate) {
      void applyDesktopUpdate();
    } else if (offeredUpdate && !applyingUpdate) {
      void shell.openExternal(platformDownload(process.platform, offeredUpdate).url).catch(() => undefined);
    }
  } else if (id === "openAtLogin") {
    try {
      setOpenAtLogin(!app.getLoginItemSettings().openAtLogin);
    } catch {
      console.warn("[desktop] 无法保存开机自启设置");
    }
  } else if (id === "quit") {
    isQuitting = true;
    app.quit();
  }
}

/** Packaged builds only: a dev build reports the repo's placeholder version. */
function startUpdateChecks(): void {
  if (!app.isPackaged) return;
  setTimeout(() => void updater.check(), FIRST_UPDATE_CHECK_DELAY_MS);
  // Hourly against the wall clock: a laptop that slept through the day still checks when it wakes.
  setInterval(() => {
    if (shouldCheckForUpdate({ now: Date.now(), lastCheckedAt: lastUpdateCheckAt })) void updater.check();
  }, UPDATE_TICK_MS);
}

// In Electron 33 net.fetch with redirect:"manual" rejects on a 302, and
// "follow" hides the final URL. Ask Chromium for the first hop explicitly
// so the updater can validate GitHub's CDN before requesting any bytes.
async function fetchDesktopRelease(url: string, init: RequestInit) {
  if (init.redirect !== "manual") return net.fetch(url, init);
  const request = net.request({ url, method: "HEAD", redirect: "manual", credentials: "omit", cache: "no-store" });
  const abort = () => request.abort();
  try {
    const redirect = await new Promise<Response | null>((resolve, reject) => {
      request.once("redirect", (status, _method, location) => resolve(new Response(null, { status, headers: { location } })));
      request.once("response", () => resolve(null));
      request.once("error", reject);
      request.once("abort", () => reject(new Error("Update request aborted")));
      init.signal?.addEventListener("abort", abort, { once: true });
      if (init.signal?.aborted) abort();
      else request.end();
    });
    return redirect ?? net.fetch(url, { ...init, redirect: "error" });
  } finally {
    init.signal?.removeEventListener("abort", abort);
  }
}

function registerUpdateIpcHandlers() {
  updater = new DesktopUpdater({
    platform: process.platform, isPackaged: app.isPackaged, execPath: process.execPath,
    currentVersion: app.getVersion(), userData: app.getPath("userData"),
    fetch: fetchDesktopRelease,
  }, state => {
    const contents = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : undefined;
    if (contents && serverBaseUrl && linkTarget(contents.mainFrame.url, new URL(serverBaseUrl).origin) === "app") {
      contents.send("mediary:desktop-update-state", state);
    }
  }, latest => {
    lastUpdateCheckAt = Date.now();
    const notice = decideUpdateNotice({ latest, currentVersion: app.getVersion(), notifiedTag: readNotifiedTag() });
    offeredUpdate = updater.state.reason === "verification" ? null : notice.offer;
    refreshTray();
    if (updater.state.status === "manual" && updater.state.reason !== "verification" && updater.state.download?.file && notice.notify && notice.offer) {
      showUpdateNotification(notice.offer);
    }
  });
  ipcMain.handle("mediary:get-desktop-update-state", event => {
    requireAppWindow(event);
    return updater.state;
  });
  ipcMain.handle("mediary:check-desktop-update", event => {
    requireAppWindow(event);
    return isQuitting ? updater.state : updater.check();
  });
  ipcMain.handle("mediary:apply-desktop-update", event => {
    requireAppWindow(event);
    return applyDesktopUpdate();
  });
}

async function applyDesktopUpdate() {
  const server = serverProc;
  if (isQuitting || applyingUpdate || !server || !serverBooted || !updater.state.canRestartToUpdate) return updater.state;
  isQuitting = applyingUpdate = true;
  finalProgressFailed = false;
  ++playRequestSeq;
  clearQueue?.();
  try {
    await updater.apply(update => installPreparedUpdate(update, {
      server, userData: app.getPath("userData"),
      stopPlayer: async () => {
        await mpvManager.stop({ flushTimeoutMs: 4_500 });
        if (finalProgressFailed || mpvManager.hasPendingProgress) throw new Error("播放进度尚未保存");
      },
    }));
    app.exit(0);
  } catch {
    // A rejected package or a failed backup must leave a usable old app.
    const recover = async () => {
      if (serverProc || isQuitting) return;
      try {
        const url = await startServer();
        if (mainWindow && !mainWindow.isDestroyed()) await mainWindow.loadURL(url);
      } catch { dialog.showErrorBox("巡影", "本机服务恢复失败，请重新打开巡影。"); }
    };
    applyingUpdate = isQuitting = false;
    if (serverProc?.killed) serverProc.once("exit", () => void recover());
    else await recover();
    refreshTray();
    dialog.showErrorBox("更新未完成", finalProgressFailed || mpvManager.hasPendingProgress ?
      "未能确认最后的播放进度，已取消更新。请在片库中确认进度。" : "已保留当前版本。可在设置里重新检查或手动下载。");
  }
  return updater.state;
}

function showUpdateNotification(update: LatestRelease): void {
  if (!Notification.isSupported()) return;
  updateNotification = new Notification({ title: "巡影有新版本", body: `${update.tag} 已发布，点这里查看和下载。` });
  updateNotification.on("click", () => {
    if (offeredUpdate?.tag === update.tag && updater.state.status === "manual" && updater.state.download?.file) {
      void shell.openExternal(updater.state.download.url).catch(() => undefined);
    }
  });
  updateNotification.show();
  writeNotifiedTag(update.tag);
}

function notifiedTagPath(): string {
  return path.join(app.getPath("userData"), "update-notified-tag");
}

function readNotifiedTag(): string | null {
  try {
    return readFileSync(notifiedTagPath(), "utf8").trim() || null;
  } catch {
    return null;
  }
}

function writeNotifiedTag(tag: string): void {
  try {
    writeFileSync(notifiedTagPath(), `${tag}\n`);
  } catch {
    // Not fatal: the notice would show once more on the next launch.
  }
}
