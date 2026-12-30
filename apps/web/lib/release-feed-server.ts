import { compareReleaseTags, parseReleaseNotes, parseReleaseTag, PUBLIC_RELEASES_LATEST_PAGE, RELEASES_REPO as REPO, type ReleaseNote } from "./release-version";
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
const LATEST_RELEASE_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
/** Installers are only trusted from this repo's own release downloads. */
const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`;

export interface ReleaseEntry {
  tag: string;
  date: string;
  commit: string;
  notes: ReleaseNote[];
}

/** The newest Release that already has both installers: what desktop users can download. */
export interface DesktopRelease {
  tag: string;
  pageUrl: string;
  dmgUrl: string | null;
  exeUrl: string | null;
}

export type ClientDownloads = Record<"macos" | "windows" | "android" | "androidTv", string>;
type ReleaseAssets = { tag: string; links: Partial<ClientDownloads> };

let cache: { at: number; ttl: number; feed: ReleaseEntry[] } | null = null;
let latestCache: { at: number; desktopAt: number; release: ReleaseAssets | null } | null = null;
const relationCache = new Map<string, { at: number; relation: CommitRelation | null }>();
/** The fetch under way, shared by every caller that arrives meanwhile: the settings badge
 *  polls every 8 s per open tab, and a cold feed is up to 11 GitHub requests. */
let feedInFlight: Promise<ReleaseEntry[]> | null = null;
let latestInFlight: Promise<ReleaseAssets | null> | null = null;
const relationInFlight = new Map<string, Promise<CommitRelation | null>>();
/** Bumped by 「检查更新」: a fetch that started before it must not refill the cache. */
let generation = 0;

export function invalidateReleaseFeedCache(): void {
  generation += 1;
  cache = null;
  latestCache = null;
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
    cache: "no-store",
  });
  return response.ok ? await response.text() : null;
}

/** Newest first. Failure-tolerant: an offline instance gets [] (and does not retry for 5 minutes). */
export async function fetchReleaseFeed(fetchImpl: typeof fetch = fetch): Promise<ReleaseEntry[]> {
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

/** One request for the update checker and the download sheet. A missing
 * upload is retried sooner, without losing the other installers. */
async function latestAssets(fetchImpl: typeof fetch, includeApks = false): Promise<ReleaseAssets | null> {
  const now = Date.now();
  if (latestCache) {
    const links = latestCache.release?.links;
    const hasDesktop = Boolean(links?.macos && links.windows);
    const complete = hasDesktop && (!includeApks || (links?.android && links.androidTv));
    const ttl = complete ? OK_TTL_MS : FAIL_TTL_MS;
    const baseAt = complete ? latestCache.desktopAt : latestCache.at;
    if (now - baseAt < ttl) return latestCache.release;
  }
  if (latestInFlight) return latestInFlight;
  const started = generation;
  const pending = getText(fetchImpl, LATEST_RELEASE_URL)
    .then(raw => raw ? releaseAssets(JSON.parse(raw)) : null)
    .catch(() => null)
    .then(release => {
      const finishedAt = Date.now();
      if (started === generation) {
        if (!release && latestCache?.release?.links.macos && latestCache.release.links.windows &&
            finishedAt - latestCache.desktopAt < OK_TTL_MS) {
          latestCache = { at: finishedAt, desktopAt: latestCache.desktopAt, release: latestCache.release };
          return latestCache.release;
        }
        const hasDesktop = Boolean(release?.links.macos && release.links.windows);
        latestCache = { at: finishedAt, desktopAt: hasDesktop ? finishedAt : 0, release };
      }
      return release;
    }).finally(() => {
      if (latestInFlight === pending) latestInFlight = null;
    });
  latestInFlight = pending;
  return pending;
}

function releaseAssets(body: unknown): ReleaseAssets | null {
  const data = body as { tag_name?: unknown; assets?: unknown; draft?: unknown; prerelease?: unknown } | null;
  const tag = data?.tag_name;
  if (typeof tag !== "string" || tag.length > 32 || !parseReleaseTag(tag) ||
      data?.draft || data?.prerelease || !Array.isArray(data?.assets)) return null;
  const links: Partial<ClientDownloads> = {};
  const seen = new Set<keyof ClientDownloads>();
  for (const asset of data.assets) {
    const name: unknown = asset?.name;
    if (typeof name !== "string") continue;
    let platform: keyof ClientDownloads;
    if (name.endsWith(".dmg")) platform = "macos";
    else if (name.endsWith(".exe")) platform = "windows";
    else if (/\.apk$/i.test(name) && /(?:^|[-_.])tv(?:[-_.]|\.apk$)/i.test(name)) platform = "androidTv";
    else if (/\.apk$/i.test(name) && /(?:^|[-_.])android(?:[-_.]|\.apk$)/i.test(name)) platform = "android";
    else continue;
    // Ambiguous assets must not select a different binary according to list order.
    if (seen.has(platform)) { delete links[platform]; continue; }
    seen.add(platform);
    if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,179}$/.test(name) ||
        asset.browser_download_url !== DOWNLOAD_PREFIX + tag + "/" + encodeURIComponent(name) ||
        (asset.state != null && asset.state !== "uploaded") ||
        (asset.size != null && (!Number.isSafeInteger(asset.size) || asset.size <= 0))) continue;
    links[platform] = asset.browser_download_url;
  }
  return { tag, links };
}

/** Updates require both official desktop installers. Mirrors are manual downloads only. */
export async function fetchLatestDesktopRelease(fetchImpl: typeof fetch = fetch): Promise<DesktopRelease | null> {
  const release = await latestAssets(fetchImpl);
  if (!release?.links.macos || !release.links.windows) return null;
  return { tag: release.tag, pageUrl: `https://github.com/${REPO}/releases/tag/${release.tag}`,
    dmgUrl: release.links.macos, exeUrl: release.links.windows };
}

function mirror(raw: string | undefined) {
  if (!raw || raw.length > 1500 || !/^https?:\/\//i.test(raw.trim())) return;
  try {
    const url = new URL(raw);
    if (!url.username && !url.password && (url.protocol === "https:" || normalizeEmbyOrigin(url.origin, "lan"))) return url.href;
  } catch { /* Ignore an invalid override for this platform only. */ }
}

export async function fetchClientDownloads(fetchImpl: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env): Promise<ClientDownloads> {
  const macos = mirror(env.MEDIARY_DOWNLOAD_MACOS_URL);
  const windows = mirror(env.MEDIARY_DOWNLOAD_WINDOWS_URL);
  const android = mirror(env.MEDIARY_DOWNLOAD_ANDROID_URL);
  const androidTv = mirror(env.MEDIARY_DOWNLOAD_ANDROID_TV_URL);
  if (macos && windows && android && androidTv) return { macos, windows, android, androidTv };
  const links = (await latestAssets(fetchImpl, true))?.links;
  return {
    macos: macos ?? links?.macos ?? PUBLIC_RELEASES_LATEST_PAGE,
    windows: windows ?? links?.windows ?? PUBLIC_RELEASES_LATEST_PAGE,
    android: android ?? links?.android ?? PUBLIC_RELEASES_LATEST_PAGE,
    androidTv: androidTv ?? links?.androidTv ?? PUBLIC_RELEASES_LATEST_PAGE,
  };
}
