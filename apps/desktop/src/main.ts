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
  shell,
  type MenuItemConstructorOptions,
} from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  pickFreePort,
  buildServerEnv,
  waitForHealthy,
  httpProbe,
  resolveServerEntry,
} from "./server-launch.js";
import { onWindowClose, trayMenuState, type TrayItem } from "./lifecycle.js";
import {
  loadOrCreateAgentToken,
  buildAgentManifest,
  agentManifestPath,
  writeAgentManifest,
} from "./agent-manifest.js";
import { APP_ID } from "./app-identity.js";
import { linkTarget } from "./external-links.js";
import {
  RELEASES_LATEST_URL,
  decideUpdateNotice,
  parseLatestRelease,
  shouldCheckForUpdate,
  type LatestRelease,
} from "./update-check.js";
import {
  MpvPlayerManager,
  getMpvInstallHint,
  isAllowedMpvMediaUrl,
  resolveMpvBinary,
  type MpvLaunchRequest,
  type MpvLocalSubtitleFile,
  type MpvQueueTrack,
  type MpvStructuredSubtitleRef,
  type MpvUiEvent,
} from "./mpv-player.js";

let serverProc: ChildProcess | null = null;
let serverBaseUrl: string | null = null;
let serverAgentToken: string | null = null;
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let serverBooted = false;
const mpvManager = new MpvPlayerManager();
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
        await mpvManager.stop({ flushTimeoutMs: 4_500 });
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
  registerMpvIpcHandlers();
  const url = await startServer();
  createWindow(url);
  createTray();
  startUpdateChecks();
}

const ALLOWED_SUBTITLE_EXTS = new Set(["srt", "ass", "ssa", "vtt", "sup"]);
const VALID_SUBTITLE_ID_RE = /^lsub_[a-f0-9]{16,64}$/i;
const MAX_SUBTITLE_BYTES = 20 * 1024 * 1024;
let playRequestSeq = 0;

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

function sanitizeSubtitleRefs(raw: unknown): MpvStructuredSubtitleRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: MpvStructuredSubtitleRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !VALID_SUBTITLE_ID_RE.test(rec.id)) continue;
    out.push({
      id: rec.id,
      ext: typeof rec.ext === "string" ? rec.ext : "srt",
      displayTitle: typeof rec.displayTitle === "string" ? rec.displayTitle.slice(0, 120) : "",
      language: typeof rec.language === "string" ? rec.language.slice(0, 24) : "chi",
      ...(typeof rec.isDefault === "boolean" ? { isDefault: rec.isDefault } : {}),
    });
    if (out.length >= 12) break;
  }
  return out.length > 0 ? out : undefined;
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

/**
 * Pre-fetch matched subtitles from the local loopback server using `serverAgentToken`
 * into a per-session `0o700` temp directory with real file extensions (`.ass`/`.srt`/`.sup`).
 * NEVER passes `serverAgentToken` to `mpv` HTTP headers (prevents 302 CDN credential leak!).
 */
async function prefetchSubtitlesForMpv(
  subs: readonly MpvStructuredSubtitleRef[] | undefined,
): Promise<{ tempDir: string | null; files: MpvLocalSubtitleFile[] }> {
  if (!subs || subs.length === 0 || !isLoopbackBaseUrl(serverBaseUrl)) {
    return { tempDir: null, files: [] };
  }

  let tempDir: string;
  try {
    const parent = path.join(os.tmpdir(), "mediary-mpv-subs-");
    tempDir = mkdtempSync(parent);
    if (process.platform !== "win32") {
      try {
        mkdirSync(tempDir, { recursive: true, mode: 0o700 });
      } catch {
        // mkdtempSync already creates with 0o700 on POSIX
      }
    }
  } catch {
    return { tempDir: null, files: [] };
  }

  const files: MpvLocalSubtitleFile[] = [];
  const headers: Record<string, string> = {};
  if (serverAgentToken) {
    headers.Authorization = `Bearer ${serverAgentToken}`;
  }

  for (let i = 0; i < Math.min(subs.length, 12); i++) {
    const sub = subs[i]!;
    if (!sub.id || typeof sub.id !== "string" || !VALID_SUBTITLE_ID_RE.test(sub.id)) continue;
    const rawExt = (sub.ext ?? "").replace(/^\./, "").toLowerCase().trim();
    const safeExt = ALLOWED_SUBTITLE_EXTS.has(rawExt) ? rawExt : "srt";

    try {
      const subUrl = `${serverBaseUrl}api/subtitles/${encodeURIComponent(sub.id)}`;
      const res = await net.fetch(subUrl, {
        method: "GET",
        headers,
        // Never follow redirects when sending the local Agent API Bearer token!
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
      });
      if (res.status !== 200) continue;
      const declaredLen = Number(res.headers.get("content-length") ?? "0");
      if (Number.isFinite(declaredLen) && declaredLen > MAX_SUBTITLE_BYTES) continue;

      const arr = await res.arrayBuffer();
      if (arr.byteLength === 0 || arr.byteLength > MAX_SUBTITLE_BYTES) continue;

      const localPath = path.join(tempDir, `${String(i).padStart(2, "0")}.${safeExt}`);
      writeFileSync(localPath, Buffer.from(arr), { mode: 0o600 });
      files.push({
        localPath,
        displayTitle: sub.displayTitle || `字幕 ${i + 1}`,
        language: sub.language || "chi",
        ...(sub.isDefault ? { isDefault: true } : {}),
      });
    } catch {
      // Skip individual failing subtitle without blocking video playback
    }
  }

  if (files.length === 0) {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    return { tempDir: null, files: [] };
  }

  return { tempDir, files };
}

function sendMpvEventToRenderer(ev: MpvUiEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("mediary:mpv-event", ev);
  }
}

function registerMpvIpcHandlers(): void {
  ipcMain.handle("mediary:mpv-status", () => {
    const binary = resolveMpvBinary({ resourcesPath: process.resourcesPath });
    return {
      available: binary !== null,
      binary,
      installHint: getMpvInstallHint(process.platform),
    };
  });

  ipcMain.handle("mediary:mpv-stop", async () => {
    playRequestSeq += 1;
    await mpvManager.stop();
    return { ok: true };
  });

  ipcMain.handle("mediary:mpv-play", async (_event, input: MpvLaunchRequest) => {
    if (isQuitting) {
      return { ok: false, error: "应用正在退出" };
    }
    if (!input || typeof input.url !== "string" || !isAllowedMpvMediaUrl(input.url)) {
      return { ok: false, error: "播放地址无效，仅支持 http/https 媒体流。" };
    }
    const binary = resolveMpvBinary({ resourcesPath: process.resourcesPath });
    if (!binary) {
      return {
        ok: false,
        error: `未检测到本机 mpv 播放器。${getMpvInstallHint(process.platform)}`,
      };
    }

    const reqSeq = ++playRequestSeq;
    const safeSubtitles = sanitizeSubtitleRefs(input.subtitles);
    const prefetched = await prefetchSubtitlesForMpv(safeSubtitles);
    const cleanupSubs = () => {
      if (prefetched.tempDir) {
        try {
          rmSync(prefetched.tempDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup errors
        }
      }
    };

    // Fence against superseded rapid clicks or app quit during subtitle prefetch!
    if (reqSeq !== playRequestSeq || isQuitting) {
      cleanupSubs();
      return { ok: false, error: isQuitting ? "应用正在退出" : "已切换至新的播放任务" };
    }

    const safeHeaders = filterAllowedMpvHeaders(input.headers);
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
      ...(typeof input.embyItemId === "string" ? { embyItemId: input.embyItemId.slice(0, 128) } : {}),
      ...(tmdbId !== undefined ? { tmdbId } : {}),
      ...(isAllowedMediaType(input.mediaType) ? { mediaType: input.mediaType } : {}),
      ...(seasonNumber !== undefined ? { seasonNumber } : {}),
      ...(episodeNumber !== undefined ? { episodeNumber } : {}),
    };

    const sanitizedQueue = sanitizeQueueTracks(input.queue);
    let queueCursor = 0;

    return mpvManager.launch(launchRequest, {
      binaryPath: binary,
      resourcesPath: process.resourcesPath,
      userAgent: `MediaryDesktop/${app.getVersion()}`,
      onCleanup: cleanupSubs,
      resolveNextTrack: async () => {
        if (isQuitting || reqSeq !== playRequestSeq || queueCursor >= sanitizedQueue.length) {
          return null;
        }
        const nextItem = sanitizedQueue[queueCursor++];
        if (!nextItem) return null;
        const nextPrefetched = await prefetchSubtitlesForMpv(nextItem.subtitles);
        const cleanupNextSubs = () => {
          if (nextPrefetched.tempDir) {
            try {
              rmSync(nextPrefetched.tempDir, { recursive: true, force: true });
            } catch {
              // ignore cleanup errors
            }
          }
        };
        if (isQuitting || reqSeq !== playRequestSeq) {
          cleanupNextSubs();
          return null;
        }
        return {
          track: {
            ...nextItem,
            ...(nextPrefetched.files.length > 0 ? { localSubtitles: nextPrefetched.files } : {}),
          },
          onCleanup: cleanupNextSubs,
        };
      },
      onEvent: (ev) => {
        sendMpvEventToRenderer(ev);
      },
      onProgress: async (ev) => {
        const activeTmdbId = ev.track?.tmdbId ?? launchRequest.tmdbId;
        const activeMediaType = ev.track?.mediaType ?? launchRequest.mediaType;
        if (!isLoopbackBaseUrl(serverBaseUrl) || !activeTmdbId || !activeMediaType) {
          return;
        }
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (serverAgentToken) {
          headers["Authorization"] = `Bearer ${serverAgentToken}`;
        }
        // CRITICAL:
        //  1. Omit `played` unless `ev.played === true` (protects sticky `played: true`).
        //  2. Send `event: "ended"` ONLY when `ev.played === true`, else `"close"` on non-EOF exit
        //     (so server never misinterprets an early close as finished!) + `clientTimestampMs` for reorder guard.
        const payload: Record<string, unknown> = {
          tmdbId: activeTmdbId,
          mediaType: activeMediaType,
          seasonNumber: ev.track?.seasonNumber ?? launchRequest.seasonNumber ?? 1,
          episodeNumber: ev.track?.episodeNumber ?? launchRequest.episodeNumber ?? 1,
          positionSeconds: ev.positionSeconds,
          durationSeconds: ev.durationSeconds,
          event: ev.ended ? (ev.played ? "ended" : "close") : "timeupdate",
          clientTimestampMs: Date.now(),
        };
        if (ev.played) {
          payload.played = true;
        }
        try {
          await net.fetch(`${serverBaseUrl}api/playback/progress`, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            redirect: "manual",
            signal: AbortSignal.timeout(3_500),
          });
        } catch {
          // Best-effort sync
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
  serverProc = spawn(process.execPath, [entry], {
    // The standalone server reads BUILD_COMMIT relative to its own folder; Next's server.js also chdirs there, this just does not depend on it.
    cwd: path.dirname(entry),
    env: {
      ...buildServerEnv({ port, sqlitePath, baseEnv: process.env }),
      MEDIA_TRACK_AGENT_TOKEN: agentToken,
    },
    stdio: "inherit",
  });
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
    // 显示用中文主名;技术标识(appId / productName)保持英文不变 —— 改那些会让
    // 系统认成另一个应用,老用户升级时装出两份、数据还不通。
    title: "巡影 · Mediary Scout",
    show: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const serverOrigin = new URL(url).origin;
  // Links out of the app (GitHub, 请作者喝杯咖啡, installer downloads) open in the system
  // browser; Electron would otherwise open them in a new app window.
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    const kind = linkTarget(target, serverOrigin);
    if (kind === "external") void shell.openExternal(target).catch(() => undefined);
    return kind === "app" ? { action: "allow" } : { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event) => {
    const kind = linkTarget(event.url, serverOrigin);
    // Only the app's own server may navigate this window. file:, javascript:, data:
    // and other schemes are dropped; http(s) elsewhere opens in the system browser.
    if (kind === "app") return;
    event.preventDefault();
    if (kind === "external") void shell.openExternal(event.url).catch(() => undefined);
  });
  mainWindow.on("close", (event) => {
    const decision = onWindowClose({ isQuitting });
    if (decision.preventDefault) event.preventDefault();
    if (decision.hideWindow) mainWindow?.hide();
  });
  void mainWindow.loadURL(url);
}

// A 22×22 monochrome "play" glyph as a macOS template image (black + alpha; the OS
// recolors it for light/dark menu bars). Embedded as a data URL so the tray is VISIBLE
// with no external asset / packaging step — close-to-tray is the primary lifecycle, so
// an invisible icon would make the app inoperable.
const TRAY_ICON_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABYAAAAWCAYAAADEtGw7AAAAN0lEQVR42mNgGAUDCf7T0uD/tDSY6hb8x4FpZvB/WhpMkQX/aWX4gBo8NCJv8GeQoVMIjQLqAABeq02ztviApQAAAABJRU5ErkJggg==";

function createTray(): void {
  const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
  icon.setTemplateImage(true); // macOS: auto-recolor for the menu bar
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
    update: offeredUpdate ? { tag: offeredUpdate.tag } : null,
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
    if (offeredUpdate) void shell.openExternal(offeredUpdate.pageUrl).catch(() => undefined);
  } else if (id === "openAtLogin") {
    const next = !app.getLoginItemSettings().openAtLogin;
    app.setLoginItemSettings({ openAtLogin: next });
    refreshTray();
  } else if (id === "quit") {
    isQuitting = true;
    app.quit();
  }
}

/** Packaged builds only: a dev build reports the repo's placeholder version. */
function startUpdateChecks(): void {
  if (!app.isPackaged) return;
  setTimeout(() => void checkForUpdate(), FIRST_UPDATE_CHECK_DELAY_MS);
  // Hourly against the wall clock: a laptop that slept through the day still checks when it wakes.
  setInterval(() => {
    if (shouldCheckForUpdate({ now: Date.now(), lastCheckedAt: lastUpdateCheckAt })) void checkForUpdate();
  }, UPDATE_TICK_MS);
}

async function checkForUpdate(): Promise<void> {
  try {
    // Electron's network stack: follows the system proxy settings, unlike Node's fetch.
    const response = await net.fetch(RELEASES_LATEST_URL, {
      headers: { accept: "application/vnd.github+json", "user-agent": `mediary-scout-desktop/${app.getVersion()}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      console.log(`[update] check failed: HTTP ${response.status}`);
      return;
    }
    const latest = parseLatestRelease(await response.json());
    if (latest === null) {
      // Keep the tray offer; a hiccup or a half-uploaded release is not a reason to forget it.
      console.log("[update] latest release is not complete yet; will retry");
      return;
    }
    lastUpdateCheckAt = Date.now();
    const notice = decideUpdateNotice({ latest, currentVersion: app.getVersion(), notifiedTag: readNotifiedTag() });
    offeredUpdate = notice.offer;
    refreshTray();
    console.log(`[update] ${notice.offer ? `offering ${notice.offer.tag}` : `up to date (${app.getVersion()})`}`);
    if (notice.notify && notice.offer) showUpdateNotification(notice.offer);
  } catch (error) {
    // Offline or rate-limited: the hourly tick tries again.
    console.log(`[update] check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function showUpdateNotification(update: LatestRelease): void {
  if (!Notification.isSupported()) return;
  updateNotification = new Notification({ title: "巡影有新版本", body: `${update.tag} 已发布，点这里查看和下载。` });
  updateNotification.on("click", () => void shell.openExternal(update.pageUrl).catch(() => undefined));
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
