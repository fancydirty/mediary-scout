import { readLocalDevicePreferences } from "./device-preferences.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, createWriteStream, lstatSync, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { APP_ID } from "./app-identity.js";
import { appVersionFromTag, isNewerAppVersion } from "./release-version.js";
import {
  isReleaseAsset, isR2ReleaseAsset, MAX_INSTALLER_BYTES, parseLatestRelease, parseR2Release, readR2Manifest, RELEASES_LATEST_URL,
  type DesktopUpdateState, type LatestRelease, type ReleaseAsset,
} from "./update-check.js";

const APP_NAME = "Mediary Scout.app";
const CDN_HOSTS = new Set(["release-assets.githubusercontent.com", "objects.githubusercontent.com", "github-releases.githubusercontent.com"]);
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Run = (executable: string, args: string[], signal?: AbortSignal) => Promise<{ stdout: string; stderr: string }>;
const runMac: Run = (file, args, signal) =>
  promisify(execFile)(file, args, { timeout: 120_000, maxBuffer: 2 * 1024 ** 2, ...(signal ? { signal } : {}) });
interface UpdateRuntime {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  execPath: string;
  userData: string;
  currentVersion: string;
  fetch: Fetch;
  run?: Run;
}
export interface PreparedUpdate {
  tag: string;
  version: string;
  targetApp: string;
  stagedApp: string;
  requirement: string;
  assetSha256?: string;
  assetSize?: number | null;
  download?: NonNullable<DesktopUpdateState["download"]>;
  fromR2?: boolean;
}

class UpdateFailure extends Error {
  constructor(readonly reason: "download" | "verification", message: string) {
    super(message);
  }
}

function requireUpdate(condition: unknown, message: string, reason: "download" | "verification" = "verification"): asserts condition {
  if (!condition) throw new UpdateFailure(reason, message);
}

export function platformDownload(
  platform: NodeJS.Platform,
  release: LatestRelease,
): NonNullable<DesktopUpdateState["download"]> {
  switch (platform) {
    case "darwin":
      return { file: "dmg", url: release.dmgAsset.url };
    case "win32":
      return { file: "exe", url: release.exeAsset.url };
    default:
      return { file: null, url: release.pageUrl };
  }
}

function allowedCdn(url: string) {
  const u = new URL(url);
  return u.protocol === "https:" && !u.username && !u.password && !u.port && CDN_HOSTS.has(u.hostname);
}

async function fetchAsset(runtime: UpdateRuntime, tag: string, asset: ReleaseAsset, max: number) {
  const r2 = isR2ReleaseAsset(tag, asset);
  requireUpdate((r2 || isReleaseAsset(tag, asset.name, asset.url)) && (asset.size ?? 0) <= max, "Invalid release asset");
  const options: RequestInit = { credentials: "omit", cache: "no-store", redirect: "manual",
    signal: AbortSignal.timeout(max === MAX_INSTALLER_BYTES ? 15 * 60_000 : 15_000) };
  let response = await runtime.fetch(asset.url, options);
  // GitHub release downloads use a short-lived redirect to the asset CDN.
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel();
    const location = response.headers.get("location");
    requireUpdate(!r2 && location && allowedCdn(location), "Untrusted release redirect");
    response = await runtime.fetch(location, { ...options, redirect: "error" });
  }
  const trustedUrl = r2 ? !response.redirected && (!response.url || response.url === asset.url)
    : !response.url || response.url === asset.url || allowedCdn(response.url);
  if (response.status !== 200 || !response.body || !trustedUrl) {
    await response.body?.cancel();
    throw new UpdateFailure(trustedUrl ? "download" : "verification", trustedUrl ? "Release asset unavailable" : "Untrusted release redirect");
  }
  return response;
}

async function* chunks(response: Response, max: number, asset?: ReleaseAsset, progress?: (n: number) => void) {
  requireUpdate(response.body, "Empty response");
  const reader = response.body.getReader();
  const hash = createHash("sha256");
  const header = response.headers.has("content-encoding") ? null : response.headers.get("content-length");
  const expected = asset?.size ?? (header === null ? null : Number(header));
  let total = 0, percent = -1;
  try {
    if (expected !== null) requireUpdate(Number.isSafeInteger(expected) && expected > 0 && expected <= max &&
      (!asset || header === null || Number(header) === expected), "Invalid release size");
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      requireUpdate(total <= (expected ?? max), "Release download exceeds size limit");
      hash.update(value);
      if (expected && progress && Math.floor(total / expected * 100) !== percent) {
        percent = Math.floor(total / expected * 100);
        progress(percent);
      }
      yield value;
    }
    requireUpdate(total > 0 && (expected === null || total === expected), "Incomplete release download", "download");
    if (asset?.sha256) requireUpdate(hash.digest("hex") === asset.sha256, "SHA-256 mismatch");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function textBody(response: Response, max: number, asset?: ReleaseAsset) {
  const parts: Uint8Array[] = [];
  for await (const part of chunks(response, max, asset)) parts.push(part);
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
}

async function dmgWithChecksum(runtime: UpdateRuntime, release: LatestRelease) {
  const { tag, dmgAsset: dmg, checksums } = release;
  if (dmg.sha256 || !checksums) return dmg;
  const max = 64 * 1024;
  const manifest = await textBody(await fetchAsset(runtime, tag, checksums, max), max, checksums);
  const digests = manifest.split(/\r?\n/).map(line => /^([a-f0-9]{64}) [ *](.+)$/i.exec(line))
    .filter(match => match?.[2] === dmg.name);
  requireUpdate(digests.length === 1, "Missing or ambiguous release checksum");
  return { ...dmg, sha256: digests[0]![1]!.toLowerCase() };
}

export function writableApp(execPath: string): string | null {
  const app = path.resolve(path.dirname(execPath), "../..");
  if (!path.isAbsolute(execPath) || !app.endsWith(".app") || path.dirname(execPath) !== path.join(app, "Contents", "MacOS")) return null;
  try {
    if (!lstatSync(app).isDirectory()) return null;
    const real = realpathSync(app);
    if ([app, real].some(p => /^\/Volumes\//i.test(p) || /\/AppTranslocation\//i.test(p))) return null;
    accessSync(real, constants.W_OK);
    accessSync(path.dirname(real), constants.W_OK);
    return real;
  } catch { return null; }
}

async function signingTeam(run: Run, app: string, signal?: AbortSignal) {
  const { stderr } = await run("/usr/bin/codesign", ["-dv", "--verbose=4", app], signal);
  const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(stderr)?.[1];
  requireUpdate(team && /^Authority=Developer ID Application: .+$/m.test(stderr) &&
    /^Identifier=(.+)$/m.exec(stderr)?.[1] === APP_ID, "Missing Developer ID identity");
  return team;
}

async function verifyBundle(runtime: UpdateRuntime, targetApp: string, stagedApp: string, version: string, signal?: AbortSignal) {
  const run = runtime.run ?? runMac;
  requireUpdate(runtime.platform === "darwin" && runtime.isPackaged && writableApp(runtime.execPath) === targetApp &&
    isNewerAppVersion(version, runtime.currentVersion), "Cannot replace running app");
  const plist = path.join(stagedApp, "Contents", "Info.plist");
  requireUpdate((await lstat(stagedApp)).isDirectory() && (await lstat(plist)).isFile() &&
    (await stat(targetApp)).dev === (await stat(stagedApp)).dev, "Invalid staging location");
  const field = async (key: string) => (await run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist], signal)).stdout.trim();
  requireUpdate(await field("CFBundleIdentifier") === APP_ID && await field("CFBundleShortVersionString") === version,
    "Unexpected bundle identity or version");
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", stagedApp], signal);
  const team = await signingTeam(run, targetApp, signal);
  requireUpdate(await signingTeam(run, stagedApp, signal) === team, "Developer ID team changed");
  // Verify the Apple anchor and Developer ID Application certificate on the
  // outer code only. Nested signed helpers may have different identifiers.
  const requirement = `-R=anchor apple generic and identifier "${APP_ID}" and certificate leaf[subject.OU] = "${team}" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists`;
  for (const app of [targetApp, stagedApp]) await run("/usr/bin/codesign", ["--verify", "--strict", requirement, app], signal);
  await run("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=2", stagedApp], signal);
  return requirement;
}

async function extractBundle(run: Run, dmgPath: string, stagedApp: string, signal?: AbortSignal) {
  // Keep a mount outside the recursively cleaned staging directory, including
  // when an interrupted attach or a busy filesystem prevents detachment.
  const mount = await mkdtemp(path.join(tmpdir(), "mediary-dmg-"));
  try {
    await run("/usr/bin/hdiutil", ["attach", "-nobrowse", "-readonly", "-noverify", "-noautoopen", "-mountpoint", mount, dmgPath], signal);
    requireUpdate(!signal?.aborted, "Update cancelled", "download");
    const source = path.join(mount, APP_NAME);
    requireUpdate((await lstat(source)).isDirectory(), "Invalid application in disk image");
    await run("/usr/bin/ditto", [source, stagedApp], signal);
  } finally {
    // Do not pass the abort signal to detach: quitting mid-extract must still unmount the DMG.
    try {
      await run("/usr/bin/hdiutil", ["detach", mount]).catch(async () => {
        await delay(300);
        await run("/usr/bin/hdiutil", ["detach", "-force", mount]);
      });
    } finally {
      await rmdir(mount).catch(() => {});
    }
  }
}

async function privateDir(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  requireUpdate(info.isDirectory() && info.uid === process.getuid?.(), "Unsafe update directory");
  await chmod(dir, 0o700);
}

export async function removeStage(stage: string) {
  // Electron's virtual fs descends into app.asar as if it were a directory.
  const remove: typeof rm = process.versions.electron ? require("original-fs").promises.rm : rm;
  await remove(stage, { recursive: true, force: true });
}

async function stageExists(stagedApp: string): Promise<boolean> {
  try {
    return (await lstat(stagedApp)).isDirectory() &&
      (await lstat(path.join(stagedApp, "Contents", "Info.plist"))).isFile();
  } catch {
    return false;
  }
}

async function prepare(runtime: UpdateRuntime, release: LatestRelease, targetApp: string,
  progress: (percent: number) => void, verifying: () => void, signal?: AbortSignal): Promise<PreparedUpdate> {
  const { tag, version } = release;
  const root = path.join(runtime.userData, ".desktop-updates");
  const stage = path.join(root, tag);
  const stagedApp = path.join(stage, APP_NAME);
  const run = runtime.run ?? runMac;
  requireUpdate(appVersionFromTag(tag) === version && isNewerAppVersion(version, runtime.currentVersion), "Invalid update version");
  await privateDir(root);
  // Single-instance lock + one in-flight check. Never merge a previous
  // partial ditto output into the app being verified.
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && appVersionFromTag(entry.name)) await removeStage(path.join(root, entry.name));
  }
  await privateDir(stage);
  let phase: "download" | "verification" = "download";
  try {
    const asset = await dmgWithChecksum(runtime, release);
    const file = path.join(stage, asset.name);
    const response = await fetchAsset(runtime, tag, asset, MAX_INSTALLER_BYTES);
    await pipeline(chunks(response, MAX_INSTALLER_BYTES, asset, progress),
      createWriteStream(file, { flags: "wx", mode: 0o600, flush: true }));
    requireUpdate(!signal?.aborted, "Update cancelled", "download");
    phase = "verification";
    verifying();
    // The R2 pipeline staples both the DMG and the app. Gatekeeper is available
    // on end-user Macs without installing the Xcode command-line tools.
    if (isR2ReleaseAsset(tag, asset)) {
      await run("/usr/sbin/spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", file], signal);
    }
    await extractBundle(run, file, stagedApp, signal);
    await rm(file);
    const requirement = await verifyBundle(runtime, targetApp, stagedApp, version, signal);
    await run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", stagedApp], signal);
    return { tag, version, targetApp, stagedApp, requirement,
      ...(asset.sha256 ? { assetSha256: asset.sha256 } : {}),
      assetSize: asset.size };
  } catch (error) {
    await removeStage(stage);
    if (error instanceof UpdateFailure) throw error;
    throw new UpdateFailure(phase, error instanceof Error ? error.message : String(error));
  }
}

/** One owner in the main process for the timer, tray and renderer. No IPC
 * caller supplies an asset, executable, version or destination. */
export class DesktopUpdater {
  private current: DesktopUpdateState;
  private pending: Promise<DesktopUpdateState> | undefined;
  private downloading?: AbortController | undefined;
  private prepared: PreparedUpdate | undefined;
  private readonly closing = new AbortController();
  constructor(private readonly runtime: UpdateRuntime,
    private readonly publish: (state: DesktopUpdateState) => void,
    private readonly checked: (release: LatestRelease | null) => void) {
    this.current = { status: "idle", canRestartToUpdate: false, currentVersion: runtime.currentVersion };
  }

  get state() { return this.current; }
  private set(state: DesktopUpdateState) {
    this.current = { ...state, currentVersion: this.runtime.currentVersion };
    this.publish(this.current);
    return this.current;
  }

  check(): Promise<DesktopUpdateState> {
    if (this.pending) return this.pending;
    if (this.closing.signal.aborted || !this.runtime.isPackaged || this.current.status === "applying") {
      return Promise.resolve(this.current);
    }
    this.pending = this.checkOnce().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  stopAutomaticDownload() {
    this.downloading?.abort();
  }

  async shutdown() {
    this.closing.abort();
    // In particular, let the mount's finally block detach before app.exit.
    await this.pending?.catch(() => {});
  }

  private manualPreference(
    info: { tag: string; download: NonNullable<DesktopUpdateState["download"]>; canRestartToUpdate: boolean },
    release: LatestRelease,
  ) {
    const state = this.set({ ...info, status: "manual", reason: "preference" });
    this.checked(release);
    return state;
  }

  private async checkOnce() {
    const closing = this.closing.signal;
    const previous = this.prepared;
    const r: UpdateRuntime = { ...this.runtime, fetch: (url, init) =>
      this.runtime.fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, closing]) : closing }) };
    this.set({ status: "checking", canRestartToUpdate: false });
    // Fallback is confined to metadata. A failed asset hash/signature must
    // never turn into another download from a different release.
    let fromFallback = false;
    let release: LatestRelease | null = await readR2Manifest(r.fetch).then(parseR2Release).catch(() => null);
    if (closing.aborted) return this.current;
    if (!release) try {
      fromFallback = true;
      const response = await r.fetch(RELEASES_LATEST_URL, { signal: AbortSignal.timeout(10_000), credentials: "omit",
        cache: "no-store", redirect: "error", headers: { accept: "application/vnd.github+json",
          "user-agent": "mediary-scout-desktop/" + r.currentVersion } });
      requireUpdate(response.ok, "Release check failed", "download");
      release = parseLatestRelease(JSON.parse(await textBody(response, 2 * 1024 ** 2)));
      requireUpdate(release, "Incomplete release", "download");
    } catch {
      return this.set({ status: "error", canRestartToUpdate: false });
    }
    if (
      fromFallback &&
      previous?.fromR2 &&
      isNewerAppVersion(previous.version, r.currentVersion) &&
      isNewerAppVersion(previous.version, release.version) &&
      await stageExists(previous.stagedApp)
    ) {
      return this.set({
        tag: previous.tag,
        ...(previous.download ? { download: previous.download } : {}),
        status: "ready",
        canRestartToUpdate: true,
      });
    }
    if (!isNewerAppVersion(release.version, r.currentVersion)) {
      if (previous) {
        this.prepared = undefined;
        await removeStage(path.dirname(previous.stagedApp)).catch(() => {});
      }
      this.checked(null);
      return this.set({ status: "latest", canRestartToUpdate: false });
    }
    const download = platformDownload(r.platform, release);
    const info = { tag: release.tag, download, canRestartToUpdate: false };
    const target = r.platform === "darwin" && writableApp(r.execPath);
    if (!target) {
      if (previous) {
        this.prepared = undefined;
        await removeStage(path.dirname(previous.stagedApp)).catch(() => {});
      }
      const state = this.set({ ...info, status: "manual", reason: r.platform === "win32" ? "unsigned" : "location" });
      this.checked(release);
      return state;
    }
    // Both the timer and a manual check may read release metadata. When
    // opted out, neither may request checksums or a DMG, including after restart.
    let automatic = false;
    try { automatic = readLocalDevicePreferences(path.join(r.userData, "device-preferences.json")).autoDownloadUpdates; }
    catch { /* An unreadable opt-out must never start a background download. */ }
    if (!automatic) {
      if (previous && previous.tag !== release.tag) {
        this.prepared = undefined;
        await removeStage(path.dirname(previous.stagedApp)).catch(() => {});
      }
      return this.manualPreference(info, release);
    }
    const transfer = this.downloading = new AbortController();
    const signal = AbortSignal.any([closing, transfer.signal]);
    const transferRuntime: UpdateRuntime = { ...r, fetch: (url, init) => {
      signal.throwIfAborted();
      return r.fetch(url, { ...init, signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal });
    } };
    try {
      if (previous && release.tag === previous.tag && await stageExists(previous.stagedApp)) {
        // Never reuse a same-tag stage solely on matching size (or dual null); require a valid digest.
        const sizeMatches = previous.assetSize === release.dmgAsset.size;
        if (sizeMatches && previous.assetSha256) {
          let currentDigest = release.dmgAsset.sha256;
          if (!currentDigest && release.checksums) {
            try {
              currentDigest = (await dmgWithChecksum(transferRuntime, release)).sha256;
            } catch (error) {
              if (closing.aborted) return this.current;
              if (transfer.signal.aborted) return this.manualPreference(info, release);
              if (error instanceof UpdateFailure && error.reason === "verification") {
                this.prepared = undefined;
                await removeStage(path.dirname(previous.stagedApp)).catch(() => {});
                const state = this.set({ tag: release.tag, canRestartToUpdate: false, status: "manual", reason: "verification" });
                this.checked(release);
                return state;
              }
              // Keep the already-verified stage on transient checksum manifest fetch errors
              // so the next check retries only the manifest instead of re-downloading the DMG.
              const state = this.set({ ...info, status: "manual", reason: "download" });
              this.checked(release);
              return state;
            }
            if (closing.aborted) return this.current;
            if (transfer.signal.aborted) return this.manualPreference(info, release);
          }
          if (currentDigest && previous.assetSha256 === currentDigest) {
            const state = this.set({ ...info, status: "ready", canRestartToUpdate: true });
            this.checked(release);
            return state;
          }
        }
      }
      if (previous) {
        this.prepared = undefined;
        await removeStage(path.dirname(previous.stagedApp)).catch(() => {});
      }
      this.set({ ...info, status: "downloading" });
      this.prepared = {
        ...await prepare(transferRuntime, release, target,
          percent => this.set({ ...info, status: "downloading", percent }),
          () => this.set({ ...info, status: "verifying" }),
          signal),
        download: info.download,
        fromR2: !fromFallback,
      };
      if (transfer.signal.aborted) {
        const stage = path.dirname(this.prepared.stagedApp);
        this.prepared = undefined;
        await removeStage(stage).catch(() => {});
        if (closing.aborted) return this.current;
        return this.manualPreference(info, release);
      }
    } catch (error) {
      if (closing.aborted) return this.current;
      if (transfer.signal.aborted) return this.manualPreference(info, release);
      const reason = error instanceof UpdateFailure ? error.reason : "verification";
      const state = reason === "verification"
        ? this.set({ tag: release.tag, canRestartToUpdate: false, status: "manual", reason })
        : this.set({ ...info, status: "manual", reason });
      this.checked(release);
      return state;
    } finally {
      this.downloading = undefined;
    }
    const state = this.set({ ...info, status: "ready", canRestartToUpdate: true });
    this.checked(release);
    return state;
  }

  async apply(install: (update: PreparedUpdate) => Promise<void>) {
    const update = this.prepared;
    if (!update || this.current.status !== "ready" || !this.current.canRestartToUpdate) return this.current;
    this.prepared = undefined;
    this.set({ ...this.current, status: "applying", canRestartToUpdate: false });
    try {
      const requirement = await verifyBundle(this.runtime, update.targetApp, update.stagedApp, update.version);
      requireUpdate(requirement === update.requirement, "Changed publisher");
      await install(update);
      return this.current;
    } catch (err) {
      await removeStage(path.dirname(update.stagedApp)).catch(() => {});
      this.set({ ...this.current, status: "manual", reason: "install", canRestartToUpdate: false });
      throw err;
    }
  }
}
