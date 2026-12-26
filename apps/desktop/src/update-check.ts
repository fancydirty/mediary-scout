import { appVersionFromTag, isNewerAppVersion } from "./release-version.js";

export const RELEASES_REPO = "fancydirty/mediary-scout";
export const RELEASES_LATEST_URL = `https://api.github.com/repos/${RELEASES_REPO}/releases/latest`;
export const PUBLIC_RELEASES_LATEST_PAGE = `https://github.com/${RELEASES_REPO}/releases/latest`;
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

/** Installers are only trusted from this repo's own release downloads. */
const DOWNLOAD_PREFIX = `https://github.com/${RELEASES_REPO}/releases/download/`;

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
