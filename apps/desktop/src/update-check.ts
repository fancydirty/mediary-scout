import { appVersionFromTag, isNewerAppVersion } from "./release-version";
import { DESKTOP_MANIFEST_URL, officialInstaller, UPDATES_ORIGIN } from "./release-distribution";

export const RELEASES_REPO = "fancydirty/mediary-scout";
export const RELEASES_LATEST_URL = `https://api.github.com/repos/${RELEASES_REPO}/releases/latest`;
export const PUBLIC_RELEASE_NOTES_PAGE = `https://github.com/${RELEASES_REPO}/tree/main/release-notes`;
/** Wall-clock time between successful checks. */
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface ReleaseAsset {
  name: string;
  url: string;
  size: number | null;
  sha256?: string;
}

export interface LatestRelease {
  tag: string;
  version: string;
  /** The release on GitHub: what changed, and both installers. */
  pageUrl: string;
  dmgAsset: ReleaseAsset;
  exeAsset: ReleaseAsset;
  checksums?: ReleaseAsset;
}

/** Renderer-facing state. Paths, executables and signing data never cross IPC. */
export interface DesktopUpdateState {
  status: "idle" | "checking" | "latest" | "error" | "downloading" | "verifying" | "manual" | "ready" | "applying";
  canRestartToUpdate: boolean;
  currentVersion?: string;
  tag?: string;
  download?: { file: "dmg" | "exe" | null; url: string };
  percent?: number;
  reason?: "preference" | "unsigned" | "location" | "download" | "verification" | "install";
}

export interface DesktopUpdateBridge {
  supportsVerifiedUpdates: boolean;
  getDesktopUpdateState(): Promise<DesktopUpdateState>;
  checkDesktopUpdate(): Promise<DesktopUpdateState>;
  applyDesktopUpdate(): Promise<DesktopUpdateState>;
  onDesktopUpdateState(cb: (state: DesktopUpdateState) => void): () => void;
}

/** Never accept an R2 URL in GitHub metadata or vice versa. */
const DOWNLOAD_PREFIX = `https://github.com/${RELEASES_REPO}/releases/download/`;

export const MAX_INSTALLER_BYTES = 1024 ** 3;
const R2_MANIFEST_TIMEOUT_MS = 8_000;
export type R2Manifest = Record<string, unknown>;

/** Bound decoded bytes even when Content-Length is absent or the response is compressed. */
export async function readR2Manifest(request: (url: string, init: RequestInit) => Promise<Response>): Promise<R2Manifest | null> {
  const res = await request(DESKTOP_MANIFEST_URL, { credentials: "omit", cache: "no-store", redirect: "error",
    headers: { accept: "application/json" }, signal: AbortSignal.timeout(R2_MANIFEST_TIMEOUT_MS) });
  if (res.status !== 200 || res.redirected || (res.url && res.url !== DESKTOP_MANIFEST_URL) || !res.body) {
    await res.body?.cancel();
    return null;
  }
  const bytes = new Uint8Array(16 * 1024 - 1);
  let size = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) return null;
      bytes.set(value, size);
      size += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
  return data && typeof data === "object" && !Array.isArray(data) ? data as R2Manifest : null;
}

export function isR2ReleaseAsset(tag: string, asset: ReleaseAsset) {
  const { name, url, size, sha256 } = asset;
  const version = appVersionFromTag(tag);
  if (!version || !/^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,175}\.(?:dmg|exe)$/.test(name) ||
      !officialInstaller(url) || !Number.isSafeInteger(size) || !size || size < 0 || size > MAX_INSTALLER_BYTES ||
      typeof sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(sha256)) return false;
  return ["desktop", "releases/" + tag, "releases/" + version].some(dir =>
    url === UPDATES_ORIGIN + "/" + dir + "/" + encodeURIComponent(name));
}

function r2Asset(value: unknown, tag: string, extension: string): ReleaseAsset | null {
  if (!value || typeof value !== "object") return null;
  const asset = value as ReleaseAsset;
  if (typeof asset.name !== "string" || !asset.name.endsWith(extension) || !isR2ReleaseAsset(tag, asset)) return null;
  return { name: asset.name, url: asset.url, size: asset.size, sha256: asset.sha256!.toLowerCase() };
}

export function parseR2Release(data: R2Manifest | null) {
  if (!data) return null;
  const { tag, version, date, commit, notes } = data;
  if (typeof tag !== "string" || tag.length > 32 || typeof version !== "string" || version !== appVersionFromTag(tag) ||
      !version.split(".").every(part => Number.isSafeInteger(Number(part))) || date !== tag.slice(1, 11).replaceAll(".", "-") ||
      typeof commit !== "string" || !/^[a-f0-9]{40}$/i.test(commit) || data.draft || data.prerelease) return null;
  if (typeof notes !== "string" && (!Array.isArray(notes) ||
      !notes.every(note => note && ["add", "improve", "fix"].includes(note.kind) && typeof note.text === "string"))) return null;
  const dmgAsset = r2Asset(data.dmgAsset, tag, ".dmg");
  const exeAsset = r2Asset(data.exeAsset, tag, ".exe");
  if (!dmgAsset || !exeAsset) return null;
  return { tag, version, date, commit: commit.toLowerCase(), notes, dmgAsset, exeAsset,
    pageUrl: `https://github.com/${RELEASES_REPO}/releases/tag/${tag}` };
}

/** GitHub's releases/latest body → the release, or null when it is not a date release (v1.4.1)
 *  or it does not yet include both a .dmg and an .exe from this repo. The release is created
 *  before the assets finish uploading. The page URL is built from the checked tag, never taken
 *  from the response. */
export function parseLatestRelease(body: unknown): LatestRelease | null {
  if (!body || typeof body !== "object") return null;
  const data = body as { tag_name?: unknown; assets?: unknown; draft?: unknown; prerelease?: unknown };
  const tag = data.tag_name;
  if (typeof tag !== "string" || tag.length > 32 || data.draft || data.prerelease || !Array.isArray(data.assets)) return null;
  const version = appVersionFromTag(tag);
  if (!version || !version.split(".").every(n => Number.isSafeInteger(Number(n)))) return null;
  const assets: ReleaseAsset[] = [];
  for (const entry of data.assets) {
    const name = entry?.name;
    if (typeof name !== "string" || !(name.endsWith(".dmg") || name.endsWith(".exe") || name === "SHA256SUMS.txt")) continue;
    if (!isReleaseAsset(tag, name, entry.browser_download_url) || (entry.state && entry.state !== "uploaded")) return null;
    const size = entry.size ?? null;
    if (size !== null && (!Number.isSafeInteger(size) || size <= 0)) return null;
    const digest = entry.digest;
    if (digest !== null && digest !== undefined && (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/i.test(digest))) return null;
    assets.push({ name, url: entry.browser_download_url, size, ...(digest && { sha256: digest.slice(7).toLowerCase() }) });
  }
  const dmg = assets.filter(asset => asset.name.endsWith(".dmg"));
  const exe = assets.filter(asset => asset.name.endsWith(".exe"));
  const checksums = assets.filter(asset => asset.name === "SHA256SUMS.txt");
  if (dmg.length !== 1 || exe.length !== 1 || checksums.length > 1) return null;
  return { tag, version, pageUrl: `https://github.com/${RELEASES_REPO}/releases/tag/${tag}`,
    dmgAsset: dmg[0]!, exeAsset: exe[0]!, ...(checksums[0] && { checksums: checksums[0] }) };
}

export function isReleaseAsset(tag: string, name: string, url: string) {
  return !!appVersionFromTag(tag) && /^[A-Za-z0-9][A-Za-z0-9._ -]{0,179}$/.test(name) &&
    url === DOWNLOAD_PREFIX + tag + "/" + encodeURIComponent(name);
}

/** Offer only a newer release, and notify once per release. */
export function decideUpdateNotice(input: {
  latest: LatestRelease | null;
  currentVersion: string;
  notifiedTag: string | null;
}): { offer: LatestRelease | null; notify: boolean } {
  const offer = input.latest && isNewerAppVersion(input.latest.version, input.currentVersion) ? input.latest : null;
  return { offer, notify: offer !== null && offer.tag !== input.notifiedTag };
}

/** Due when never checked, a day has passed, or the clock went backwards. */
export function shouldCheckForUpdate(input: { now: number; lastCheckedAt: number | null }): boolean {
  if (input.lastCheckedAt === null) return true;
  return input.now < input.lastCheckedAt || input.now - input.lastCheckedAt >= UPDATE_CHECK_INTERVAL_MS;
}
