import { compareReleaseTags, parseReleaseNotes, parseReleaseTag, RELEASES_REPO as REPO, type ReleaseNote } from "./release-version";
import { CLIENT_INSTALLERS, INSTALLER_SUFFIX, officialInstaller, UPDATES_ORIGIN } from "../../desktop/src/release-distribution";
import { parseLatestRelease, parseR2Release, readR2Manifest, RELEASES_LATEST_URL, type LatestRelease } from "../../desktop/src/update-check";
import { normalizeCommit } from "./deployment-update";
import { normalizeEmbyOrigin } from "./emby-endpoints";

/** Every `v…` tag in one response (the tags list API pages at 30, which would lose the
 *  running release once 30 newer ones exist). Old semver tags come back too and are
 *  dropped by parseReleaseTag. Release tags must be lightweight: an annotated tag's
 *  ref points at a tag object, not a commit. */
const TAGS_URL = `https://api.github.com/repos/${REPO}/git/matching-refs/tags/v`;
const OK_TTL_MS = 60 * 60 * 1000;
const FAIL_TTL_MS = 5 * 60 * 1000;
/** Notes fetched for the newest N releases only (the tab shows 3, "更早" expands to 10). */
const NOTES_LIMIT = 10;
export interface ReleaseEntry {
  tag: string;
  date: string;
  commit: string;
  notes: ReleaseNote[];
  /** Desktop installers may ship to R2 before a matching public Git tag exists. */
  desktopOnly?: true;
}

/** The newest Release that already has both installers: what desktop users can download. */
export interface DesktopRelease {
  tag: string;
  pageUrl: string;
  dmgUrl: string | null;
  exeUrl: string | null;
}

export type ClientDownloads = typeof CLIENT_INSTALLERS;
type R2Index = { release: ReturnType<typeof parseR2Release>; links: Partial<ClientDownloads> };

let cache: { at: number; ttl: number; feed: ReleaseEntry[] } | null = null;
let latestCache: { at: number; release: LatestRelease | null } | null = null;
let r2Cache: { at: number; index: R2Index } | null = null;
let r2InFlight: Promise<R2Index> | null = null;
const relationCache = new Map<string, { at: number; relation: CommitRelation | null }>();
/** The fetch under way, shared by every caller that arrives meanwhile: the settings badge
 *  polls every 8 s per open tab, and a cold feed is up to 11 GitHub requests. */
let feedInFlight: Promise<ReleaseEntry[]> | null = null;
let latestInFlight: Promise<LatestRelease | null> | null = null;
const relationInFlight = new Map<string, Promise<CommitRelation | null>>();
/** Bumped by 「检查更新」: a fetch that started before it must not refill the cache. */
let generation = 0;

export function invalidateReleaseFeedCache(): void {
  generation += 1;
  cache = null;
  latestCache = null;
  r2Cache = null;
  r2InFlight = null;
  feedInFlight = null;
  latestInFlight = null;
  relationInFlight.clear();
  relationCache.clear();
}

/** Where `head` stands relative to `base` on GitHub. */
export type CommitRelation = "ahead" | "behind" | "identical" | "diverged";
const RELATIONS = new Set<CommitRelation>(["ahead", "behind", "identical", "diverged"]);

/** Null = unknown (offline, rate-limited, unknown commit). Callers must treat unknown as "don't offer an update". */
export async function fetchCommitRelation(
  base: string,
  head: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CommitRelation | null> {
  const key = `${base}...${head}`;
  const hit = relationCache.get(key);
  if (hit && Date.now() - hit.at < (hit.relation ? OK_TTL_MS : FAIL_TTL_MS)) return hit.relation;
  const running = relationInFlight.get(key);
  if (running) return running;
  const started = generation;
  const pending = loadCommitRelation(key, fetchImpl, started).finally(() => {
    if (relationInFlight.get(key) === pending) relationInFlight.delete(key);
  });
  relationInFlight.set(key, pending);
  return pending;
}

async function loadCommitRelation(key: string, fetchImpl: typeof fetch, started: number): Promise<CommitRelation | null> {
  let relation: CommitRelation | null = null;
  try {
    const raw = await getText(fetchImpl, `https://api.github.com/repos/${REPO}/compare/${key}`);
    const status = raw ? (JSON.parse(raw) as { status?: unknown }).status : null;
    relation = typeof status === "string" && RELATIONS.has(status as CommitRelation) ? (status as CommitRelation) : null;
  } catch {
    relation = null;
  }
  if (started === generation) relationCache.set(key, { at: Date.now(), relation });
  return relation;
}

async function getText(
  fetchImpl: typeof fetch,
  url: string,
  accept = "application/vnd.github+json",
): Promise<string | null> {
  const response = await fetchImpl(url, {
    headers: { "user-agent": "mediary-scout-update-check", accept },
    signal: AbortSignal.timeout(5000),
    cache: "no-store", credentials: "omit", redirect: "error",
  });
  return response.ok ? await response.text() : null;
}

/** Keep GitHub history and merge the latest verified desktop entry once, newest first. */
export async function fetchReleaseFeed(fetchImpl: typeof fetch = fetch): Promise<ReleaseEntry[]> {
  const [{ release }, history] = await Promise.all([r2Index(fetchImpl), githubHistory(fetchImpl)]);
  if (!release) return history;
  const { tag, date, commit } = release;
  const tagged = history.find(entry => entry.tag === tag && entry.commit === commit);
  if (!tagged && history.some(entry => entry.tag === tag)) return history;
  const notes = typeof release.notes === "string" ? parseReleaseNotes(release.notes) : release.notes;
  const entry: ReleaseEntry = { tag, date, commit, notes: notes.length ? notes : tagged?.notes ?? [],
    ...(!tagged && { desktopOnly: true }) };
  return [entry, ...history.filter(item => item.tag !== tag)].sort((a, b) => compareReleaseTags(b.tag, a.tag));
}

async function githubHistory(fetchImpl: typeof fetch): Promise<ReleaseEntry[]> {
  if (cache && Date.now() - cache.at < cache.ttl) return cache.feed;
  if (feedInFlight) return feedInFlight;
  const started = generation;
  const pending = loadReleaseFeed(fetchImpl, started).finally(() => {
    if (feedInFlight === pending) feedInFlight = null;
  });
  feedInFlight = pending;
  return pending;
}

async function loadReleaseFeed(fetchImpl: typeof fetch, started: number): Promise<ReleaseEntry[]> {
  let feed: ReleaseEntry[] = [];
  let ttl = FAIL_TTL_MS;
  try {
    const raw = await getText(fetchImpl, TAGS_URL);
    const list = raw ? (JSON.parse(raw) as Array<{ ref?: unknown; object?: { sha?: unknown; type?: unknown } }>) : [];
    const releases = list
      .map((item) => {
        const name = typeof item.ref === "string" ? item.ref.replace(/^refs\/tags\//, "") : "";
        const parsed = parseReleaseTag(name);
        const commit =
          item.object?.type === "commit" && typeof item.object.sha === "string" ? normalizeCommit(item.object.sha) : null;
        return parsed && commit ? { tag: parsed.tag, date: parsed.date, commit } : null;
      })
      .filter((item): item is { tag: string; date: string; commit: string } => item !== null)
      .sort((a, b) => compareReleaseTags(b.tag, a.tag));
    feed = await Promise.all(
      releases.map(async (release, index) => {
        if (index >= NOTES_LIMIT) return { ...release, notes: [] };
        const md = await getText(
          fetchImpl,
          `https://api.github.com/repos/${REPO}/contents/release-notes/${release.tag}.md?ref=${release.tag}`,
          "application/vnd.github.raw",
        ).catch(() => null);
        return { ...release, notes: md ? parseReleaseNotes(md) : [] };
      }),
    );
    if (raw) ttl = OK_TTL_MS;
  } catch {
    feed = [];
  }
  if (started === generation) cache = { at: Date.now(), ttl, feed };
  return feed;
}

/** The public links are independent of the executable metadata: a partial
 * upload never authorizes an update, and one bad link cannot hide other platforms. */
async function r2Index(fetchImpl: typeof fetch): Promise<R2Index> {
  if (r2Cache && Date.now() - r2Cache.at < 60_000) return r2Cache.index;
  if (r2InFlight) return r2InFlight;
  const started = generation;
  const pending = readR2Manifest(fetchImpl).catch(() => null).then(data => {
    const links: Partial<ClientDownloads> = {};
    const downloads = data?.downloads;
    if (downloads && typeof downloads === "object" && !Array.isArray(downloads)) {
      for (const platform of Object.keys(CLIENT_INSTALLERS) as (keyof ClientDownloads)[]) {
        const value = (downloads as Record<string, unknown>)[platform];
        if (officialInstaller(value, platform)) links[platform] = value;
      }
    }
    const index = { release: parseR2Release(data), links };
    if (started === generation) r2Cache = { at: Date.now(), index };
    return index;
  }).finally(() => {
    if (r2InFlight === pending) r2InFlight = null;
  });
  r2InFlight = pending;
  return pending;
}

async function githubLatest(fetchImpl: typeof fetch): Promise<LatestRelease | null> {
  if (latestCache && Date.now() - latestCache.at < (latestCache.release ? OK_TTL_MS : FAIL_TTL_MS)) return latestCache.release;
  if (latestInFlight) return latestInFlight;
  const started = generation;
  const pending = getText(fetchImpl, RELEASES_LATEST_URL)
    .then(raw => raw ? parseLatestRelease(JSON.parse(raw)) : null)
    .catch(() => null)
    .then(release => {
      if (started === generation) latestCache = { at: Date.now(), release };
      return release;
    }).finally(() => {
      if (latestInFlight === pending) latestInFlight = null;
    });
  latestInFlight = pending;
  return pending;
}

/** Updates require both official desktop installers. Mirrors are manual downloads only. */
export async function fetchLatestDesktopRelease(fetchImpl: typeof fetch = fetch): Promise<DesktopRelease | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const started = generation;
    const r2Release = (await r2Index(fetchImpl)).release;
    if (r2Release) {
      return { tag: r2Release.tag, pageUrl: r2Release.pageUrl, dmgUrl: r2Release.dmgAsset.url, exeUrl: r2Release.exeAsset.url };
    }
    if (started !== generation && attempt === 0) continue;
    const fallback = await githubLatest(fetchImpl);
    return fallback && { tag: fallback.tag, pageUrl: fallback.pageUrl, dmgUrl: fallback.dmgAsset.url, exeUrl: fallback.exeAsset.url };
  }
  return null;
}

function mirror(raw: string | undefined, platform: keyof ClientDownloads) {
  const text = raw?.trim();
  if (!text || text.length > 1500 || !/^https?:\/\//i.test(text)) return;
  try {
    const url = new URL(text);
    if (url.username || url.password || url.hash || !url.pathname.toLowerCase().endsWith(INSTALLER_SUFFIX[platform])) return;
    if (url.hostname === new URL(UPDATES_ORIGIN).hostname) return officialInstaller(text, platform) ? text : undefined;
    if (url.hostname === "github.com") {
      const binaryPath = /^\/[^/]+\/[^/]+\/releases\/(?:download\/[^/]+\/[^/]+|latest\/download\/[^/]+)$/.test(url.pathname) &&
        !url.pathname.includes("/..");
      if (!binaryPath) return;
    }
    const origin = /^https?:\/\/[^/?#]+/i.exec(text)?.[0];
    if (url.protocol === "https:" || normalizeEmbyOrigin(origin, "lan")) return url.href;
  } catch { /* Ignore an invalid override for this platform only. */ }
}

export async function fetchClientDownloads(fetchImpl: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env): Promise<ClientDownloads> {
  const macos = mirror(env.MEDIARY_DOWNLOAD_MACOS_URL, "macos");
  const windows = mirror(env.MEDIARY_DOWNLOAD_WINDOWS_URL, "windows");
  const android = mirror(env.MEDIARY_DOWNLOAD_ANDROID_URL, "android");
  const androidTv = mirror(env.MEDIARY_DOWNLOAD_ANDROID_TV_URL, "androidTv");
  if (macos && windows && android && androidTv) return { macos, windows, android, androidTv };
  const { links } = await r2Index(fetchImpl);
  return {
    macos: macos ?? links.macos ?? CLIENT_INSTALLERS.macos,
    windows: windows ?? links.windows ?? CLIENT_INSTALLERS.windows,
    android: android ?? links.android ?? CLIENT_INSTALLERS.android,
    androidTv: androidTv ?? links.androidTv ?? CLIENT_INSTALLERS.androidTv,
  };
}
