/**
 * Built-in Zero-Scan Virtual Emby Server ("虚拟 Emby 服务端").
 *
 * Serves Mediary Scout's existing DB catalog (Movies / TV / Anime across all 6
 * connected cloud drives) over the standard Emby REST API so native players
 * (网易爆米花 / Infuse / VidHub / SenPlayer / Emby / Jellyfin) connect directly
 * with ZERO STRM generation, ZERO CloudDrive2/rclone FUSE mounting, and ZERO
 * library scanning.
 *
 * Playback delivery:
 *  - 115 / 123 / 光鸭 / 天翼 / PikPak → pure HTTP 302 redirect straight to cloud CDN
 *    (0 server bandwidth; 115 forwards the player's exact User-Agent).
 *  - 夸克 / UC → directive for the HTTP layer's zero-buffering Range proxy
 *    (injects rotated `__puus` Cookie + Referer + desktop UA).
 *  - Lazy invalidation: if a drive reports DriveFileNotFoundError (user deleted
 *    the file), ONLY that drive copy is marked `missing_on_drive` and playback
 *    automatically fails over to any healthy sibling drive copy. Daily patrol
 *    NEVER resurrects deleted files because `episode_states.obtained` stays true.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Account, ConnectedStorage } from "./account-credentials.js";
import { verifyPassword } from "./auth/password.js";
import {
  DEFAULT_ACCOUNT_ID,
  DRIVE_ORDER_SETTING_KEY,
  compareEpisodeCodes,
  episodePartsFromCode,
  formatByteSize,
  sortDrivesByOrder,
  supersedesLegacyFiles,
  type EpisodeCopy,
  type EpisodeCopySubtitleFile,
  type LocalSubtitle,
  type MediaTitle,
  type MediaType,
  type PackageTreeFile,
  type PlaybackProgress,
  type TmdbEnrichedPerson,
  type TmdbEnrichmentKind,
  type TmdbEnrichmentRecord,
  type TmdbSeasonEnrichment,
  type TmdbTitleEnrichment,
} from "./domain.js";
import type { EpisodeCopyBindingSource } from "./episode-binding.js";
import {
  normalizeSubtitleScopeKey,
  parseSubtitleDefaultsMap,
  preferredCinemaSubtitleId,
  subtitleDefaultsSettingKey,
} from "./local-subtitles.js";
import { isDriveFileNotFoundError, type DriveDownloadLink } from "./ports.js";
import { PLAYBACK_TICKS_PER_SECOND, hasPlaybackResume } from "./playback-thresholds.js";
import { distinctPlaybackEpisodes, withPlaybackTitle, writePlaybackReport } from "./playback-report.js";
import type { PlaybackSeason, PlaybackSeasonScope, TrackedSeasonState, WorkflowRepository } from "./repository.js";
import { getStorageBrand, isRegisteredStorageProvider } from "./storage-brands.js";
import { DIRECT_REDIRECT_PROVIDERS } from "./storage-brand-labels.js";
import { TMDB_GENRES_ZH_V1, normalizeGenreIds } from "./sync/genres.js";
import {
  isTmdbEnrichmentFresh,
  isTmdbSeriesStatusEnded,
  mapTmdbSeriesStatusToEmby,
  tmdbEnrichmentCacheKey,
  tmdbKindForMediaType,
  type TmdbEnrichmentTarget,
} from "./tmdb-enrichment.js";
import { countUnindexedSeasonsFromLoadedData } from "./virtual-emby-backfill.js";
import {
  LOCAL_SUBTITLE_FILE_ID_PREFIX,
  discoverCopyDirectoryMetadata,
  getSubtitleFormatSpec,
  mergeExternalSubtitles,
  type CopyDirectoryMetadata,
  type DiscoveredExternalSubtitle,
  type SubtitleFormatSpec,
  type VirtualEmbySubtitleCodec,
} from "./virtual-emby-subtitles.js";

export const VIRTUAL_EMBY_SETTING_KEYS = {
  /** Instance-level toggle ("1" = enabled). */
  enabled: "virtual_emby_enabled",
  /** Instance-level stable 32-hex Emby ServerId. */
  serverId: "virtual_emby_server_id",
  /** Instance-level 64-hex HMAC secret for stateless signed library cover tags. */
  imageSecret: "virtual_emby_image_secret",
  /** Per-account 48-hex Emby AccessToken (stored in account_settings). */
  token: "virtual_emby_token",
} as const;

export const VIRTUAL_EMBY_SERVER_NAME = "Mediary Scout (巡影)";
export const VIRTUAL_EMBY_VERSION = "4.8.10.0";
const DEFAULT_TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p";
const EMBY_TICKS_PER_SECOND = PLAYBACK_TICKS_PER_SECOND;

const REDIRECT_PRIORITY_PROVIDERS = new Set<string>(DIRECT_REDIRECT_PROVIDERS);
export const PRIVATE_PLAYBACK_REQUIRED =
  "This source requires LAN access, a direct Tailscale connection or a private relay";

/** True when a storage provider delivers pure HTTP 302 CDN redirects (0 server proxy bandwidth).
 *  Proxy-only providers (Quark / UC) require our server to stream bytes with rotated `__puus`
 *  Cookie + Referer headers and require a private media path (`allowProxyStreams`). */
export function isDirectRedirectProvider(provider: string): boolean {
  return REDIRECT_PRIORITY_PROVIDERS.has(provider);
}

// ── Settings & Token Helpers ─────────────────────────────────────────────────

export async function isVirtualEmbyEnabled(repo: Pick<WorkflowRepository, "getSetting">): Promise<boolean> {
  return (await repo.getSetting(VIRTUAL_EMBY_SETTING_KEYS.enabled)) === "1";
}

export async function setVirtualEmbyEnabled(
  repo: Pick<WorkflowRepository, "setSetting">,
  enabled: boolean,
): Promise<void> {
  await repo.setSetting(VIRTUAL_EMBY_SETTING_KEYS.enabled, enabled ? "1" : "0");
}

export async function ensureVirtualEmbyServerId(
  repo: Pick<WorkflowRepository, "getSetting" | "setSetting" | "setSettingIfAbsent">,
): Promise<string> {
  const existing = (await repo.getSetting(VIRTUAL_EMBY_SETTING_KEYS.serverId))?.trim();
  if (existing && /^[0-9a-f]{32}$/i.test(existing)) {
    return existing;
  }
  const generated = randomBytes(16).toString("hex");
  if (repo.setSettingIfAbsent) {
    return repo.setSettingIfAbsent(VIRTUAL_EMBY_SETTING_KEYS.serverId, generated);
  }
  await repo.setSetting(VIRTUAL_EMBY_SETTING_KEYS.serverId, generated);
  return generated;
}

async function ensureVirtualEmbyImageSecret(
  repo: Pick<WorkflowRepository, "getSetting" | "setSetting" | "setSettingIfAbsent">,
): Promise<string> {
  const existing = (await repo.getSetting(VIRTUAL_EMBY_SETTING_KEYS.imageSecret))?.trim();
  if (existing && /^[0-9a-f]{64}$/i.test(existing)) {
    return existing;
  }
  const generated = randomBytes(32).toString("hex");
  if (!existing && repo.setSettingIfAbsent) {
    const stored = (await repo.setSettingIfAbsent(VIRTUAL_EMBY_SETTING_KEYS.imageSecret, generated)).trim();
    if (/^[0-9a-f]{64}$/i.test(stored)) {
      return stored;
    }
  }
  await repo.setSetting(VIRTUAL_EMBY_SETTING_KEYS.imageSecret, generated);
  return generated;
}

export async function ensureVirtualEmbyToken(
  repo: Pick<WorkflowRepository, "getAccountSetting" | "setAccountSetting" | "setAccountSettingIfAbsent">,
  accountId: string,
): Promise<string> {
  const existing = (await repo.getAccountSetting(accountId, VIRTUAL_EMBY_SETTING_KEYS.token))?.trim();
  if (existing && existing.length >= 24) {
    return existing;
  }
  const generated = randomBytes(24).toString("hex");
  if (repo.setAccountSettingIfAbsent) {
    return repo.setAccountSettingIfAbsent(accountId, VIRTUAL_EMBY_SETTING_KEYS.token, generated);
  }
  await repo.setAccountSetting(accountId, VIRTUAL_EMBY_SETTING_KEYS.token, generated);
  return generated;
}

const SCOPED_PLAYBACK_TOKEN_PREFIX = "pt_";
const DEFAULT_PLAYBACK_TOKEN_TTL_SECONDS = 6 * 60 * 60; // 6 hours

/** Mint a short-lived, item-scoped playback token signed with the account's Emby master token.
 *  Accepted ONLY on stream/download routes for that exact `itemId`, and automatically revoked
 *  whenever the account's master Emby token is regenerated. */
export function createVirtualEmbyPlaybackToken(input: {
  accountId: string;
  itemId: string;
  masterToken: string;
  nowMs?: number;
  ttlSeconds?: number;
}): string {
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const exp = nowSec + (input.ttlSeconds ?? DEFAULT_PLAYBACK_TOKEN_TTL_SECONDS);
  const payloadB64 = Buffer.from(
    JSON.stringify({ a: input.accountId, i: input.itemId, e: exp }),
    "utf8",
  ).toString("base64url");
  const sig = createHmac("sha256", input.masterToken).update(payloadB64).digest("base64url");
  return `${SCOPED_PLAYBACK_TOKEN_PREFIX}${payloadB64}.${sig}`;
}

export async function verifyVirtualEmbyPlaybackToken(input: {
  repo: WorkflowRepository;
  token: string;
  itemId: string;
  nowMs?: number;
}): Promise<Account | null> {
  if (!input.token.startsWith(SCOPED_PLAYBACK_TOKEN_PREFIX)) return null;
  const body = input.token.slice(SCOPED_PLAYBACK_TOKEN_PREFIX.length);
  const dot = body.indexOf(".");
  if (dot <= 0 || dot >= body.length - 1) return null;
  const payloadB64 = body.slice(0, dot);
  const sig = body.slice(dot + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const accountId = typeof parsed["a"] === "string" ? parsed["a"] : "";
  const scopedItemId = typeof parsed["i"] === "string" ? parsed["i"] : "";
  const exp = typeof parsed["e"] === "number" ? parsed["e"] : 0;
  if (!accountId || scopedItemId !== input.itemId) return null;
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (exp <= nowSec) return null;
  const storedMasterToken = (
    await input.repo.getAccountSetting(accountId, VIRTUAL_EMBY_SETTING_KEYS.token)
  )?.trim();
  if (!storedMasterToken) return null;
  const expectedSig = createHmac("sha256", storedMasterToken).update(payloadB64).digest("base64url");
  if (!safeTokenEquals(sig, expectedSig)) return null;
  return input.repo.getAccountById(accountId);
}

export async function regenerateVirtualEmbyToken(
  repo: Pick<WorkflowRepository, "setAccountSetting">,
  accountId: string,
): Promise<string> {
  const generated = randomBytes(24).toString("hex");
  await repo.setAccountSetting(accountId, VIRTUAL_EMBY_SETTING_KEYS.token, generated);
  return generated;
}

/** Deterministic 32-hex Emby UserId derived from an account's internal id. */
export function embyUserIdForAccount(accountId: string): string {
  return createHash("sha256").update(`mediary-scout:emby-user:${accountId}`).digest("hex").slice(0, 32);
}

// ── Deterministic Emby Item & MediaSource IDs ────────────────────────────────

export const EMBY_LIBRARY_IDS = {
  movies: "lib_movies",
  tv: "lib_tv",
  anime: "lib_anime",
} as const;

export type EmbyItemRef =
  | { kind: "library"; library: "movies" | "tv" | "anime" }
  | { kind: "movie"; tmdbId: number }
  | { kind: "series"; mediaType: "tv" | "anime"; tmdbId: number }
  | { kind: "season"; mediaType: "tv" | "anime"; tmdbId: number; seasonNumber: number }
  | { kind: "episode"; mediaType: "tv" | "anime"; tmdbId: number; seasonNumber: number; episodeNumber: number }
  | { kind: "person"; personId: number };

export function buildEmbyItemId(ref: EmbyItemRef): string {
  switch (ref.kind) {
    case "library":
      return EMBY_LIBRARY_IDS[ref.library];
    case "movie":
      return `mov_${ref.tmdbId}`;
    case "series":
      return `${ref.mediaType === "anime" ? "an" : "tv"}_${ref.tmdbId}`;
    case "season":
      return `sea_${ref.mediaType === "anime" ? "an" : "tv"}_${ref.tmdbId}_${ref.seasonNumber}`;
    case "episode":
      return `ep_${ref.mediaType === "anime" ? "an" : "tv"}_${ref.tmdbId}_${ref.seasonNumber}_${ref.episodeNumber}`;
    case "person":
      return `person_${ref.personId}`;
  }
}

export function parseEmbyItemId(id: string): EmbyItemRef | null {
  const trimmed = id.trim();
  if (trimmed === EMBY_LIBRARY_IDS.movies) return { kind: "library", library: "movies" };
  if (trimmed === EMBY_LIBRARY_IDS.tv) return { kind: "library", library: "tv" };
  if (trimmed === EMBY_LIBRARY_IDS.anime) return { kind: "library", library: "anime" };

  const mov = /^mov_(\d+)$/.exec(trimmed);
  if (mov) return { kind: "movie", tmdbId: Number(mov[1]) };

  const series = /^(tv|an)_(\d+)$/.exec(trimmed);
  if (series) {
    return { kind: "series", mediaType: series[1] === "an" ? "anime" : "tv", tmdbId: Number(series[2]) };
  }

  const season = /^sea_(tv|an)_(\d+)_(\d+)$/.exec(trimmed);
  if (season) {
    return {
      kind: "season",
      mediaType: season[1] === "an" ? "anime" : "tv",
      tmdbId: Number(season[2]),
      seasonNumber: Number(season[3]),
    };
  }

  const ep = /^ep_(tv|an)_(\d+)_(\d+)_(\d+)$/.exec(trimmed);
  if (ep) {
    return {
      kind: "episode",
      mediaType: ep[1] === "an" ? "anime" : "tv",
      tmdbId: Number(ep[2]),
      seasonNumber: Number(ep[3]),
      episodeNumber: Number(ep[4]),
    };
  }

  const person = /^person_(\d+)$/.exec(trimmed);
  if (person) {
    const personId = Number(person[1]);
    if (Number.isSafeInteger(personId) && personId > 0) {
      return { kind: "person", personId };
    }
  }
  return null;
}

export function encodeEmbyMediaSourceId(storageId: string, fileId: string): string {
  return `ms_${Buffer.from(JSON.stringify([storageId, fileId]), "utf8").toString("base64url")}`;
}

export function decodeEmbyMediaSourceId(mediaSourceId: string): { storageId: string; fileId: string } | null {
  if (!mediaSourceId.startsWith("ms_")) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(mediaSourceId.slice(3), "base64url").toString("utf8"));
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      return { storageId: parsed[0], fileId: parsed[1] };
    }
  } catch {
    // ignore malformed media source id
  }
  return null;
}

// ── Request / Response Contract ──────────────────────────────────────────────

export interface VirtualEmbyRequest {
  method: string;
  /** Path segments under `/emby/...` (e.g. ["System", "Info", "Public"]). */
  pathSegments: string[];
  query: URLSearchParams;
  headers: Headers;
  /** Parsed JSON/form body for POST requests, if any. */
  body?: unknown;
  /** Base origin (e.g. "http://localhost:3000") used for LocalAddress in System/Info. */
  origin?: string;
  /** Optional copy keys (`${storageId}::${fileId}`) already found missing during a proxy retry. */
  excludeCopyKeys?: ReadonlySet<string>;
}

export interface DriveSubtitleWebId { v: 1; i: string; s: string; m: string; f: string }
export function encodeDriveSubtitleId(input: DriveSubtitleWebId): string { return `dsub_${Buffer.from(JSON.stringify(input), "utf8").toString("base64url")}`; }
export function decodeDriveSubtitleId(id: string): DriveSubtitleWebId | null {
  if (!/^dsub_[A-Za-z0-9_-]{16,512}$/.test(id)) return null;
  try { const value: unknown = JSON.parse(Buffer.from(id.slice(5), "base64url").toString("utf8")); if (!value || typeof value !== "object" || Array.isArray(value)) return null; const item = value as Record<string, unknown>; if (item.v !== 1 || [item.i, item.s, item.m, item.f].some((field) => typeof field !== "string" || field.length === 0)) return null; return { v: 1, i: item.i as string, s: item.s as string, m: item.m as string, f: item.f as string }; } catch { return null; }
}

export interface VirtualEmbyDownloadResolverInput {
  storage: ConnectedStorage;
  fileId: string;
  userAgent?: string;
}

export interface VirtualEmbyLoginThrottle {
  check(headers: Headers, username: string): { allowed: true } | { allowed: false; retryAfterSec: number };
  recordFailure(headers: Headers, username: string): void;
  recordSuccess(headers: Headers, username: string): void;
}

export interface VirtualEmbyContext {
  repository: WorkflowRepository;
  resolveDownloadLink: (input: VirtualEmbyDownloadResolverInput) => Promise<DriveDownloadLink>;
  /** Optional cached read-only directory lister for external subtitle and real video container
   *  discovery on single-item/PlaybackInfo/subtitle-stream routes. Best-effort: null or errors
   *  leave MediaStreams empty without affecting video playback.
   *  When `cacheOnly` is true (detail/browse routes), implementations should return only
   *  already-cached directory trees without making live cloud-drive API calls. */
  listDirectoryTree?: (input: {
    storage: ConnectedStorage;
    directoryId: string;
    maxDepth?: number;
    cacheOnly?: boolean;
    /** Remaining time for this PlaybackInfo caller, independent of the shared loader. */
    waitMs?: number;
  }) => Promise<PackageTreeFile[] | null>;
  tmdbImageBaseUrl?: string;
  now?: () => string;
  loginThrottle?: VirtualEmbyLoginThrottle;
  /** Public tunnels, public relays and unconfirmed paths can only redirect.
   *  LAN and confirmed private paths can also proxy Quark and UC. */
  allowProxyStreams?: boolean;
  /** Optional lazy TMDB enrichment warmer invoked ONLY on focused detail/season/episode/PlaybackInfo
   *  opens when cached metadata is missing or stale (never on library browse endpoints). */
  ensureTmdbEnrichment?: (targets: readonly TmdbEnrichmentTarget[]) => Promise<boolean | void>;
  /** Optional short-TTL single-flight catalog cache to coalesce concurrent player sync requests
   *  (e.g. VidHub/Yamby issuing 8-12 parallel Views/Items/Latest/Resume calls on launch). */
  catalogCache?: VirtualEmbyCatalogCache;
  /** Lifetime of the mounted library, independent of an individual HTTP connection. */
  playbackSignal?: AbortSignal | undefined;
  onProgressBoundary?: (accountId: string) => void;
  /** False for cinema viewers/standbys so they isolate failing copies without deleting household inventory. */
  canMutateInventory?: boolean;
  /** Optional non-cached upstream confirmation before a host tombstones a copy as missing_on_drive. */
  confirmFileMissing?: (input: VirtualEmbyDownloadResolverInput) => Promise<boolean>;
  /** Notify sync/caches when the host confirms and persists a missing-file tombstone. */
  onInventoryChanged?: (accountId: string) => void;
  onMissingCopy?: (copy: Pick<PlayableCopy, "storage" | "trackedSeasonId" | "episodeCode" | "fileId">) => void;
}

export interface VirtualEmbyTmdbImageRef {
  size: "w342" | "w500" | "w1280";
  fileName: string;
}

export type VirtualEmbyResult =
  | { kind: "json"; status: number; body: unknown; headers?: Record<string, string> }
  | { kind: "text"; status: number; body: string; headers?: Record<string, string> }
  | { kind: "empty"; status: number; headers?: Record<string, string> }
  | {
      kind: "redirect";
      status: 302;
      location: string;
      headers?: Record<string, string>;
      /** Present for TMDB artwork redirects so the HTTP layer can serve directly from local
       *  disk cache (HTTP 200, 0 redirects, 0 repeat proxy Worker hits) when available. */
      tmdbImage?: VirtualEmbyTmdbImageRef;
    }
  | {
      kind: "proxy";
      link: DriveDownloadLink;
      storage: ConnectedStorage;
      fileId: string;
      trackedSeasonId: string;
      episodeCode: string;
    }
  | {
      kind: "subtitle-proxy";
      link: DriveDownloadLink;
      storage: ConnectedStorage;
      fileId: string;
      fileName: string;
      codec: VirtualEmbySubtitleCodec;
      ext: string;
      isText: boolean;
      contentType: string;
    }
  | {
      kind: "local-subtitle";
      subtitle: LocalSubtitle;
      contentType: string;
    };

// ── Internal Catalog Model ───────────────────────────────────────────────────

interface PlayableCopy {
  storage: ConnectedStorage;
  trackedSeasonId: string;
  episodeCode: string;
  fileId: string;
  directoryId: string | null;
  sizeBytes: number | null;
  quality: string | null;
  recordedAt: string;
  subtitleFiles?: EpisodeCopySubtitleFile[];
  bindingSource?: EpisodeCopyBindingSource | null;
}

interface CatalogEpisode {
  id: string;
  tmdbId: number;
  mediaType: "tv" | "anime";
  seriesId: string;
  seriesName: string;
  seasonId: string;
  seasonNumber: number;
  episodeNumber: number;
  episodeCode: string;
  name: string;
  overview: string | null;
  airDate: string | null;
  runtimeMinutes: number | null;
  stillPath: string | null;
  communityRating: number | null;
  seriesImages: ReturnType<typeof imageTagsFor>;
  copies: PlayableCopy[];
  recordedAt: string;
  progress: PlaybackProgress | null;
}

interface CatalogSeason {
  id: string;
  tmdbId: number;
  mediaType: "tv" | "anime";
  seriesId: string;
  seriesName: string;
  seasonNumber: number;
  name: string;
  overview: string | null;
  airDate: string | null;
  seriesImages: ReturnType<typeof imageTagsFor>;
  posterPath: string | null;
  backdropPath: string | null;
  episodes: CatalogEpisode[];
  recordedAt: string;
}

interface CatalogSeries {
  id: string;
  tmdbId: number;
  mediaType: "tv" | "anime";
  title: MediaTitle;
  enrichment: TmdbTitleEnrichment | null;
  seasons: CatalogSeason[];
  recordedAt: string;
}

interface CatalogMovie {
  id: string;
  tmdbId: number;
  title: MediaTitle;
  enrichment: TmdbTitleEnrichment | null;
  copies: PlayableCopy[];
  recordedAt: string;
  progress: PlaybackProgress | null;
}

interface AccountCatalog {
  movies: CatalogMovie[];
  tvSeries: CatalogSeries[];
  animeSeries: CatalogSeries[];
  movieById: Map<string, CatalogMovie>;
  seriesById: Map<string, CatalogSeries>;
  seasonById: Map<string, CatalogSeason>;
  episodeById: Map<string, CatalogEpisode>;
  storagesById: Map<string, ConnectedStorage>;
  enrichmentByKey: Map<string, TmdbEnrichmentRecord>;
  unindexedSeasons: number;
}

const DEFAULT_CATALOG_CACHE_TTL_MS = 8_000;
const MAX_CATALOG_CACHE_ENTRIES = 64;

/** Short-TTL single-flight in-memory cache for Virtual Emby account catalogs.
 *  Coalesces bursts of concurrent player sync calls (Views, Items, Latest, Resume,
 *  NextUp, Filters) into a single DB pass, with strictly account-isolated invalidation. */
export class VirtualEmbyCatalogCache {
  private readonly ttlMs: number;
  private readonly entries = new Map<string, { catalog: AccountCatalog; expiresAtMs: number; version: number }>();
  private readonly inFlight = new Map<string, { promise: Promise<AccountCatalog>; version: number }>();
  private readonly accountVersion = new Map<string, number>();
  private globalVersion = 0;

  constructor(options?: { ttlMs?: number }) {
    this.ttlMs = Math.max(500, options?.ttlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS);
  }

  private keyFor(accountId: string, allowProxyStreams: boolean): string {
    return `${accountId}::${allowProxyStreams ? "lan" : "remote"}`;
  }

  currentVersion(accountId: string): number {
    return this.globalVersion + (this.accountVersion.get(accountId) ?? 0);
  }

  invalidate(accountId?: string): void {
    if (!accountId) {
      this.globalVersion += 1;
      this.entries.clear();
      this.inFlight.clear();
      return;
    }
    this.accountVersion.set(accountId, (this.accountVersion.get(accountId) ?? 0) + 1);
    for (const key of this.entries.keys()) {
      if (key.startsWith(`${accountId}::`)) this.entries.delete(key);
    }
    for (const key of this.inFlight.keys()) {
      if (key.startsWith(`${accountId}::`)) this.inFlight.delete(key);
    }
  }

  async getOrLoad(
    accountId: string,
    allowProxyStreams: boolean,
    loader: () => Promise<AccountCatalog>,
    nowMs: number = Date.now(),
  ): Promise<AccountCatalog> {
    const key = this.keyFor(accountId, allowProxyStreams);
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const cached = this.entries.get(key);
      if (cached && nowMs < cached.expiresAtMs && cached.version === this.currentVersion(accountId)) {
        return cached.catalog;
      }
      const running = this.inFlight.get(key);
      if (running) {
        const catalog = await running.promise;
        if (this.currentVersion(accountId) === running.version) {
          return catalog;
        }
        continue;
      }
      const ver = this.currentVersion(accountId);
      const promise = loader()
        .then((catalog) => {
          // Only commit to cache if no write invalidated this account while loading.
          if (this.currentVersion(accountId) === ver) {
            if (this.entries.size >= MAX_CATALOG_CACHE_ENTRIES && !this.entries.has(key)) {
              const oldest = this.entries.keys().next().value;
              if (oldest !== undefined) this.entries.delete(oldest);
            }
            this.entries.set(key, { catalog, expiresAtMs: nowMs + this.ttlMs, version: ver });
          }
          return catalog;
        })
        .finally(() => {
          const cur = this.inFlight.get(key);
          if (cur && cur.promise === promise) {
            this.inFlight.delete(key);
          }
        });
      this.inFlight.set(key, { promise, version: ver });
      const catalog = await promise;
      if (this.currentVersion(accountId) === ver) {
        return catalog;
      }
    }
    // Under continuous concurrent writes, bypass the cache with one final fresh read.
    return loader();
  }
}

// ── Auth Helpers ─────────────────────────────────────────────────────────────

const QUERY_TOKEN_KEYS = new Set(["api_key", "apikey", "x-emby-token", "x-mediabrowser-token", "token"]);

export function extractEmbyToken(headers: Headers, query: URLSearchParams): string | null {
  const directHeader = headers.get("x-emby-token") ?? headers.get("x-mediabrowser-token");
  if (directHeader && directHeader.trim()) {
    return directHeader.trim();
  }
  for (const [key, value] of query.entries()) {
    if (QUERY_TOKEN_KEYS.has(key.toLowerCase()) && value.trim()) {
      return value.trim();
    }
  }
  for (const headerName of ["x-emby-authorization", "authorization"] as const) {
    const authHeader = headers.get(headerName);
    if (!authHeader) continue;
    const match = /\bToken\s*=\s*"([^"]+)"/i.exec(authHeader) ?? /\bToken\s*=\s*([^\s,]+)/i.exec(authHeader);
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  return null;
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

async function authenticateByToken(repo: WorkflowRepository, token: string): Promise<Account | null> {
  if (token.startsWith(SCOPED_PLAYBACK_TOKEN_PREFIX)) {
    return null;
  }
  if (repo.findAccountBySetting) {
    const candidate = await repo.findAccountBySetting(VIRTUAL_EMBY_SETTING_KEYS.token, token);
    if (!candidate) return null;
    const stored = (await repo.getAccountSetting(candidate.id, VIRTUAL_EMBY_SETTING_KEYS.token))?.trim();
    return stored && safeTokenEquals(token, stored) ? candidate : null;
  }
  const accounts = await repo.listAccounts();
  for (const account of accounts) {
    const stored = (await repo.getAccountSetting(account.id, VIRTUAL_EMBY_SETTING_KEYS.token))?.trim();
    if (stored && safeTokenEquals(token, stored)) {
      return account;
    }
  }
  return null;
}

function normalizeEmbySegments(segments: string[]): string[] {
  let start = 0;
  while (start < segments.length) {
    const seg = segments[start]!.toLowerCase();
    if (seg === "emby" || seg === "jellyfin" || seg === "mediabrowser") {
      start += 1;
    } else {
      break;
    }
  }
  return segments.slice(start).filter((s) => s.length > 0);
}

function parseClientHeader(headers: Headers): {
  client: string;
  device: string;
  deviceId: string;
  version: string;
} {
  const candidates = [headers.get("x-emby-authorization"), headers.get("authorization")].filter(
    (v): v is string => Boolean(v),
  );
  const grab = (key: string, fallback: string) => {
    const quoted = new RegExp(`\\b${key}\\s*=\\s*"([^"]+)"`, "i");
    const bare = new RegExp(`\\b${key}\\s*=\\s*([^\\s,]+)`, "i");
    for (const raw of candidates) {
      const hit = quoted.exec(raw)?.[1] ?? bare.exec(raw)?.[1];
      if (hit?.trim()) return hit.trim();
    }
    return fallback;
  };
  return {
    client: grab("Client", headers.get("user-agent")?.slice(0, 48) || "Emby Client"),
    device: grab("Device", "Media Player"),
    deviceId: grab("DeviceId", "mediary-client"),
    version: grab("Version", "1.0.0"),
  };
}

const MAX_DIR_LISTS_PER_REQUEST = 4;
const MAX_CONCURRENT_DIR_LISTS = 2;
const METADATA_REQUEST_BUDGET_MS = 3_500;
// A cold PikPak listing can take over four seconds, including nested wrappers.
const PIKPAK_METADATA_REQUEST_BUDGET_MS = 8_000;

/** Resolve the cloud drive directory ID for a copy from `seasonStates`, which callers
 *  pre-scope to a single `(tmdbId, mediaType, seasonNumber)` group. Always matches the
 *  exact `storageId` so another drive's directory ID is never queried. */
function resolveDirectoryIdForCopy(
  seasonStates: readonly PlaybackSeason[],
  trackedSeasonId: string,
  storageId: string,
): string | null {
  const exact = seasonStates.find(
    (st) =>
      st.season.id === trackedSeasonId &&
      st.connectedStorageId === storageId &&
      st.season.storageDirectoryId.trim().length > 0,
  );
  if (exact) return exact.season.storageDirectoryId.trim();
  const sameDrive = seasonStates.find(
    (st) => st.connectedStorageId === storageId && st.season.storageDirectoryId.trim().length > 0,
  );
  return sameDrive ? sameDrive.season.storageDirectoryId.trim() : null;
}

async function loadLocalSubtitlesForItem(
  repo: WorkflowRepository,
  input: {
    accountId: string;
    tmdbId: number;
    mediaType: MediaType;
    seasonNumber: number;
    episodeCode: string;
  },
): Promise<{ ok: true; subtitles: LocalSubtitle[]; preferredSubtitleId?: string } | { ok: false }> {
  if (!repo.listLocalSubtitles) return { ok: true, subtitles: [] };
  try {
    const subtitles = await repo.listLocalSubtitles(input);
    if (subtitles.length === 0 || typeof repo.getAccountSetting !== "function") {
      return { ok: true, subtitles };
    }
    let preferredSubtitleId: string | undefined;
    const cinemaPreferred = await preferredCinemaSubtitleId(repo, subtitles).catch(() => undefined);
    if (cinemaPreferred) {
      preferredSubtitleId = cinemaPreferred;
    } else {
      const rawDefaults = await repo.getAccountSetting(
        input.accountId,
        subtitleDefaultsSettingKey(input.mediaType, input.tmdbId),
      ).catch(() => undefined);
      const defaults = parseSubtitleDefaultsMap(rawDefaults);
      preferredSubtitleId = defaults[normalizeSubtitleScopeKey(input.seasonNumber, input.episodeCode)];
    }
    return {
      ok: true,
      subtitles,
      ...(preferredSubtitleId ? { preferredSubtitleId } : {}),
    };
  } catch {
    return { ok: false };
  }
}

async function resolveMetadataForCopies(
  copies: readonly PlayableCopy[],
  item: { kind: "movie" } | { kind: "episode"; seasonNumber: number; episodeCode: string },
  listDirectoryTree?: VirtualEmbyContext["listDirectoryTree"],
  localSubtitles: readonly LocalSubtitle[] = [],
  options?: { cacheOnly?: boolean; preferredLocalSubtitleId?: string },
): Promise<Map<string, CopyDirectoryMetadata>> {
  const out = new Map<string, CopyDirectoryMetadata>();
  if (copies.length === 0) return out;
  const cacheOnly = options?.cacheOnly === true;

  const trees = new Map<string, PackageTreeFile[]>();
  if (listDirectoryTree) {
    const uniqueDirs: Array<{ dirKey: string; storage: ConnectedStorage; directoryId: string }> = [];
    const seenDirKeys = new Set<string>();
    for (const copy of copies) {
      if (copy.storage.status !== "active" || !copy.directoryId) continue;
      const dirKey = `${copy.storage.id}::${copy.directoryId}`;
      if (seenDirKeys.has(dirKey)) continue;
      seenDirKeys.add(dirKey);
      uniqueDirs.push({ dirKey, storage: copy.storage, directoryId: copy.directoryId });
      if (uniqueDirs.length >= MAX_DIR_LISTS_PER_REQUEST) break;
    }

    if (uniqueDirs.length > 0) {
      const startedAt = Date.now();
      let nextIdx = 0;

      const worker = async (): Promise<void> => {
        while (true) {
          const idx = nextIdx;
          if (idx >= uniqueDirs.length) return;
          nextIdx += 1;
          const target = uniqueDirs[idx]!;
          const pikpak = !cacheOnly && target.storage.provider === "pikpak";
          const budgetMs = pikpak ? PIKPAK_METADATA_REQUEST_BUDGET_MS : METADATA_REQUEST_BUDGET_MS;
          const remainingMs = startedAt + budgetMs - Date.now();
          if (remainingMs <= 0) continue;
          let timer: ReturnType<typeof setTimeout> | null = null;
          try {
            const listPromise = Promise.resolve().then(() =>
              listDirectoryTree({
                storage: target.storage,
                directoryId: target.directoryId,
                maxDepth: 3,
                ...(cacheOnly ? { cacheOnly: true } : {}),
                ...(pikpak ? { waitMs: remainingMs } : {}),
              }),
            );
            listPromise.catch(() => undefined);
            const files = await Promise.race([
              listPromise,
              new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), remainingMs);
              }),
            ]);
            if (files && files.length > 0) {
              trees.set(target.dirKey, files);
            }
          } catch {
            // Best-effort: never block or fail playback metadata if a drive directory listing fails.
          } finally {
            if (timer !== null) clearTimeout(timer);
          }
        }
      };

      const workerCount = Math.min(MAX_CONCURRENT_DIR_LISTS, uniqueDirs.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }
  }

  for (const copy of copies) {
    const tree = copy.directoryId ? trees.get(`${copy.storage.id}::${copy.directoryId}`) : undefined;
    const driveMeta = tree
      ? discoverCopyDirectoryMetadata({
          tree,
          videoFileId: copy.fileId,
          kind: item.kind,
          ...(item.kind === "episode"
            ? { seasonNumber: item.seasonNumber, episodeCode: item.episodeCode }
            : {}),
          boundSubtitleFileIds: copy.subtitleFiles?.map((file) => file.fileId) ?? [],
          bindingSource: copy.bindingSource ?? null,
        })
      : { container: null, videoFileName: null, subtitles: [] as DiscoveredExternalSubtitle[] };

    const subtitles = mergeExternalSubtitles({
      localSubtitles,
      driveSubtitles: driveMeta.subtitles,
      ...(options?.preferredLocalSubtitleId
        ? { preferredLocalSubtitleId: options.preferredLocalSubtitleId }
        : {}),
    });
    if (driveMeta.container || subtitles.length > 0) {
      out.set(`${copy.storage.id}::${copy.fileId}`, {
        container: driveMeta.container,
        videoFileName: driveMeta.videoFileName,
        subtitles,
      });
    }
  }
  return out;
}

// ── Catalog Builder ──────────────────────────────────────────────────────────

async function loadPlayableInventory(
  repo: WorkflowRepository,
  trackedStates: PlaybackSeason[],
  storages: ConnectedStorage[],
  allowProxyStreams: boolean,
  driveOrderRaw: string | null = null,
) {
  let driveOrder: string[] = [];
  if (driveOrderRaw) {
    try {
      const parsed: unknown = JSON.parse(driveOrderRaw);
      if (Array.isArray(parsed)) {
        driveOrder = parsed.filter((v): v is string => typeof v === "string");
      }
    } catch {
      driveOrder = [];
    }
  }

  const eligibleStorages = allowProxyStreams
    ? storages
    : storages.filter((s) => isDirectRedirectProvider(s.provider));
  const orderedStorages = sortDrivesByOrder(eligibleStorages, driveOrder);
  const driveRank = new Map<string, number>();
  orderedStorages.forEach((s, idx) => driveRank.set(s.id, idx));
  const storagesById = new Map<string, ConnectedStorage>(orderedStorages.map((s) => [s.id, s]));

  const seasonIds = [...new Set(trackedStates.map((s) => s.season.id))];
  const allCopies: EpisodeCopy[] =
    seasonIds.length > 0 && repo.listEpisodeCopiesForSeasons
      ? await repo.listEpisodeCopiesForSeasons(seasonIds)
      : seasonIds.length > 0 && repo.listEpisodeCopies
        ? (await Promise.all(seasonIds.map((id) => repo.listEpisodeCopies!(id)))).flat()
        : [];

  // Index copies by `${trackedSeasonId}::${episodeCode}`
  const copiesBySeasonEp = new Map<string, EpisodeCopy[]>();
  for (const c of allCopies) {
    const key = `${c.trackedSeasonId}::${c.episodeCode}`;
    const list = copiesBySeasonEp.get(key) ?? [];
    list.push(c);
    copiesBySeasonEp.set(key, list);
  }

  const sortCopies = (copies: PlayableCopy[]): PlayableCopy[] => {
    const hasCustomOrder = driveOrder.length > 0;
    return [...copies].sort((a, b) => {
      // 1. Active drives before frozen drives
      const activeA = a.storage.status === "active" ? 0 : 1;
      const activeB = b.storage.status === "active" ? 0 : 1;
      if (activeA !== activeB) return activeA - activeB;
      // 2. If user configured drive_order, honor it; otherwise prefer direct-302 drives over proxy drives
      if (hasCustomOrder) {
        const rankA = driveRank.get(a.storage.id) ?? 9999;
        const rankB = driveRank.get(b.storage.id) ?? 9999;
        if (rankA !== rankB) return rankA - rankB;
      } else {
        const redirA = REDIRECT_PRIORITY_PROVIDERS.has(a.storage.provider) ? 0 : 1;
        const redirB = REDIRECT_PRIORITY_PROVIDERS.has(b.storage.provider) ? 0 : 1;
        if (redirA !== redirB) return redirA - redirB;
        const rankA = driveRank.get(a.storage.id) ?? 9999;
        const rankB = driveRank.get(b.storage.id) ?? 9999;
        if (rankA !== rankB) return rankA - rankB;
      }
      // 3. Larger file size first (higher bitrate/quality)
      const sizeA = a.sizeBytes ?? 0;
      const sizeB = b.sizeBytes ?? 0;
      if (sizeA !== sizeB) return sizeB - sizeA;
      return b.recordedAt.localeCompare(a.recordedAt);
    });
  };

  const resolvePlayableCopies = (
    seasonStates: PlaybackSeason[],
    episodeCode: string,
  ): PlayableCopy[] => {
    const seen = new Set<string>();
    const authoritativeDrives = new Set<string>();
    const out: PlayableCopy[] = [];
    const distinctSeasonIds = [...new Set(seasonStates.map((st) => st.season.id))];

    // 1. Explicit episode_copies rows across ALL tracked-season rows in the group
    for (const seasonIdKey of distinctSeasonIds) {
      for (const c of copiesBySeasonEp.get(`${seasonIdKey}::${episodeCode}`) ?? []) {
        if (supersedesLegacyFiles(c)) authoritativeDrives.add(c.storageId);
        if (c.fileStatus === "missing_on_drive") continue;
        const storage = storagesById.get(c.storageId);
        if (!storage) continue;
        for (const fileId of c.fileIds) {
          if (!fileId) continue;
          const dedupKey = `${storage.id}::${fileId}`;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          out.push({
            storage,
            trackedSeasonId: seasonIdKey,
            episodeCode,
            fileId,
            directoryId: resolveDirectoryIdForCopy(seasonStates, seasonIdKey, storage.id),
            sizeBytes: c.sizeBytes,
            quality: c.quality,
            recordedAt: c.recordedAt,
            subtitleFiles: c.subtitleFiles ?? [],
            bindingSource: c.bindingSource ?? null,
          });
        }
      }
    }

    // 2. Fallback to episode_states.verifiedFileIds for pre-C8 legacy rows
    for (const st of seasonStates) {
      if (!st.connectedStorageId) continue;
      if (authoritativeDrives.has(st.connectedStorageId)) continue;
      const storage = storagesById.get(st.connectedStorageId);
      if (!storage) continue;
      const ep = st.episodes.find((e) => e.episodeCode === episodeCode);
      if (!ep?.obtained) continue;
      for (const fileId of ep.verifiedFileIds) {
        if (!fileId) continue;
        const dedupKey = `${storage.id}::${fileId}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        out.push({
          storage,
          trackedSeasonId: st.season.id,
          episodeCode,
          fileId,
          directoryId: resolveDirectoryIdForCopy(seasonStates, st.season.id, storage.id),
          sizeBytes: null,
          quality: st.season.qualityPreference || null,
          recordedAt: storage.createdAt,
        });
      }
    }

    return sortCopies(out);
  };

  // Both browsing and manual marks must see the same copies and legacy fallbacks.
  function* playableSeasons(states: PlaybackSeason[]) {
    const bySeasonNumber = new Map<number, PlaybackSeason[]>();
    for (const st of states) {
      const list = bySeasonNumber.get(st.season.seasonNumber) ?? [];
      list.push(st);
      bySeasonNumber.set(st.season.seasonNumber, list);
    }
    for (const [seasonNumber, seasonStates] of [...bySeasonNumber.entries()].sort((a, b) => a[0] - b[0])) {
      // Collect all distinct episode codes from episode_states AND episode_copies
      const episodeMetaByCode = new Map<string, { title: string; airDate: string | null }>();
      for (const st of seasonStates) {
        for (const ep of st.episodes) {
          if (ep.obtained && !episodeMetaByCode.has(ep.episodeCode)) {
            episodeMetaByCode.set(ep.episodeCode, { title: ep.title, airDate: ep.airDate });
          }
        }
      }
      const seasonIdSet = new Set(seasonStates.map((st) => st.season.id));
      for (const [key, copies] of copiesBySeasonEp) {
        const sep = key.indexOf("::");
        if (sep < 0 || !seasonIdSet.has(key.slice(0, sep))) continue;
        const code = key.slice(sep + 2);
        if (!episodeMetaByCode.has(code) && copies.some((c) => c.fileStatus !== "missing_on_drive" && c.fileIds.length > 0)) {
          episodeMetaByCode.set(code, { title: code, airDate: null });
        }
      }

      const episodes = [];
      for (const code of [...episodeMetaByCode.keys()].sort(compareEpisodeCodes)) {
        const copies = resolvePlayableCopies(seasonStates, code);
        if (copies.length === 0) continue;
        let epNum = 1;
        try {
          epNum = episodePartsFromCode(code).episodeNumber;
        } catch {
          continue;
        }
        const meta = episodeMetaByCode.get(code);
        episodes.push({ code, epNum, copies, meta });
      }
      if (episodes.length) yield { seasonNumber, episodes };
    }
  }

  return { allCopies, storagesById, sortCopies, resolvePlayableCopies, playableSeasons };
}

async function loadPlayableEpisodeTargets(
  repo: WorkflowRepository,
  scope: PlaybackSeasonScope,
  allowProxyStreams: boolean,
) {
  if (!repo.listPlaybackSeasons) return null;
  const [states, storages] = await Promise.all([
    repo.listPlaybackSeasons(scope),
    repo.listConnectedStorages(scope.accountId),
  ]);
  // Drive order affects which copy plays first, never whether an episode is visible.
  const { playableSeasons } = await loadPlayableInventory(repo, states, storages, allowProxyStreams);
  const targets = [];
  for (const { seasonNumber, episodes } of playableSeasons(states)) {
    for (const { epNum } of episodes) targets.push({ seasonNumber, episodeNumber: epNum });
  }
  return distinctPlaybackEpisodes(targets);
}

async function loadAccountCatalog(
  repo: WorkflowRepository,
  accountId: string,
  options?: { allowProxyStreams?: boolean },
): Promise<AccountCatalog> {
  const [trackedStates, storages, driveOrderRaw, progressRows] = await Promise.all([
    repo.listTrackedSeasonStates({ accountId, connectedStorageId: null }),
    repo.listConnectedStorages(accountId),
    repo.getAccountSetting(accountId, DRIVE_ORDER_SETTING_KEY),
    repo.listPlaybackProgress ? repo.listPlaybackProgress(accountId) : Promise.resolve([]),
  ]);
  const { allCopies, storagesById, sortCopies, resolvePlayableCopies, playableSeasons } =
    await loadPlayableInventory(repo, trackedStates, storages, options?.allowProxyStreams ?? true, driveOrderRaw);
  const progressMap = new Map<string, PlaybackProgress>();
  for (const p of progressRows) {
    progressMap.set(`${p.mediaType}::${p.tmdbId}::${p.seasonNumber}::${p.episodeNumber}`, p);
  }

  // Group trackedStates by (mediaType, tmdbId)
  const grouped = new Map<string, TrackedSeasonState[]>();
  const enrichmentTitleKeys = new Map<string, { tmdbKind: TmdbEnrichmentKind; tmdbId: number }>();
  for (const st of trackedStates) {
    const key = `${st.title.type}::${st.title.tmdbId}`;
    const list = grouped.get(key) ?? [];
    list.push(st);
    grouped.set(key, list);
    const tmdbKind = tmdbKindForMediaType(st.title.type);
    enrichmentTitleKeys.set(`${tmdbKind}:${st.title.tmdbId}`, { tmdbKind, tmdbId: st.title.tmdbId });
  }

  // Batch-load all persisted TMDB enrichments for the account's library in ONE DB query (0 live TMDB calls).
  const enrichmentByKey = new Map<string, TmdbEnrichmentRecord>();
  if (enrichmentTitleKeys.size > 0 && repo.listTmdbEnrichments) {
    const rows = await repo.listTmdbEnrichments([...enrichmentTitleKeys.values()]).catch(() => []);
    for (const row of rows) {
      enrichmentByKey.set(tmdbEnrichmentCacheKey(row), row);
    }
  }

  const movies: CatalogMovie[] = [];
  const tvSeries: CatalogSeries[] = [];
  const animeSeries: CatalogSeries[] = [];
  const movieById = new Map<string, CatalogMovie>();
  const seriesById = new Map<string, CatalogSeries>();
  const seasonById = new Map<string, CatalogSeason>();
  const episodeById = new Map<string, CatalogEpisode>();

  for (const states of grouped.values()) {
    const title = states[0]!.title;
    if (title.type === "movie") {
      // Movie anchor uses episodeCode "S01E01" (or whatever obtained episode exists on movie anchor).
      const candidateCodes = new Set<string>(["S01E01"]);
      for (const st of states) {
        for (const ep of st.episodes) {
          if (ep.obtained) candidateCodes.add(ep.episodeCode);
        }
      }
      const allMovieCopies: PlayableCopy[] = [];
      for (const code of candidateCodes) {
        allMovieCopies.push(...resolvePlayableCopies(states, code));
      }
      // Deduplicate across codes by (storageId, fileId)
      const deduped: PlayableCopy[] = [];
      const seen = new Set<string>();
      for (const copy of sortCopies(allMovieCopies)) {
        const key = `${copy.storage.id}::${copy.fileId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(copy);
      }
      if (deduped.length === 0) continue;
      const id = buildEmbyItemId({ kind: "movie", tmdbId: title.tmdbId });
      const recordedAt = deduped.reduce((max, c) => (c.recordedAt > max ? c.recordedAt : max), "");
      const movieEnrichment =
        enrichmentByKey.get(tmdbEnrichmentCacheKey({ tmdbKind: "movie", tmdbId: title.tmdbId, seasonNumber: 0 }))
          ?.titleData ?? null;
      const movie: CatalogMovie = {
        id,
        tmdbId: title.tmdbId,
        title,
        enrichment: movieEnrichment,
        copies: deduped,
        recordedAt,
        progress: progressMap.get(`movie::${title.tmdbId}::1::1`) ?? null,
      };
      movies.push(movie);
      movieById.set(id, movie);
      continue;
    }

    // TV or Anime
    const mediaType: "tv" | "anime" = title.type === "anime" ? "anime" : "tv";
    const seriesId = buildEmbyItemId({ kind: "series", mediaType, tmdbId: title.tmdbId });
    const seriesImages = imageTagsFor(title.posterPath, title.backdropPath);
    const seriesEnrichment =
      enrichmentByKey.get(tmdbEnrichmentCacheKey({ tmdbKind: "tv", tmdbId: title.tmdbId, seasonNumber: 0 }))
        ?.titleData ?? null;

    const seasons: CatalogSeason[] = [];
    for (const { seasonNumber, episodes: playable } of playableSeasons(states)) {
      const seasonId = buildEmbyItemId({
        kind: "season",
        mediaType,
        tmdbId: title.tmdbId,
        seasonNumber,
      });
      const seasonEnrichment =
        enrichmentByKey.get(
          tmdbEnrichmentCacheKey({ tmdbKind: "tv", tmdbId: title.tmdbId, seasonNumber }),
        )?.seasonData ?? null;
      const enrichedEpByNum = new Map(
        (seasonEnrichment?.episodes ?? []).map((ep) => [ep.episodeNumber, ep]),
      );

      const episodes: CatalogEpisode[] = [];
      for (const { code, epNum, copies, meta } of playable) {
        const epEnrich = enrichedEpByNum.get(epNum);
        const epId = buildEmbyItemId({
          kind: "episode",
          mediaType,
          tmdbId: title.tmdbId,
          seasonNumber,
          episodeNumber: epNum,
        });
        const epRecordedAt = copies.reduce((max, c) => (c.recordedAt > max ? c.recordedAt : max), "");
        const fallbackEpName =
          meta?.title && meta.title !== code && !/^Episode \d+$/.test(meta.title)
            ? meta.title
            : `第 ${epNum} 集`;
        const episode: CatalogEpisode = {
          id: epId,
          tmdbId: title.tmdbId,
          mediaType,
          seriesId,
          seriesName: title.title,
          seasonId,
          seasonNumber,
          episodeNumber: epNum,
          episodeCode: code,
          name: epEnrich?.name || fallbackEpName,
          overview: epEnrich?.overview || null,
          airDate: epEnrich?.airDate ?? meta?.airDate ?? null,
          runtimeMinutes: epEnrich?.runtimeMinutes ?? seriesEnrichment?.runtimeMinutes ?? null,
          stillPath: epEnrich?.stillPath ?? null,
          communityRating: epEnrich?.voteAverage ?? null,
          seriesImages,
          copies,
          recordedAt: epRecordedAt,
          progress: progressMap.get(`${mediaType}::${title.tmdbId}::${seasonNumber}::${epNum}`) ?? null,
        };
        episodes.push(episode);
        episodeById.set(epId, episode);
      }

      const seasonRecordedAt = episodes.reduce((max, e) => (e.recordedAt > max ? e.recordedAt : max), "");
      const season: CatalogSeason = {
        id: seasonId,
        tmdbId: title.tmdbId,
        mediaType,
        seriesId,
        seriesName: title.title,
        seasonNumber,
        name: seasonEnrichment?.name || `第 ${seasonNumber} 季`,
        overview: seasonEnrichment?.overview || null,
        airDate: seasonEnrichment?.airDate ?? null,
        seriesImages,
        posterPath: seasonEnrichment?.posterPath ?? title.posterPath ?? null,
        backdropPath: title.backdropPath ?? null,
        episodes,
        recordedAt: seasonRecordedAt,
      };
      seasons.push(season);
      seasonById.set(seasonId, season);
    }

    if (seasons.length === 0) continue;
    const seriesRecordedAt = seasons.reduce((max, s) => (s.recordedAt > max ? s.recordedAt : max), "");
    const series: CatalogSeries = {
      id: seriesId,
      tmdbId: title.tmdbId,
      mediaType,
      title,
      enrichment: seriesEnrichment,
      seasons,
      recordedAt: seriesRecordedAt,
    };
    seriesById.set(seriesId, series);
    if (mediaType === "anime") {
      animeSeries.push(series);
    } else {
      tvSeries.push(series);
    }
  }

  const unindexedSeasons = countUnindexedSeasonsFromLoadedData(
    trackedStates,
    storages,
    allCopies,
  ).unindexedSeasons;

  return {
    movies,
    tvSeries,
    animeSeries,
    movieById,
    seriesById,
    seasonById,
    episodeById,
    storagesById,
    enrichmentByKey,
    unindexedSeasons,
  };
}

/** Lazily warm a small set of TMDB enrichment targets (when missing or stale) and patch
 *  loaded catalog items in-place — never called on library browse endpoints. */
async function maybeWarmAndHydrateCatalog(input: {
  catalog: AccountCatalog;
  ctx: VirtualEmbyContext;
  targets: readonly TmdbEnrichmentTarget[];
  nowMs: number;
}): Promise<void> {
  if (!input.ctx.ensureTmdbEnrichment || input.targets.length === 0) return;
  const staleOrMissing: TmdbEnrichmentTarget[] = [];
  const seen = new Set<string>();
  for (const target of input.targets) {
    const key = tmdbEnrichmentCacheKey(target);
    if (seen.has(key)) continue;
    seen.add(key);
    const existing = input.catalog.enrichmentByKey.get(key);
    let seasonSettled = target.seasonSettled === true;
    if (!seasonSettled && target.tmdbKind === "tv" && target.seasonNumber > 0) {
      const parentRec = input.catalog.enrichmentByKey.get(`tv:${Math.trunc(target.tmdbId)}:0`);
      if (isTmdbSeriesStatusEnded(parentRec?.titleData?.status)) {
        seasonSettled = true;
      }
    }
    if (!existing || !isTmdbEnrichmentFresh(existing, input.nowMs, seasonSettled ? { seasonSettled: true } : undefined)) {
      staleOrMissing.push(seasonSettled ? { ...target, seasonSettled: true } : target);
    }
  }
  if (staleOrMissing.length === 0) return;

  await input.ctx.ensureTmdbEnrichment(staleOrMissing).catch(() => undefined);
  if (!input.ctx.repository.listTmdbEnrichments) return;

  const uniqueTitleKeys = new Map<string, { tmdbKind: TmdbEnrichmentKind; tmdbId: number }>();
  for (const target of staleOrMissing) {
    uniqueTitleKeys.set(`${target.tmdbKind}:${target.tmdbId}`, {
      tmdbKind: target.tmdbKind,
      tmdbId: target.tmdbId,
    });
  }
  const freshRows = await input.ctx.repository.listTmdbEnrichments([...uniqueTitleKeys.values()]).catch(() => []);
  for (const row of freshRows) {
    input.catalog.enrichmentByKey.set(tmdbEnrichmentCacheKey(row), row);
  }

  // Patch matching catalog items in-place so the current response immediately returns cinema metadata.
  for (const row of freshRows) {
    if (row.tmdbKind === "movie" && row.seasonNumber === 0 && row.titleData) {
      const movie = input.catalog.movieById.get(buildEmbyItemId({ kind: "movie", tmdbId: row.tmdbId }));
      if (movie) movie.enrichment = row.titleData;
    } else if (row.tmdbKind === "tv") {
      for (const mediaType of ["tv", "anime"] as const) {
        if (row.seasonNumber === 0 && row.titleData) {
          const series = input.catalog.seriesById.get(
            buildEmbyItemId({ kind: "series", mediaType, tmdbId: row.tmdbId }),
          );
          if (series) {
            series.enrichment = row.titleData;
            if (row.titleData.runtimeMinutes) {
              for (const sea of series.seasons) {
                for (const ep of sea.episodes) {
                  if (ep.runtimeMinutes === null) {
                    ep.runtimeMinutes = row.titleData.runtimeMinutes;
                  }
                }
              }
            }
          }
        } else if (row.seasonNumber > 0 && row.seasonData) {
          const season = input.catalog.seasonById.get(
            buildEmbyItemId({ kind: "season", mediaType, tmdbId: row.tmdbId, seasonNumber: row.seasonNumber }),
          );
          if (season) {
            applySeasonEnrichment(season, row.seasonData);
          }
        }
      }
    }
  }
}

function applySeasonEnrichment(season: CatalogSeason, enrichment: TmdbSeasonEnrichment): void {
  if (enrichment.name) season.name = enrichment.name;
  if (enrichment.overview) season.overview = enrichment.overview;
  if (enrichment.airDate) season.airDate = enrichment.airDate;
  if (enrichment.posterPath) season.posterPath = enrichment.posterPath;
  const epByNum = new Map(enrichment.episodes.map((e) => [e.episodeNumber, e]));
  for (const ep of season.episodes) {
    const info = epByNum.get(ep.episodeNumber);
    if (!info) continue;
    if (info.name) ep.name = info.name;
    if (info.overview) ep.overview = info.overview;
    if (info.airDate) ep.airDate = info.airDate;
    if (info.runtimeMinutes !== null) ep.runtimeMinutes = info.runtimeMinutes;
    if (info.stillPath) ep.stillPath = info.stillPath;
    if (info.voteAverage !== null) ep.communityRating = info.voteAverage;
  }
}

/** Count actually playable movies, series, and episodes using the exact same inventory
 *  and tombstoning rules as the Virtual Emby catalog (for Settings UI accuracy). */
export async function loadVirtualEmbyPlayableCounts(
  repo: WorkflowRepository,
  accountId: string,
  options?: { allowProxyStreams?: boolean },
): Promise<{ movies: number; series: number; episodes: number }> {
  const catalog = await loadAccountCatalog(repo, accountId, options);
  return {
    movies: catalog.movies.length,
    series: catalog.tvSeries.length + catalog.animeSeries.length,
    episodes: catalog.episodeById.size,
  };
}

/** Derive both address choices from one inventory read. Count titles, not copies. */
export async function loadVirtualEmbySettingsSummary(
  repo: WorkflowRepository,
  accountId: string,
  options?: { allowProxyStreams?: boolean },
) {
  const catalog = await loadAccountCatalog(repo, accountId, options);
  const direct = (copy: PlayableCopy) => isDirectRedirectProvider(copy.storage.provider);
  const series = new Set<string>();
  const episodes = new Set<string>();
  for (const season of catalog.seasonById.values()) {
    for (const episode of season.episodes) {
      if (!episode.copies.some(direct)) continue;
      series.add(episode.seriesId);
      episodes.add(episode.id);
    }
  }
  return {
    movies: catalog.movies.length,
    series: catalog.tvSeries.length + catalog.animeSeries.length,
    episodes: catalog.episodeById.size,
    publicCounts: {
      movies: catalog.movies.filter(movie => movie.copies.some(direct)).length,
      series: series.size,
      episodes: episodes.size,
    },
    unindexedSeasons: catalog.unindexedSeasons,
  };
}

/** Targeted playable-copy loader for stream/download requests — avoids scanning the entire
 *  account's episode_copies and playback_progress tables on every HTTP Range request.
 *  Keeps all connected drives (including proxy-only Quark/UC) so `handleVideoStream` can
 *  distinguish "item missing (404)" from "item exists only on proxy-only drive during remote
 *  access (403)" without calling the proxy drive's API. */
async function loadPlayableCopiesForItem(
  repo: WorkflowRepository,
  accountId: string,
  itemId: string,
): Promise<PlayableCopy[]> {
  const ref = parseEmbyItemId(itemId);
  if (!ref || (ref.kind !== "movie" && ref.kind !== "episode")) {
    return [];
  }
  const scope: PlaybackSeasonScope = {
    accountId, tmdbId: ref.tmdbId,
    mediaType: ref.kind === "movie" ? "movie" : ref.mediaType,
    ...(ref.kind === "episode" ? { seasonNumber: ref.seasonNumber } : {}),
  };
  const [matchingStates, storages, driveOrderRaw] = await Promise.all([
    repo.listPlaybackSeasons
      ? repo.listPlaybackSeasons(scope)
      : repo.listTrackedSeasonStates({ accountId, connectedStorageId: null }).then(states =>
          states.filter(({ title, season }) => title.tmdbId === scope.tmdbId && title.type === scope.mediaType &&
            (scope.seasonNumber == null || season.seasonNumber === scope.seasonNumber))),
    repo.listConnectedStorages(accountId),
    repo.getAccountSetting(accountId, DRIVE_ORDER_SETTING_KEY),
  ]);
  if (matchingStates.length === 0) return [];

  let driveOrder: string[] = [];
  if (driveOrderRaw) {
    try {
      const parsed: unknown = JSON.parse(driveOrderRaw);
      if (Array.isArray(parsed)) driveOrder = parsed.filter((v): v is string => typeof v === "string");
    } catch {
      driveOrder = [];
    }
  }
  const orderedStorages = sortDrivesByOrder(storages, driveOrder);
  const driveRank = new Map<string, number>();
  orderedStorages.forEach((s, idx) => driveRank.set(s.id, idx));
  const storagesById = new Map<string, ConnectedStorage>(orderedStorages.map((s) => [s.id, s]));

  const distinctSeasonIds = [...new Set(matchingStates.map((st) => st.season.id))];
  const rawCopies: EpisodeCopy[] =
    distinctSeasonIds.length > 0 && repo.listEpisodeCopiesForSeasons
      ? await repo.listEpisodeCopiesForSeasons(distinctSeasonIds)
      : distinctSeasonIds.length > 0 && repo.listEpisodeCopies
        ? (await Promise.all(distinctSeasonIds.map((id) => repo.listEpisodeCopies!(id)))).flat()
        : [];

  const targetCodes = new Set<string>();
  if (ref.kind === "movie") {
    targetCodes.add("S01E01");
    for (const st of matchingStates) {
      for (const ep of st.episodes) {
        if (ep.obtained) targetCodes.add(ep.episodeCode);
      }
    }
    for (const c of rawCopies) {
      if (c.fileStatus !== "missing_on_drive" && c.fileIds.length > 0) targetCodes.add(c.episodeCode);
    }
  } else {
    for (const st of matchingStates) {
      for (const ep of st.episodes) {
        if (!ep.obtained) continue;
        try {
          if (episodePartsFromCode(ep.episodeCode).episodeNumber === ref.episodeNumber) {
            targetCodes.add(ep.episodeCode);
          }
        } catch {
          // ignore unparseable episode codes
        }
      }
    }
    for (const c of rawCopies) {
      try {
        if (episodePartsFromCode(c.episodeCode).episodeNumber === ref.episodeNumber) {
          targetCodes.add(c.episodeCode);
        }
      } catch {
        // ignore unparseable episode codes
      }
    }
  }

  const seen = new Set<string>();
  const authoritativeCopies = new Set<string>();
  const out: PlayableCopy[] = [];
  for (const c of rawCopies) {
    if (!targetCodes.has(c.episodeCode)) continue;
    if (supersedesLegacyFiles(c)) authoritativeCopies.add(`${c.episodeCode}::${c.storageId}`);
    if (c.fileStatus === "missing_on_drive") continue;
    const storage = storagesById.get(c.storageId);
    if (!storage) continue;
    for (const fileId of c.fileIds) {
      if (!fileId) continue;
      const dedupKey = `${storage.id}::${fileId}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      out.push({
        storage,
        trackedSeasonId: c.trackedSeasonId,
        episodeCode: c.episodeCode,
        fileId,
        directoryId: resolveDirectoryIdForCopy(matchingStates, c.trackedSeasonId, storage.id),
        sizeBytes: c.sizeBytes,
        quality: c.quality,
        recordedAt: c.recordedAt,
        subtitleFiles: c.subtitleFiles ?? [],
        bindingSource: c.bindingSource ?? null,
      });
    }
  }
  for (const st of matchingStates) {
    if (!st.connectedStorageId) continue;
    const storage = storagesById.get(st.connectedStorageId);
    if (!storage) continue;
    for (const ep of st.episodes) {
      if (!ep.obtained || !targetCodes.has(ep.episodeCode)) continue;
      if (authoritativeCopies.has(`${ep.episodeCode}::${st.connectedStorageId}`)) continue;
      for (const fileId of ep.verifiedFileIds) {
        if (!fileId) continue;
        const dedupKey = `${storage.id}::${fileId}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        out.push({
          storage,
          trackedSeasonId: st.season.id,
          episodeCode: ep.episodeCode,
          fileId,
          directoryId: resolveDirectoryIdForCopy(matchingStates, st.season.id, storage.id),
          sizeBytes: null,
          quality: st.season.qualityPreference || null,
          recordedAt: storage.createdAt,
        });
      }
    }
  }
  const hasCustomOrder = driveOrder.length > 0;
  return out.sort((a, b) => {
    const activeA = a.storage.status === "active" ? 0 : 1;
    const activeB = b.storage.status === "active" ? 0 : 1;
    if (activeA !== activeB) return activeA - activeB;
    if (hasCustomOrder) {
      const rankA = driveRank.get(a.storage.id) ?? 9999;
      const rankB = driveRank.get(b.storage.id) ?? 9999;
      if (rankA !== rankB) return rankA - rankB;
    } else {
      const redirA = REDIRECT_PRIORITY_PROVIDERS.has(a.storage.provider) ? 0 : 1;
      const redirB = REDIRECT_PRIORITY_PROVIDERS.has(b.storage.provider) ? 0 : 1;
      if (redirA !== redirB) return redirA - redirB;
      const rankA = driveRank.get(a.storage.id) ?? 9999;
      const rankB = driveRank.get(b.storage.id) ?? 9999;
      if (rankA !== rankB) return rankA - rankB;
    }
    const sizeA = a.sizeBytes ?? 0;
    const sizeB = b.sizeBytes ?? 0;
    if (sizeA !== sizeB) return sizeB - sizeA;
    return b.recordedAt.localeCompare(a.recordedAt);
  });
}

// ── Emby DTO Builders ────────────────────────────────────────────────────────

function shortBrandLabel(storage: ConnectedStorage): string {
  if (storage.label?.trim()) return storage.label.trim();
  if (isRegisteredStorageProvider(storage.provider)) {
    return getStorageBrand(storage.provider).label;
  }
  return storage.provider;
}

function computeExactBitrate(sizeBytes: number | null, durationTicks: number): number | undefined {
  if (sizeBytes === null || sizeBytes <= 0 || durationTicks <= 0) return undefined;
  const durationSec = durationTicks / EMBY_TICKS_PER_SECOND;
  if (durationSec <= 0) return undefined;
  const bps = Math.round((sizeBytes * 8) / durationSec);
  return Number.isFinite(bps) && bps > 0 ? bps : undefined;
}

function buildMediaSourceDto(
  itemId: string,
  copy: PlayableCopy,
  accountId: string,
  masterToken: string,
  durationTicks: number,
  nowMs?: number,
  directoryMeta?: CopyDirectoryMetadata,
): Record<string, unknown> {
  const msId = encodeEmbyMediaSourceId(copy.storage.id, copy.fileId);
  const labelParts = [`[${shortBrandLabel(copy.storage)}]`];
  if (copy.quality) labelParts.push(copy.quality);
  if (copy.sizeBytes !== null && copy.sizeBytes > 0) labelParts.push(formatByteSize(copy.sizeBytes));
  const deliveryHint = REDIRECT_PRIORITY_PROVIDERS.has(copy.storage.provider) ? "直链" : "代理";
  labelParts.push(deliveryHint);
  const name = labelParts.join(" · ");
  // Issue a short-lived, item-scoped playback token so stream/subtitle URLs in DTOs or player history
  // cannot be reused to access other items or browse the account's full library.
  const playbackToken = createVirtualEmbyPlaybackToken({
    accountId,
    itemId,
    masterToken,
    ...(nowMs !== undefined ? { nowMs } : {}),
  });
  // Keep stream and subtitle paths relative to the Emby API base URL (without `/emby`)
  // so clients configured with `http://host:3300/emby` (e.g. 网易爆米花) don't produce
  // `/emby/emby/Videos/...`; root-base clients continue working via proxy/ingress rewrites.
  const streamPath = `/Videos/${itemId}/stream?Static=true&MediaSourceId=${encodeURIComponent(msId)}&api_key=${encodeURIComponent(playbackToken)}`;
  // Only report Bitrate when real durationTicks is known and Container when the real filename
  // was observed in the drive directory; never fabricate codec/resolution tracks.
  const bitrate = computeExactBitrate(copy.sizeBytes, durationTicks);
  const subtitles = directoryMeta?.subtitles ?? [];
  const mediaStreams = subtitles.map((sub) => ({
    Type: "Subtitle",
    Index: sub.index,
    Codec: sub.codec,
    Language: sub.language,
    Title: sub.title,
    DisplayTitle: sub.displayTitle,
    IsDefault: sub.isDefault,
    IsForced: sub.isForced,
    ...(sub.isHearingImpaired ? { IsHearingImpaired: true } : {}),
    IsExternal: true,
    IsTextSubtitleStream: sub.isText,
    SupportsExternalStream: true,
    DeliveryMethod: "External",
    DeliveryUrl: `/Videos/${itemId}/${encodeURIComponent(msId)}/Subtitles/${sub.index}/0/Stream.${sub.ext}?api_key=${encodeURIComponent(playbackToken)}&subFileId=${encodeURIComponent(sub.fileId)}`,
    IsExternalUrl: false,
    Path: sub.fileName,
  }));
  const defaultSub = subtitles.find((s) => s.isDefault);

  return {
    Protocol: "Http",
    Id: msId,
    Path: streamPath,
    Type: "Default",
    ...(directoryMeta?.container ? { Container: directoryMeta.container } : {}),
    Size: copy.sizeBytes ?? undefined,
    ...(bitrate !== undefined ? { Bitrate: bitrate } : {}),
    Name: name,
    IsRemote: false,
    RunTimeTicks: durationTicks > 0 ? durationTicks : undefined,
    SupportsTranscoding: false,
    SupportsDirectStream: true,
    SupportsDirectPlay: true,
    IsInfiniteStream: false,
    RequiresOpening: false,
    RequiresClosing: false,
    SupportsProbing: true,
    DirectStreamUrl: streamPath,
    ...(defaultSub ? { DefaultSubtitleStreamIndex: defaultSub.index } : {}),
    MediaStreams: mediaStreams,
    Formats: [],
    RequiredHttpHeaders: {},
    ReadAtNativeFramerate: false,
  };
}

function buildUserDataDto(progress: PlaybackProgress | null, unplayedItemCount?: number): Record<string, unknown> {
  const positionTicks = progress?.positionTicks ?? 0;
  const durationTicks = progress?.durationTicks ?? 0;
  const played = progress?.played ?? false;
  const playedPercentage =
    durationTicks > 0 && positionTicks > 0
      ? Math.min(100, Math.round((positionTicks / durationTicks) * 1000) / 10)
      : undefined;
  return {
    PlaybackPositionTicks: positionTicks,
    PlayCount: progress?.playCount ?? 0,
    IsFavorite: false,
    Played: played,
    ...(playedPercentage !== undefined ? { PlayedPercentage: playedPercentage } : {}),
    ...(progress?.lastPlayedAt ? { LastPlayedDate: progress.lastPlayedAt } : {}),
    ...(unplayedItemCount !== undefined ? { UnplayedItemCount: unplayedItemCount } : {}),
  };
}

function folderUserData(episodeCount: number, unplayedCount: number) {
  return { ...buildUserDataDto(null, unplayedCount), Played: episodeCount > 0 && unplayedCount === 0 };
}

const SAFE_TMDB_IMAGE_PATH_RE = /^\/[A-Za-z0-9._-]+\.(?:jpg|jpeg|png|webp)$/i;

/** Mint a stateless, self-contained, HMAC-authenticated TMDB image tag bound to an explicit
 *  domain prefix (e.g. `libcover:${serverId}:${library}` or `person:${serverId}:${personId}`)
 *  so any web worker (including after restarts) can verify and redirect in O(1) without
 *  process-local state or cross-account database scans. */
function issueSignedTmdbImageTag(
  imageSecret: string,
  domainPrefix: string,
  imagePath: string,
): string | undefined {
  const normalized = imagePath.startsWith("/") ? imagePath : `/${imagePath}`;
  if (!SAFE_TMDB_IMAGE_PATH_RE.test(normalized)) return undefined;
  const encodedPath = Buffer.from(normalized, "utf8").toString("base64url");
  const sig = createHmac("sha256", imageSecret)
    .update(`${domainPrefix}:${normalized}`)
    .digest("hex")
    .slice(0, 16);
  return `${encodedPath}.${sig}`;
}

function verifySignedTmdbImageTag(
  imageSecret: string,
  domainPrefix: string,
  tag: string,
): string | null {
  const dot = tag.indexOf(".");
  if (dot <= 0 || dot !== tag.lastIndexOf(".")) return null;
  const encodedPath = tag.slice(0, dot);
  const sig = tag.slice(dot + 1);
  if (!/^[0-9a-f]{16}$/i.test(sig) || !/^[A-Za-z0-9_-]{1,128}$/.test(encodedPath)) return null;
  let decodedPath: string;
  try {
    decodedPath = Buffer.from(encodedPath, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (
    !SAFE_TMDB_IMAGE_PATH_RE.test(decodedPath) ||
    Buffer.from(decodedPath, "utf8").toString("base64url") !== encodedPath
  ) {
    return null;
  }
  const expectedSig = createHmac("sha256", imageSecret)
    .update(`${domainPrefix}:${decodedPath}`)
    .digest("hex")
    .slice(0, 16);
  if (!safeTokenEquals(sig.toLowerCase(), expectedSig)) return null;
  return decodedPath;
}

function issueLibraryCoverTag(
  serverId: string,
  imageSecret: string,
  library: "movies" | "tv" | "anime",
  coverImagePath: string,
): string | undefined {
  // Preserves exact original MAC input `libcover:${serverId}:${library}:${normalized}` for seamless rolling deploys.
  return issueSignedTmdbImageTag(imageSecret, `libcover:${serverId}:${library}`, coverImagePath);
}

function verifyLibraryCoverTag(
  serverId: string,
  imageSecret: string,
  library: "movies" | "tv" | "anime",
  tag: string,
): string | null {
  return verifySignedTmdbImageTag(imageSecret, `libcover:${serverId}:${library}`, tag);
}

function issuePersonImageTag(
  serverId: string,
  imageSecret: string,
  personId: number,
  profilePath: string,
): string | undefined {
  return issueSignedTmdbImageTag(imageSecret, `person:${serverId}:${personId}`, profilePath);
}

function verifyPersonImageTag(
  serverId: string,
  imageSecret: string,
  personId: number,
  tag: string,
): string | null {
  return verifySignedTmdbImageTag(imageSecret, `person:${serverId}:${personId}`, tag);
}

const GENRE_ITEM_ID_RE = /^genre_[0-9a-f]{12}$/i;

const EN_TV_GENRE_TO_ZH: Readonly<Record<string, string>> = {
  "action & adventure": "动作冒险",
  "sci-fi & fantasy": "科幻奇幻",
  "war & politics": "战争政治",
};

function normalizeVirtualEmbyGenreName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return EN_TV_GENRE_TO_ZH[trimmed.toLowerCase()] ?? trimmed;
}

/** Resolve localized genre labels for a catalog title with zero network calls:
 *  prefers cached `enrichment.genres` (normalizing TMDB's untranslated English TV
 *  labels for 10759/10765/10768 to match `TMDB_GENRES_ZH_V1.tv`), falling back to
 *  `title.genres` / `enrichment.genreIds` mapped via `TMDB_GENRES_ZH_V1`. */
export function resolveTitleGenres(
  title: MediaTitle,
  enrichment: TmdbTitleEnrichment | null | undefined,
): string[] {
  if (enrichment && enrichment.genres.length > 0) {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of enrichment.genres) {
      const name = normalizeVirtualEmbyGenreName(raw);
      if (name && !seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
    if (out.length > 0) return out;
  }
  const sourceIds =
    normalizeGenreIds(title.genres) !== undefined
      ? title.genres!
      : normalizeGenreIds(enrichment?.genreIds) !== undefined
        ? enrichment!.genreIds!
        : undefined;
  if (!sourceIds || sourceIds.length === 0) return [];
  const primaryDict = TMDB_GENRES_ZH_V1[title.type === "movie" ? "movie" : "tv"];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of sourceIds) {
    const raw = primaryDict[id] ?? TMDB_GENRES_ZH_V1.movie[id] ?? TMDB_GENRES_ZH_V1.tv[id];
    if (!raw) continue;
    const name = normalizeVirtualEmbyGenreName(raw);
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function issueGenreCoverTag(
  serverId: string,
  imageSecret: string,
  genreId: string,
  coverImagePath: string,
): string | undefined {
  return issueSignedTmdbImageTag(imageSecret, `genrecover:${serverId}:${genreId.toLowerCase()}`, coverImagePath);
}

function verifyGenreCoverTag(
  serverId: string,
  imageSecret: string,
  genreId: string,
  tag: string,
): string | null {
  return verifySignedTmdbImageTag(imageSecret, `genrecover:${serverId}:${genreId.toLowerCase()}`, tag);
}

function deterministicNamedId(prefix: string, name: string): string {
  return `${prefix}_${createHash("sha256").update(name).digest("hex").slice(0, 12)}`;
}

function buildCinemaMetadataFields(
  enrichment: TmdbTitleEnrichment | null | undefined,
  dtoCtx: Pick<DtoContext, "serverId" | "imageSecret">,
  title?: MediaTitle,
): Record<string, unknown> {
  const genres = title
    ? resolveTitleGenres(title, enrichment)
    : (enrichment?.genres ?? [])
        .map(normalizeVirtualEmbyGenreName)
        .filter((g, idx, arr) => g.length > 0 && arr.indexOf(g) === idx);
  if (!enrichment && genres.length === 0) return {};
  const out: Record<string, unknown> = {};
  if (enrichment?.voteAverage !== undefined && enrichment.voteAverage > 0) {
    out["CommunityRating"] = enrichment.voteAverage;
  }
  if (enrichment?.tagline) {
    out["Taglines"] = [enrichment.tagline];
  }
  if (genres.length > 0) {
    out["Genres"] = genres;
    out["GenreItems"] = genres.map((name) => ({
      Name: name,
      Id: deterministicNamedId("genre", name),
    }));
  }
  if (enrichment) {
    if (enrichment.studios.length > 0) {
      out["Studios"] = enrichment.studios.map((name) => ({
        Name: name,
        Id: deterministicNamedId("studio", name),
      }));
    }
    if (enrichment.people.length > 0) {
      out["People"] = enrichment.people.map((person: TmdbEnrichedPerson) => {
        const primaryImageTag = person.profilePath
          ? issuePersonImageTag(dtoCtx.serverId, dtoCtx.imageSecret, person.id, person.profilePath)
          : undefined;
        return {
          Name: person.name,
          Id: buildEmbyItemId({ kind: "person", personId: person.id }),
          ...(person.role ? { Role: person.role } : {}),
          Type: person.type,
          ...(primaryImageTag ? { PrimaryImageTag: primaryImageTag } : {}),
        };
      });
    }
  }
  return out;
}

function effectiveDurationTicksForMovie(movie: CatalogMovie): number {
  const recorded = movie.progress?.durationTicks ?? 0;
  if (recorded > 0) return recorded;
  if (movie.enrichment?.runtimeMinutes && movie.enrichment.runtimeMinutes > 0) {
    return movie.enrichment.runtimeMinutes * 60 * EMBY_TICKS_PER_SECOND;
  }
  return 0;
}

function effectiveDurationTicksForEpisode(episode: CatalogEpisode): number {
  const recorded = episode.progress?.durationTicks ?? 0;
  if (recorded > 0) return recorded;
  if (episode.runtimeMinutes && episode.runtimeMinutes > 0) {
    return episode.runtimeMinutes * 60 * EMBY_TICKS_PER_SECOND;
  }
  return 0;
}

function imageTagHash(imagePath: string): string {
  return createHash("md5").update(imagePath).digest("hex").slice(0, 12);
}

function imageTagsFor(posterPath: string | null | undefined, backdropPath: string | null | undefined): {
  ImageTags: Record<string, string>;
  BackdropImageTags: string[];
} {
  const ImageTags: Record<string, string> = {};
  if (posterPath) {
    ImageTags["Primary"] = imageTagHash(posterPath);
  }
  const thumbSource = backdropPath ?? posterPath;
  if (thumbSource) {
    ImageTags["Thumb"] = imageTagHash(thumbSource);
  }
  const BackdropImageTags = backdropPath ? [imageTagHash(backdropPath)] : [];
  return { ImageTags, BackdropImageTags };
}

function parentSeriesImages({ seriesId, seriesImages }: CatalogSeason | CatalogEpisode) {
  const { ImageTags: { Primary, Thumb }, BackdropImageTags } = seriesImages;
  return {
    ...(Primary ? { SeriesPrimaryImageTag: Primary } : {}),
    ...(Thumb ? { ParentThumbImageTag: Thumb, ParentThumbItemId: seriesId } : {}),
    ...(BackdropImageTags.length ? { ParentBackdropImageTags: BackdropImageTags, ParentBackdropItemId: seriesId } : {}),
  };
}

function buildLibraryDto(
  library: "movies" | "tv" | "anime",
  dtoCtx: Pick<DtoContext, "serverId" | "imageSecret">,
  childCount: number,
  coverImagePath?: string | null,
): Record<string, unknown> {
  const meta =
    library === "movies"
      ? { id: EMBY_LIBRARY_IDS.movies, name: "电影", collectionType: "movies" }
      : library === "tv"
        ? { id: EMBY_LIBRARY_IDS.tv, name: "剧集", collectionType: "tvshows" }
        : { id: EMBY_LIBRARY_IDS.anime, name: "动漫", collectionType: "tvshows" };
  const coverTag = coverImagePath
    ? issueLibraryCoverTag(dtoCtx.serverId, dtoCtx.imageSecret, library, coverImagePath)
    : undefined;
  return {
    Name: meta.name,
    ServerId: dtoCtx.serverId,
    Id: meta.id,
    IsFolder: true,
    Type: "CollectionFolder",
    CollectionType: meta.collectionType,
    ChildCount: childCount,
    ImageTags: coverTag ? { Primary: coverTag } : {},
    BackdropImageTags: coverTag ? [coverTag] : [],
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false },
  };
}

interface CatalogGenreEntry {
  id: string;
  name: string;
  movieCount: number;
  seriesCount: number;
  episodeCount: number;
  coverPath: string | null;
}

function buildGenreDto(
  entry: CatalogGenreEntry,
  dtoCtx: Pick<DtoContext, "serverId" | "imageSecret">,
): Record<string, unknown> {
  const coverTag = entry.coverPath
    ? issueGenreCoverTag(dtoCtx.serverId, dtoCtx.imageSecret, entry.id, entry.coverPath)
    : undefined;
  return {
    Name: entry.name,
    SortName: entry.name,
    ServerId: dtoCtx.serverId,
    Id: entry.id,
    Type: "Genre",
    IsFolder: true,
    ChildCount: entry.movieCount + entry.seriesCount,
    MovieCount: entry.movieCount,
    SeriesCount: entry.seriesCount,
    EpisodeCount: entry.episodeCount,
    ImageTags: coverTag ? { Primary: coverTag, Thumb: coverTag } : {},
    BackdropImageTags: coverTag ? [coverTag] : [],
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false },
  };
}

interface DtoContext {
  serverId: string;
  imageSecret: string;
  accountId: string;
  token: string;
  nowMs: number;
}

function buildMovieDto(
  movie: CatalogMovie,
  dtoCtx: DtoContext,
  metadataByCopyKey?: ReadonlyMap<string, CopyDirectoryMetadata>,
): Record<string, unknown> {
  const durationTicks = effectiveDurationTicksForMovie(movie);
  const images = imageTagsFor(movie.title.posterPath, movie.title.backdropPath);
  const mediaSources = movie.copies.map((c) =>
    buildMediaSourceDto(
      movie.id,
      c,
      dtoCtx.accountId,
      dtoCtx.token,
      durationTicks,
      dtoCtx.nowMs,
      metadataByCopyKey?.get(`${c.storage.id}::${c.fileId}`),
    ),
  );
  const firstMeta = movie.copies[0]
    ? metadataByCopyKey?.get(`${movie.copies[0].storage.id}::${movie.copies[0].fileId}`)
    : undefined;
  const releaseDate = movie.title.releaseDate || movie.enrichment?.releaseDate;
  return {
    Name: movie.title.title,
    OriginalTitle: movie.title.originalTitle || movie.title.title,
    SortName: movie.title.title,
    ServerId: dtoCtx.serverId,
    Id: movie.id,
    ParentId: EMBY_LIBRARY_IDS.movies,
    Type: "Movie",
    MediaType: "Video",
    IsFolder: false,
    ProductionYear: movie.title.year || undefined,
    PremiereDate: releaseDate ? `${releaseDate.slice(0, 10)}T00:00:00.000Z` : undefined,
    DateCreated: movie.recordedAt || undefined,
    Overview: movie.title.overview || movie.enrichment?.overview || undefined,
    ProviderIds: { Tmdb: String(movie.tmdbId) },
    RunTimeTicks: durationTicks > 0 ? durationTicks : undefined,
    ...(firstMeta?.container ? { Container: firstMeta.container } : {}),
    HasSubtitles: movie.copies.some(
      (c) => (metadataByCopyKey?.get(`${c.storage.id}::${c.fileId}`)?.subtitles.length ?? 0) > 0,
    )
      ? true
      : undefined,
    CanDownload: true,
    ...buildCinemaMetadataFields(movie.enrichment, dtoCtx, movie.title),
    ...images,
    MediaSources: mediaSources,
    UserData: buildUserDataDto(movie.progress),
  };
}

function buildSeriesDto(
  series: CatalogSeries,
  dtoCtx: Pick<DtoContext, "serverId" | "imageSecret">,
): Record<string, unknown> {
  const images = imageTagsFor(series.title.posterPath, series.title.backdropPath);
  const allEpisodes = series.seasons.flatMap((s) => s.episodes);
  const unplayedCount = allEpisodes.filter((e) => !e.progress?.played).length;
  const embyStatus = mapTmdbSeriesStatusToEmby(series.enrichment?.status);
  const releaseDate = series.title.releaseDate || series.enrichment?.releaseDate;
  const runtimeTicks =
    series.enrichment?.runtimeMinutes && series.enrichment.runtimeMinutes > 0
      ? series.enrichment.runtimeMinutes * 60 * EMBY_TICKS_PER_SECOND
      : undefined;
  return {
    Name: series.title.title,
    OriginalTitle: series.title.originalTitle || series.title.title,
    SortName: series.title.title,
    ServerId: dtoCtx.serverId,
    Id: series.id,
    ParentId: series.mediaType === "anime" ? EMBY_LIBRARY_IDS.anime : EMBY_LIBRARY_IDS.tv,
    Type: "Series",
    IsFolder: true,
    ProductionYear: series.title.year || undefined,
    PremiereDate: releaseDate ? `${releaseDate.slice(0, 10)}T00:00:00.000Z` : undefined,
    DateCreated: series.recordedAt || undefined,
    Overview: series.title.overview || series.enrichment?.overview || undefined,
    ...(embyStatus ? { Status: embyStatus } : {}),
    ...(runtimeTicks !== undefined ? { RunTimeTicks: runtimeTicks } : {}),
    ProviderIds: { Tmdb: String(series.tmdbId) },
    ChildCount: series.seasons.length,
    RecursiveItemCount: allEpisodes.length,
    ...buildCinemaMetadataFields(series.enrichment, dtoCtx, series.title),
    ...images,
    UserData: folderUserData(allEpisodes.length, unplayedCount),
  };
}

function buildSeasonDto(season: CatalogSeason, serverId: string): Record<string, unknown> {
  const images = imageTagsFor(season.posterPath, season.backdropPath);
  const unplayedCount = season.episodes.filter((e) => !e.progress?.played).length;
  return {
    Name: season.name,
    ServerId: serverId,
    Id: season.id,
    SeriesId: season.seriesId,
    SeriesName: season.seriesName,
    ParentId: season.seriesId,
    IndexNumber: season.seasonNumber,
    Type: "Season",
    IsFolder: true,
    ChildCount: season.episodes.length,
    ...(season.overview ? { Overview: season.overview } : {}),
    ...(season.airDate ? { PremiereDate: `${season.airDate.slice(0, 10)}T00:00:00.000Z` } : {}),
    DateCreated: season.recordedAt || undefined,
    ...images,
    ...parentSeriesImages(season),
    UserData: folderUserData(season.episodes.length, unplayedCount),
  };
}

function buildEpisodeDto(
  episode: CatalogEpisode,
  dtoCtx: DtoContext,
  metadataByCopyKey?: ReadonlyMap<string, CopyDirectoryMetadata>,
): Record<string, unknown> {
  const durationTicks = effectiveDurationTicksForEpisode(episode);
  // Prefer the episode's own 16:9 TMDB still as Primary + Thumb artwork when available.
  const images = episode.stillPath
    ? {
        ImageTags: imageTagsFor(episode.stillPath, null).ImageTags,
        BackdropImageTags: episode.seriesImages.BackdropImageTags,
      }
    : episode.seriesImages;
  const mediaSources = episode.copies.map((c) =>
    buildMediaSourceDto(
      episode.id,
      c,
      dtoCtx.accountId,
      dtoCtx.token,
      durationTicks,
      dtoCtx.nowMs,
      metadataByCopyKey?.get(`${c.storage.id}::${c.fileId}`),
    ),
  );
  const firstMeta = episode.copies[0]
    ? metadataByCopyKey?.get(`${episode.copies[0].storage.id}::${episode.copies[0].fileId}`)
    : undefined;
  return {
    Name: episode.name,
    ServerId: dtoCtx.serverId,
    Id: episode.id,
    SeriesId: episode.seriesId,
    SeriesName: episode.seriesName,
    SeasonId: episode.seasonId,
    SeasonName: `第 ${episode.seasonNumber} 季`,
    ParentId: episode.seasonId,
    ParentIndexNumber: episode.seasonNumber,
    IndexNumber: episode.episodeNumber,
    Type: "Episode",
    MediaType: "Video",
    IsFolder: false,
    ...(episode.overview ? { Overview: episode.overview } : {}),
    ...(episode.communityRating !== null && episode.communityRating > 0
      ? { CommunityRating: episode.communityRating }
      : {}),
    PremiereDate: episode.airDate ? `${episode.airDate.slice(0, 10)}T00:00:00.000Z` : undefined,
    DateCreated: episode.recordedAt || undefined,
    RunTimeTicks: durationTicks > 0 ? durationTicks : undefined,
    ...(firstMeta?.container ? { Container: firstMeta.container } : {}),
    HasSubtitles: episode.copies.some(
      (c) => (metadataByCopyKey?.get(`${c.storage.id}::${c.fileId}`)?.subtitles.length ?? 0) > 0,
    )
      ? true
      : undefined,
    CanDownload: true,
    ...images,
    ...parentSeriesImages(episode),
    MediaSources: mediaSources,
    UserData: buildUserDataDto(episode.progress),
  };
}

function buildUserDto(account: Account, serverId: string): Record<string, unknown> {
  const userId = embyUserIdForAccount(account.id);
  return {
    Name: account.username,
    ServerId: serverId,
    Id: userId,
    HasPassword: true,
    HasConfiguredPassword: true,
    HasConfiguredEasyPassword: false,
    EnableAutoLogin: false,
    Policy: {
      IsAdministrator: account.isOwner,
      IsHidden: false,
      IsDisabled: false,
      EnableUserPreferenceAccess: true,
      EnableRemoteControlOfOtherUsers: false,
      EnableSharedDeviceControl: false,
      EnableRemoteAccess: true,
      EnableLiveTvManagement: false,
      EnableLiveTvAccess: false,
      EnableMediaPlayback: true,
      EnableAudioPlaybackTranscoding: false,
      EnableVideoPlaybackTranscoding: false,
      EnablePlaybackRemuxing: false,
      EnableContentDeletion: false,
      EnableContentDownloading: true,
      EnableAllFolders: true,
      EnableAllChannels: true,
      EnableAllDevices: true,
    },
    Configuration: {
      PlayDefaultAudioTrack: true,
      DisplayMissingEpisodes: false,
      SubtitleMode: "Default",
      HidePlayedInLatest: false,
      RememberAudioSelections: true,
      RememberSubtitleSelections: true,
      EnableNextEpisodeAutoPlay: true,
    },
  };
}

// ── Main Virtual Emby HTTP Dispatcher ────────────────────────────────────────

export async function resolveDriveSubtitleForWebPlayer(input: {
  accountId: string;
  itemId: string;
  storageId: string;
  videoFileId: string;
  subFileId: string;
  ctx: VirtualEmbyContext;
  allowProxyStreams: boolean;
}): Promise<{ ok: true; link: DriveDownloadLink; storage: ConnectedStorage; fileName: string; ext: SubtitleFormatSpec["ext"] } | { ok: false; status: 400 | 403 | 404 | 502 | 503; error: string }> {
  const ref = parseEmbyItemId(input.itemId);
  if (!ref || (ref.kind !== "movie" && ref.kind !== "episode")) return { ok: false, status: 400, error: "Invalid playback item" };
  const copies = await loadPlayableCopiesForItem(input.ctx.repository, input.accountId, input.itemId);
  const copy = copies.find((entry) => entry.storage.id === input.storageId && entry.fileId === input.videoFileId);
  if (!copy) return { ok: false, status: 404, error: "Playback copy not found" };
  if (!input.allowProxyStreams && !isDirectRedirectProvider(copy.storage.provider)) return { ok: false, status: 403, error: PRIVATE_PLAYBACK_REQUIRED };
  let fileName: string | undefined;
  let ext: SubtitleFormatSpec["ext"] | undefined;
  const bound = copy.subtitleFiles?.find((file) => file.fileId === input.subFileId);
  if (bound) { fileName = bound.name; ext = getSubtitleFormatSpec(bound.name)?.ext; }
  if (!fileName || !ext) {
    if (!input.ctx.listDirectoryTree || !copy.directoryId || copy.storage.status !== "active") return { ok: false, status: 404, error: "Subtitle not found" };
    try {
      const tree = await input.ctx.listDirectoryTree({ storage: copy.storage, directoryId: copy.directoryId, maxDepth: 3 });
      if (!tree) return { ok: false, status: 503, error: "Subtitle directory is temporarily unavailable" };
      const discovered = discoverCopyDirectoryMetadata({ tree, videoFileId: copy.fileId, kind: ref.kind, ...(ref.kind === "episode" ? { seasonNumber: ref.seasonNumber, episodeCode: copy.episodeCode } : {}), boundSubtitleFileIds: copy.subtitleFiles?.map((file) => file.fileId) ?? [], bindingSource: copy.bindingSource ?? null });
      const candidate = discovered.subtitles.find((subtitle) => subtitle.fileId === input.subFileId);
      if (!candidate) return { ok: false, status: 404, error: "Subtitle is not attached to this playback copy" };
      fileName = candidate.fileName; ext = candidate.ext;
    } catch { return { ok: false, status: 502, error: "Unable to verify subtitle ownership" }; }
  }
  try {
    const link = await input.ctx.resolveDownloadLink({ storage: copy.storage, fileId: input.subFileId });
    return { ok: true, link, storage: copy.storage, fileName, ext };
  } catch (error) {
    if (isDriveFileNotFoundError(error)) {
      return { ok: false, status: 404, error: "External subtitle file no longer exists on drive" };
    }
    return { ok: false, status: 502, error: "Unable to resolve subtitle download" };
  }
}

/** Resolve exactly one signed title for the local player. This entry point never
 * dispatches server routes, creates a server identity or accepts master tokens. */
export async function resolveScopedPlayback(
  input: {
    itemId: string;
    ticket: string;
    mediaSourceId?: string | undefined;
    strictSource?: boolean | undefined;
    userAgent?: string | undefined;
    excludeCopyKeys?: ReadonlySet<string>;
  },
  ctx: VirtualEmbyContext,
) {
  const now = ctx.now?.() ?? new Date().toISOString();
  const account = await verifyVirtualEmbyPlaybackToken({
    repo: ctx.repository, itemId: input.itemId, token: input.ticket, nowMs: Date.parse(now),
  });
  if (!account) return { kind: "json" as const, status: 401, body: { error: "Invalid playback ticket" } };
  const copies = await loadPlayableCopiesForItem(ctx.repository, account.id, input.itemId);
  return handleVideoStream(copies, input.itemId, input.mediaSourceId, input.userAgent, ctx, now,
    input.excludeCopyKeys, ctx.allowProxyStreams, input.strictSource);
}

export async function handleVirtualEmbyRequest(
  req: VirtualEmbyRequest,
  ctx: VirtualEmbyContext,
): Promise<VirtualEmbyResult> {
  const method = req.method.toUpperCase();
  if (method === "OPTIONS") {
    return { kind: "empty", status: 204 };
  }

  if (!(await isVirtualEmbyEnabled(ctx.repository))) {
    return {
      kind: "json",
      status: 404,
      body: { error: "Virtual Emby server is disabled. Enable it in Settings." },
    };
  }

  const segments = normalizeEmbySegments(req.pathSegments);
  const lower = segments.map((s) => s.toLowerCase());
  const serverId = await ensureVirtualEmbyServerId(ctx.repository);
  const nowIso = (ctx.now ?? (() => new Date().toISOString()))();
  const nowMs = Date.parse(nowIso) || Date.now();
  const origin = req.origin ?? "http://localhost:3000";

  // ── 1. Public unauthenticated endpoints ──────────────────────────────────

  if (lower[0] === "system" && lower[1] === "ping") {
    return { kind: "text", status: 200, body: "Emby Server" };
  }

  if (method === "GET" && lower[0] === "system" && lower[1] === "info" && lower[2] === "public") {
    return {
      kind: "json",
      status: 200,
      body: {
        LocalAddress: origin,
        WanAddress: origin,
        LocalAddresses: [origin],
        RemoteAddresses: [origin],
        ServerName: VIRTUAL_EMBY_SERVER_NAME,
        Version: VIRTUAL_EMBY_VERSION,
        ProductName: "Emby Server",
        OperatingSystem: "Linux",
        Id: serverId,
        StartupWizardCompleted: true,
      },
    };
  }

  if (method === "GET" && lower[0] === "branding") {
    if (lower[1] === "configuration") {
      return { kind: "json", status: 200, body: { LoginDisclaimer: "", CustomCss: "" } };
    }
    if (lower[1] === "css" || lower[1] === "css.css") {
      return { kind: "text", status: 200, body: "" };
    }
  }

  if (method === "GET" && lower[0] === "users" && lower[1] === "public") {
    // Never leak usernames publicly; clients present the login form directly.
    return { kind: "json", status: 200, body: [] };
  }

  if (method === "POST" && lower[0] === "users" && lower[1] === "authenticatebyname") {
    return handleAuthenticateByName(req, ctx.repository, serverId, ctx.loginThrottle);
  }

  // Image redirects (Emby clients frequently fetch posters without sending auth headers)
  if (
    (method === "GET" || method === "HEAD") &&
    lower[0] === "items" &&
    segments[1] &&
    lower[2] === "images" &&
    segments[3]
  ) {
    return handleItemImageRequest(
      segments[1],
      segments[3],
      ctx.repository,
      ctx.tmdbImageBaseUrl ?? DEFAULT_TMDB_IMAGE_BASE,
      {
        serverId,
        nowMs,
        ...(req.query.get("tag") ?? req.query.get("Tag")
          ? { tag: (req.query.get("tag") ?? req.query.get("Tag"))! }
          : {}),
      },
    );
  }

  // ── 2. Authenticate all remaining endpoints via Emby token ───────────────

  const isStreamRoute =
    (method === "GET" || method === "HEAD") &&
    Boolean(segments[1]) &&
    ((lower[0] === "videos" &&
      Boolean(lower[2]) &&
      (lower[2] === "stream" ||
        lower[2]!.startsWith("stream.") ||
        lower[2] === "original" ||
        lower[2]!.startsWith("original."))) ||
      (lower[0] === "items" && lower[2] === "download"));

  const isSubtitleRoute =
    (method === "GET" || method === "HEAD") &&
    lower[0] === "videos" &&
    Boolean(segments[1]) &&
    Boolean(segments[2]) &&
    lower[3] === "subtitles" &&
    Boolean(segments[4]) &&
    /^\d+$/.test(segments[4]!) &&
    ((lower.length === 6 && (lower[5] === "stream" || lower[5]!.startsWith("stream."))) ||
      (lower.length === 7 &&
        /^\d+$/.test(lower[5]!) &&
        (lower[6] === "stream" || lower[6]!.startsWith("stream."))));

  const token = extractEmbyToken(req.headers, req.query);
  if (!token) {
    return {
      kind: "json",
      status: 401,
      body: { error: "Access token is required" },
      headers: { "WWW-Authenticate": 'MediaBrowser realm="Mediary Scout"' },
    };
  }

  // Short-lived, item-scoped playback tokens (`pt_...`) are ONLY accepted on the matching
  // stream/download/subtitle route; all other endpoints require the account's master Emby token.
  let account: Account | null = null;
  if (token.startsWith(SCOPED_PLAYBACK_TOKEN_PREFIX)) {
    if ((isStreamRoute || isSubtitleRoute) && segments[1]) {
      account = await verifyVirtualEmbyPlaybackToken({
        repo: ctx.repository,
        token,
        itemId: segments[1],
        nowMs,
      });
    }
  } else {
    account = await authenticateByToken(ctx.repository, token);
  }

  if (!account) {
    return {
      kind: "json",
      status: 401,
      body: { error: "Invalid Emby access token" },
      headers: { "WWW-Authenticate": 'MediaBrowser realm="Mediary Scout"' },
    };
  }

  const allowProxyStreams = ctx.allowProxyStreams ?? true;

  // Fast path for media stream/download requests: resolve only the requested item's
  // playable copies instead of rebuilding the full account catalog on every Range request.
  if (isStreamRoute && segments[1]) {
    const itemId = segments[1];
    const mediaSourceId = req.query.get("MediaSourceId") ?? req.query.get("mediaSourceId") ?? undefined;
    const strictSource = req.query.get("strictSource") === "1";
    const userAgent = req.headers.get("user-agent") ?? undefined;
    const copies = await loadPlayableCopiesForItem(ctx.repository, account.id, itemId);
    // A resume offset belongs to one physical file. When connectivity changes,
    // do not append bytes from a different encode to the player's old stream.
    const range = req.headers.get("range");
    if (!allowProxyStreams && range) {
      const selected = mediaSourceId ? decodeEmbyMediaSourceId(mediaSourceId) : null;
      const requested = selected
        ? copies.find(c => c.storage.id === selected.storageId && c.fileId === selected.fileId)
        : /^bytes=0+-(?:[0-9]+)?$/i.test(range.trim()) ? undefined : copies[0];
      if (requested && !isDirectRedirectProvider(requested.storage.provider)) {
        return { kind: "json", status: 403, body: { error: PRIVATE_PLAYBACK_REQUIRED } };
      }
    }
    return handleVideoStream(
      copies,
      itemId,
      mediaSourceId,
      userAgent,
      ctx,
      nowIso,
      req.excludeCopyKeys,
      allowProxyStreams,
      strictSource,
    );
  }

  // Fast path for external subtitle delivery: authorized against the exact item + MediaSourceId
  // and bounded to real subtitle files verified inside that copy's cloud drive directory.
  if (isSubtitleRoute && segments[1] && segments[2] && segments[4]) {
    const subFileId = req.query.get("subFileId") ?? undefined;
    const rawStartTicks = lower.length === 7 ? lower[5] : undefined;
    const streamSegment = (lower.length === 7 ? lower[6] : lower[5]) ?? "";
    const requestedFormat = streamSegment.startsWith("stream.") ? streamSegment.slice("stream.".length) : undefined;
    return handleSubtitleStream({
      accountId: account.id,
      itemId: segments[1],
      mediaSourceId: segments[2],
      rawIndex: segments[4],
      ...(rawStartTicks !== undefined ? { rawStartTicks } : {}),
      ...(requestedFormat !== undefined ? { requestedFormat } : {}),
      ...(subFileId ? { subFileId } : {}),
      ctx,
      allowProxyStreams,
    });
  }

  // ── 3. Authenticated System / User / Session endpoints ───────────────────

  if (method === "GET" && lower[0] === "system" && lower[1] === "info") {
    return {
      kind: "json",
      status: 200,
      body: {
        LocalAddress: origin,
        WanAddress: origin,
        LocalAddresses: [origin],
        RemoteAddresses: [origin],
        ServerName: VIRTUAL_EMBY_SERVER_NAME,
        Version: VIRTUAL_EMBY_VERSION,
        ProductName: "Emby Server",
        OperatingSystem: "Linux",
        OperatingSystemDisplayName: "Linux",
        Id: serverId,
        HasPendingRestart: false,
        IsShuttingDown: false,
        SupportsLibraryMonitor: false,
        WebSocketPortNumber: 0,
        CanSelfRestart: false,
        CanSelfUpdate: false,
        HasUpdateAvailable: false,
        StartupWizardCompleted: true,
      },
    };
  }

  if (method === "GET" && lower[0] === "system" && lower[1] === "endpoint") {
    return {
      kind: "json",
      status: 200,
      body: {
        IsLocal: allowProxyStreams,
        IsInNetwork: allowProxyStreams,
      },
    };
  }

  if (method === "GET" && lower[0] === "system" && lower[1] === "configuration") {
    return {
      kind: "json",
      status: 200,
      body: {
        EnableUPnP: false,
        PublicPort: 8096,
        IsStartupWizardCompleted: true,
      },
    };
  }

  if (lower[0] === "displaypreferences") {
    if (method === "POST") {
      return { kind: "empty", status: 204 };
    }
    if (method === "GET") {
      return {
        kind: "json",
        status: 200,
        body: {
          Id: segments[1] ?? "usersettings",
          SortBy: "SortName",
          SortOrder: "Ascending",
          Client: "emby",
          CustomPrefs: {},
        },
      };
    }
  }

  if (lower[0] === "sessions") {
    if (method === "GET" && lower.length === 1) {
      return { kind: "json", status: 200, body: [] };
    }
    if (method === "POST" && lower[1] === "capabilities") {
      return { kind: "empty", status: 204 };
    }
    if (method === "POST" && lower[1] === "logout") {
      return { kind: "empty", status: 204 };
    }
    if (method === "POST" && lower[1] === "playing") {
      if (lower[2] === "ping") {
        return { kind: "empty", status: 204 };
      }
      const phase = lower[2] === "stopped" ? "stopped" : lower[2] === "progress" ? "progress" : "start";
      return handlePlaybackReport(phase, req, account.id, ctx, nowIso);
    }
  }

  // Legacy playing item endpoints used by some Jellyfin/Emby clients
  if ((method === "POST" || method === "DELETE") && lower[0] === "users" && lower[2] === "playingitems" && segments[3]) {
    const phase = method === "DELETE" ? "stopped" : lower[4] === "progress" ? "progress" : "start";
    return handlePlaybackReport(phase, req, account.id, ctx, nowIso, segments[3]);
  }

  // Mark Played / Unplayed: POST/DELETE /Users/{uid}/PlayedItems/{itemId}
  if (lower[0] === "users" && lower[2] === "playeditems" && segments[3]) {
    if (method === "POST" || method === "DELETE") {
      return handlePlaybackReport("mark", req, account.id, ctx, nowIso, segments[3]);
    }
  }

  if (method === "GET" && lower[0] === "users" && lower.length === 1) {
    // Only ever expose the authenticated user's own profile (preserves multi-user isolation).
    return { kind: "json", status: 200, body: [buildUserDto(account, serverId)] };
  }

  if (method === "GET" && lower[0] === "users" && lower.length === 2) {
    return { kind: "json", status: 200, body: buildUserDto(account, serverId) };
  }

  // Lightweight empty-collection probe endpoints commonly requested by native players
  // (网易爆米花 / VidHub / Infuse / Yamby / Emby / Jellyfin) on detail screens.
  if (method === "GET") {
    const itemSubResource =
      lower[0] === "items" && segments[1] && lower.length === 3
        ? lower[2]
        : lower[0] === "users" && lower[2] === "items" && segments[3] && lower.length === 5
          ? lower[4]
          : null;
    if (itemSubResource === "thememedia") {
      return {
        kind: "json",
        status: 200,
        body: {
          ThemeVideosResult: { Items: [], TotalRecordCount: 0 },
          ThemeSongsResult: { Items: [], TotalRecordCount: 0 },
          SoundtrackSongsResult: { Items: [], TotalRecordCount: 0 },
        },
      };
    }
    if (
      itemSubResource === "similar" ||
      itemSubResource === "themesongs" ||
      itemSubResource === "themevideos" ||
      itemSubResource === "intros"
    ) {
      return { kind: "json", status: 200, body: { Items: [], TotalRecordCount: 0, StartIndex: 0 } };
    }
    if (
      itemSubResource === "localtrailers" ||
      itemSubResource === "specialfeatures" ||
      itemSubResource === "ancestors" ||
      itemSubResource === "externalidinfos"
    ) {
      return { kind: "json", status: 200, body: [] };
    }
    if ((lower[0] === "movies" || lower[0] === "shows") && segments[1] && lower[2] === "similar") {
      return { kind: "json", status: 200, body: { Items: [], TotalRecordCount: 0, StartIndex: 0 } };
    }
    if (lower[0] === "shows" && lower[1] === "upcoming") {
      return { kind: "json", status: 200, body: { Items: [], TotalRecordCount: 0, StartIndex: 0 } };
    }
    if (lower[0] === "movies" && lower[1] === "recommendations") {
      return { kind: "json", status: 200, body: [] };
    }
    if (lower[0] === "videos" && segments[1] && lower[2] === "additionalparts") {
      return { kind: "json", status: 200, body: { Items: [], TotalRecordCount: 0 } };
    }
  }

  // ── 4. Catalog-backed endpoints ──────────────────────────────────────────

  const [catalog, imageSecret] = await Promise.all([
    ctx.catalogCache
      ? ctx.catalogCache.getOrLoad(
          account.id,
          allowProxyStreams,
          () => loadAccountCatalog(ctx.repository, account.id, { allowProxyStreams }),
          nowMs,
        )
      : loadAccountCatalog(ctx.repository, account.id, { allowProxyStreams }),
    ensureVirtualEmbyImageSecret(ctx.repository),
  ]);
  const dtoCtx: DtoContext = { serverId, imageSecret, accountId: account.id, token, nowMs };

  // Views / MediaFolders / VirtualFolders
  if (
    method === "GET" &&
    ((lower[0] === "users" && lower[2] === "views") ||
      (lower[0] === "library" && (lower[1] === "mediafolders" || lower[1] === "virtualfolders")))
  ) {
    const views = buildLibraryViews(catalog, dtoCtx);
    if (lower[1] === "virtualfolders") {
      return {
        kind: "json",
        status: 200,
        body: views.map((v) => ({
          Name: v["Name"],
          ItemId: v["Id"],
          CollectionType: v["CollectionType"],
          Locations: [],
        })),
      };
    }
    return {
      kind: "json",
      status: 200,
      body: { Items: views, TotalRecordCount: views.length, StartIndex: 0 },
    };
  }

  // Counts: GET /Items/Counts
  if (method === "GET" && lower[0] === "items" && lower[1] === "counts") {
    const movieCount = catalog.movies.length;
    const seriesCount = catalog.tvSeries.length + catalog.animeSeries.length;
    const episodeCount = catalog.episodeById.size;
    return {
      kind: "json",
      status: 200,
      body: {
        MovieCount: movieCount,
        SeriesCount: seriesCount,
        EpisodeCount: episodeCount,
        ArtistCount: 0,
        ProgramCount: 0,
        TrailerCount: 0,
        SongCount: 0,
        AlbumCount: 0,
        MusicVideoCount: 0,
        BoxSetCount: 0,
        BookCount: 0,
        ItemCount: movieCount + seriesCount + episodeCount,
      },
    };
  }

  // Filters: GET /Items/Filters & GET /Items/Filters2 (genre / year / studio filter bar)
  if (method === "GET" && lower[0] === "items" && (lower[1] === "filters" || lower[1] === "filters2")) {
    const parentId = req.query.get("ParentId") ?? req.query.get("parentId") ?? undefined;
    const { genres, studios, years } = collectCatalogFilters(catalog, parentId);
    if (lower[1] === "filters2") {
      return {
        kind: "json",
        status: 200,
        body: {
          Genres: genres.map((name) => ({ Name: name, Id: deterministicNamedId("genre", name) })),
          Studios: studios.map((name) => ({ Name: name, Id: deterministicNamedId("studio", name) })),
          Tags: [],
          OfficialRatings: [],
        },
      };
    }
    return {
      kind: "json",
      status: 200,
      body: {
        Genres: genres,
        Tags: [],
        OfficialRatings: [],
        Years: years,
      },
    };
  }

  // Latest: GET /Users/{uid}/Items/Latest (returns BARE array!)
  if (method === "GET" && lower[0] === "users" && lower[2] === "items" && lower[3] === "latest") {
    const parentId = req.query.get("ParentId") ?? req.query.get("parentId") ?? "";
    const limit = clampLimit(req.query.get("Limit") ?? req.query.get("limit"), 20);
    const items = queryItems(catalog, dtoCtx, {
      ...(parentId ? { parentId } : {}),
      includeItemTypes: parseCsvSet(req.query.get("IncludeItemTypes") ?? req.query.get("includeItemTypes")),
      recursive: false,
      sortBy: "DateCreated",
      sortOrder: "Descending",
    }).slice(0, limit);
    return { kind: "json", status: 200, body: items };
  }

  // Resume: GET /Users/{uid}/Items/Resume
  if (method === "GET" && lower[0] === "users" && lower[2] === "items" && lower[3] === "resume") {
    const startIndex = parseNonNegInt(req.query.get("StartIndex") ?? req.query.get("startIndex"), 0);
    const limit = clampLimit(req.query.get("Limit") ?? req.query.get("limit"), 20);
    const resumable = collectResumableItems(catalog, dtoCtx);
    const paged = resumable.slice(startIndex, startIndex + limit);
    return {
      kind: "json",
      status: 200,
      body: { Items: paged, TotalRecordCount: resumable.length, StartIndex: startIndex },
    };
  }

  // Single item: GET /Users/{uid}/Items/{itemId} OR /Items/{itemId}
  if (
    method === "GET" &&
    ((lower[0] === "users" && lower[2] === "items" && lower.length === 4 && lower[3] !== "latest" && lower[3] !== "resume") ||
      (lower[0] === "items" &&
        lower.length === 2 &&
        lower[1] !== "counts" &&
        lower[1] !== "filters" &&
        lower[1] !== "filters2"))
  ) {
    const itemId = lower[0] === "users" ? segments[3]! : segments[1]!;
    const movie = catalog.movieById.get(itemId);
    if (movie) {
      const [localResult] = await Promise.all([
        loadLocalSubtitlesForItem(ctx.repository, {
          accountId: dtoCtx.accountId,
          tmdbId: movie.tmdbId,
          mediaType: "movie",
          seasonNumber: 0,
          episodeCode: "MOVIE",
        }),
        maybeWarmAndHydrateCatalog({
          catalog,
          ctx,
          targets: [{ tmdbKind: "movie", tmdbId: movie.tmdbId, seasonNumber: 0 }],
          nowMs,
        }),
      ]);
      const metadata = await resolveMetadataForCopies(
        movie.copies,
        { kind: "movie" },
        ctx.listDirectoryTree,
        localResult.ok ? localResult.subtitles : [],
        {
          cacheOnly: true,
          ...(localResult.ok && localResult.preferredSubtitleId
            ? { preferredLocalSubtitleId: localResult.preferredSubtitleId }
            : {}),
        },
      );
      return { kind: "json", status: 200, body: buildMovieDto(movie, dtoCtx, metadata) };
    }
    const episode = catalog.episodeById.get(itemId);
    if (episode) {
      const [localResult] = await Promise.all([
        loadLocalSubtitlesForItem(ctx.repository, {
          accountId: dtoCtx.accountId,
          tmdbId: episode.tmdbId,
          mediaType: episode.mediaType,
          seasonNumber: episode.seasonNumber,
          episodeCode: episode.episodeCode,
        }),
        maybeWarmAndHydrateCatalog({
          catalog,
          ctx,
          targets: [
            { tmdbKind: "tv", tmdbId: episode.tmdbId, seasonNumber: 0 },
            { tmdbKind: "tv", tmdbId: episode.tmdbId, seasonNumber: episode.seasonNumber },
          ],
          nowMs,
        }),
      ]);
      const metadata = await resolveMetadataForCopies(
        episode.copies,
        { kind: "episode", seasonNumber: episode.seasonNumber, episodeCode: episode.episodeCode },
        ctx.listDirectoryTree,
        localResult.ok ? localResult.subtitles : [],
        {
          cacheOnly: true,
          ...(localResult.ok && localResult.preferredSubtitleId
            ? { preferredLocalSubtitleId: localResult.preferredSubtitleId }
            : {}),
        },
      );
      return { kind: "json", status: 200, body: buildEpisodeDto(episode, dtoCtx, metadata) };
    }
    const series = catalog.seriesById.get(itemId);
    if (series) {
      await maybeWarmAndHydrateCatalog({
        catalog,
        ctx,
        targets: [{ tmdbKind: "tv", tmdbId: series.tmdbId, seasonNumber: 0 }],
        nowMs,
      });
    } else {
      const season = catalog.seasonById.get(itemId);
      if (season) {
        await maybeWarmAndHydrateCatalog({
          catalog,
          ctx,
          targets: [
            { tmdbKind: "tv", tmdbId: season.tmdbId, seasonNumber: 0 },
            { tmdbKind: "tv", tmdbId: season.tmdbId, seasonNumber: season.seasonNumber },
          ],
          nowMs,
        });
      }
    }
    const dto = findSingleItemDto(catalog, itemId, dtoCtx);
    if (!dto) {
      return { kind: "json", status: 404, body: { error: `Item not found: ${itemId}` } };
    }
    return { kind: "json", status: 200, body: dto };
  }

  // PlaybackInfo: GET|POST /Items/{itemId}/PlaybackInfo OR /Users/{uid}/Items/{itemId}/PlaybackInfo
  const playbackInfoItemId =
    (method === "GET" || method === "POST") && lower[0] === "items" && segments[1] && lower[2] === "playbackinfo"
      ? segments[1]
      : (method === "GET" || method === "POST") &&
          lower[0] === "users" &&
          lower[2] === "items" &&
          segments[3] &&
          lower[4] === "playbackinfo"
        ? segments[3]
        : null;
  if (playbackInfoItemId) {
    const pbMovie = catalog.movieById.get(playbackInfoItemId);
    const pbEpisode = catalog.episodeById.get(playbackInfoItemId);
    if (pbMovie) {
      await maybeWarmAndHydrateCatalog({
        catalog,
        ctx,
        targets: [{ tmdbKind: "movie", tmdbId: pbMovie.tmdbId, seasonNumber: 0 }],
        nowMs,
      });
    } else if (pbEpisode) {
      await maybeWarmAndHydrateCatalog({
        catalog,
        ctx,
        targets: [
          { tmdbKind: "tv", tmdbId: pbEpisode.tmdbId, seasonNumber: 0 },
          { tmdbKind: "tv", tmdbId: pbEpisode.tmdbId, seasonNumber: pbEpisode.seasonNumber },
        ],
        nowMs,
      });
    }
    return handlePlaybackInfo(catalog, playbackInfoItemId, dtoCtx, ctx.repository, ctx.listDirectoryTree);
  }

  // Non-mutating read-back for POST /Users/{uid}/Items/{itemId}/UserData (e.g. 网易爆米花 60s
  // sync heartbeat). Progress and played state are exclusively written via Sessions/Playing/*,
  // PlayingItems/*, and PlayedItems/* so partial/stale UserData payloads cannot bypass R6.01
  // writer or isolated-close guards.
  if (
    method === "POST" &&
    lower[0] === "users" &&
    segments[1] &&
    lower[2] === "items" &&
    segments[3] &&
    lower[4] === "userdata" &&
    lower.length === 5
  ) {
    const itemId = segments[3]!;
    const dto = findSingleItemDto(catalog, itemId, dtoCtx);
    if (!dto) {
      return { kind: "json", status: 404, body: { error: `Item not found: ${itemId}` } };
    }
    const userData = isRecord(dto["UserData"]) ? dto["UserData"] : buildUserDataDto(null);
    return { kind: "json", status: 200, body: userData };
  }

  // Items query: GET /Users/{uid}/Items OR GET /Items
  if (
    method === "GET" &&
    ((lower[0] === "users" && lower[2] === "items" && lower.length === 3) ||
      (lower[0] === "items" && lower.length === 1))
  ) {
    const parentId = req.query.get("ParentId") ?? req.query.get("parentId") ?? undefined;
    const ids = parseCsvSet(req.query.get("Ids") ?? req.query.get("ids"));
    const includeItemTypes = parseCsvSet(req.query.get("IncludeItemTypes") ?? req.query.get("includeItemTypes"));
    const excludeItemTypes = parseCsvSet(req.query.get("ExcludeItemTypes") ?? req.query.get("excludeItemTypes"));
    const filters = parseCsvSet(req.query.get("Filters") ?? req.query.get("filters"));
    const genres = parseDelimitedSet(req.query.get("Genres") ?? req.query.get("genres"));
    const genreIds = parseDelimitedSet(req.query.get("GenreIds") ?? req.query.get("genreIds"));
    const studios = parseDelimitedSet(req.query.get("Studios") ?? req.query.get("studios"));
    const studioIds = parseDelimitedSet(req.query.get("StudioIds") ?? req.query.get("studioIds"));
    const personIds = parseDelimitedSet(req.query.get("PersonIds") ?? req.query.get("personIds"));
    const years = parseYearSet(req.query.get("Years") ?? req.query.get("years"));
    const recursive = (req.query.get("Recursive") ?? req.query.get("recursive") ?? "").toLowerCase() === "true";
    const searchTerm = (req.query.get("SearchTerm") ?? req.query.get("searchTerm") ?? "").trim() || undefined;
    const sortBy = req.query.get("SortBy") ?? req.query.get("sortBy") ?? "SortName";
    const sortOrder = req.query.get("SortOrder") ?? req.query.get("sortOrder") ?? "Ascending";
    const startIndex = parseNonNegInt(req.query.get("StartIndex") ?? req.query.get("startIndex"), 0);
    const limitParam = req.query.get("Limit") ?? req.query.get("limit");
    const limit = limitParam ? clampLimit(limitParam, 200) : undefined;

    // Keep library & series folder browsing strictly cache-only (0 live TMDB calls).
    // Only warm a catalog-verified single season when a client drills directly into its episode list.
    if (parentId && ids.size === 0) {
      const season = catalog.seasonById.get(parentId);
      if (season) {
        await maybeWarmAndHydrateCatalog({
          catalog,
          ctx,
          targets: [
            { tmdbKind: "tv", tmdbId: season.tmdbId, seasonNumber: 0 },
            { tmdbKind: "tv", tmdbId: season.tmdbId, seasonNumber: season.seasonNumber },
          ],
          nowMs,
        });
      }
    }

    const all = queryItems(catalog, dtoCtx, {
      ...(parentId ? { parentId } : {}),
      ...(ids.size > 0 ? { ids } : {}),
      ...(includeItemTypes.size > 0 ? { includeItemTypes } : {}),
      ...(excludeItemTypes.size > 0 ? { excludeItemTypes } : {}),
      ...(filters.size > 0 ? { filters } : {}),
      ...(genres.size > 0 ? { genres } : {}),
      ...(genreIds.size > 0 ? { genreIds } : {}),
      ...(studios.size > 0 ? { studios } : {}),
      ...(studioIds.size > 0 ? { studioIds } : {}),
      ...(personIds.size > 0 ? { personIds } : {}),
      ...(years.size > 0 ? { years } : {}),
      recursive,
      ...(searchTerm ? { searchTerm } : {}),
      sortBy,
      sortOrder,
    });
    const paged = limit !== undefined ? all.slice(startIndex, startIndex + limit) : all.slice(startIndex);
    return {
      kind: "json",
      status: 200,
      body: { Items: paged, TotalRecordCount: all.length, StartIndex: startIndex },
    };
  }

  // Shows/{seriesId}/Seasons
  if (method === "GET" && lower[0] === "shows" && segments[1] && lower[2] === "seasons") {
    const series = catalog.seriesById.get(segments[1]);
    if (!series) {
      return { kind: "json", status: 404, body: { error: `Series not found: ${segments[1]}` } };
    }
    await maybeWarmAndHydrateCatalog({
      catalog,
      ctx,
      targets: [
        { tmdbKind: "tv", tmdbId: series.tmdbId, seasonNumber: 0 },
        ...series.seasons.slice(0, 6).map((sea) => ({
          tmdbKind: "tv" as const,
          tmdbId: series.tmdbId,
          seasonNumber: sea.seasonNumber,
        })),
      ],
      nowMs,
    });
    const items = series.seasons.map((s) => buildSeasonDto(s, serverId));
    return {
      kind: "json",
      status: 200,
      body: { Items: items, TotalRecordCount: items.length, StartIndex: 0 },
    };
  }

  // Shows/{seriesId}/Episodes
  if (method === "GET" && lower[0] === "shows" && segments[1] && lower[2] === "episodes") {
    const series = catalog.seriesById.get(segments[1]);
    if (!series) {
      return { kind: "json", status: 404, body: { error: `Series not found: ${segments[1]}` } };
    }
    const seasonIdFilter = req.query.get("SeasonId") ?? req.query.get("seasonId") ?? "";
    const seasonNumRaw = req.query.get("Season") ?? req.query.get("season");
    const seasonNumFilter = seasonNumRaw !== null ? Number(seasonNumRaw) : null;
    const startIndex = parseNonNegInt(req.query.get("StartIndex") ?? req.query.get("startIndex"), 0);
    const limitParam = req.query.get("Limit") ?? req.query.get("limit");
    const limit = limitParam ? clampLimit(limitParam, 500) : undefined;

    const matchedSeasons = series.seasons.filter((s) => {
      if (seasonIdFilter && s.id !== seasonIdFilter) return false;
      if (seasonNumFilter !== null && Number.isFinite(seasonNumFilter) && s.seasonNumber !== seasonNumFilter) {
        return false;
      }
      return true;
    });
    await maybeWarmAndHydrateCatalog({
      catalog,
      ctx,
      targets: [
        { tmdbKind: "tv", tmdbId: series.tmdbId, seasonNumber: 0 },
        ...matchedSeasons.slice(0, 6).map((sea) => ({
          tmdbKind: "tv" as const,
          tmdbId: series.tmdbId,
          seasonNumber: sea.seasonNumber,
        })),
      ],
      nowMs,
    });

    const matchingEpisodes = matchedSeasons
      .flatMap((s) => s.episodes)
      .map((ep) => buildEpisodeDto(ep, dtoCtx));

    const paged =
      limit !== undefined ? matchingEpisodes.slice(startIndex, startIndex + limit) : matchingEpisodes.slice(startIndex);
    return {
      kind: "json",
      status: 200,
      body: { Items: paged, TotalRecordCount: matchingEpisodes.length, StartIndex: startIndex },
    };
  }

  // Shows/NextUp
  if (method === "GET" && lower[0] === "shows" && lower[1] === "nextup") {
    const seriesIdFilter = req.query.get("SeriesId") ?? req.query.get("seriesId") ?? "";
    const startIndex = parseNonNegInt(req.query.get("StartIndex") ?? req.query.get("startIndex"), 0);
    const limit = clampLimit(req.query.get("Limit") ?? req.query.get("limit"), 20);
    const nextUp = collectNextUpEpisodes(catalog, dtoCtx, seriesIdFilter || undefined);
    const paged = nextUp.slice(startIndex, startIndex + limit);
    return {
      kind: "json",
      status: 200,
      body: { Items: paged, TotalRecordCount: nextUp.length, StartIndex: startIndex },
    };
  }

  // Search/Hints
  if (method === "GET" && lower[0] === "search" && lower[1] === "hints") {
    const term = (req.query.get("SearchTerm") ?? req.query.get("searchTerm") ?? "").trim().toLowerCase();
    const limit = clampLimit(req.query.get("Limit") ?? req.query.get("limit"), 30);
    const matches = queryItems(catalog, dtoCtx, {
      recursive: true,
      includeItemTypes: new Set(["movie", "series"]),
      ...(term ? { searchTerm: term } : {}),
      sortBy: "SortName",
      sortOrder: "Ascending",
    }).slice(0, limit);
    const hints = matches.map((m) => ({
      ItemId: m["Id"],
      Id: m["Id"],
      Name: m["Name"],
      Type: m["Type"],
      ProductionYear: m["ProductionYear"],
      PrimaryImageTag: isRecord(m["ImageTags"]) ? m["ImageTags"]["Primary"] : undefined,
      MediaType: m["MediaType"],
    }));
    return {
      kind: "json",
      status: 200,
      body: { SearchHints: hints, TotalRecordCount: hints.length },
    };
  }

  // Genres: GET /Genres, GET /Users/{uid}/Genres, GET /Genres/{genreName}, GET /Users/{uid}/Genres/{genreName}
  if (
    method === "GET" &&
    ((lower[0] === "genres" && lower.length === 1) ||
      (lower[0] === "users" && Boolean(segments[1]) && lower[2] === "genres" && lower.length === 3))
  ) {
    const parentId = req.query.get("ParentId") ?? req.query.get("parentId") ?? undefined;
    const includeItemTypes = parseCsvSet(req.query.get("IncludeItemTypes") ?? req.query.get("includeItemTypes"));
    const excludeItemTypes = parseCsvSet(req.query.get("ExcludeItemTypes") ?? req.query.get("excludeItemTypes"));
    const searchTerm = (req.query.get("SearchTerm") ?? req.query.get("searchTerm") ?? "").trim() || undefined;
    const sortOrder = req.query.get("SortOrder") ?? req.query.get("sortOrder") ?? "Ascending";
    const startIndex = parseNonNegInt(req.query.get("StartIndex") ?? req.query.get("startIndex"), 0);
    const limitParam = req.query.get("Limit") ?? req.query.get("limit");
    const limit = limitParam ? clampLimit(limitParam, 200) : undefined;

    const entries = collectCatalogGenreEntries(catalog, {
      ...(parentId ? { parentId } : {}),
      ...(includeItemTypes.size > 0 ? { includeItemTypes } : {}),
      ...(excludeItemTypes.size > 0 ? { excludeItemTypes } : {}),
      ...(searchTerm ? { searchTerm } : {}),
      sortOrder,
    });
    const allDtos = entries.map((entry) => buildGenreDto(entry, dtoCtx));
    const paged = limit !== undefined ? allDtos.slice(startIndex, startIndex + limit) : allDtos.slice(startIndex);
    return {
      kind: "json",
      status: 200,
      body: { Items: paged, TotalRecordCount: allDtos.length, StartIndex: startIndex },
    };
  }

  if (
    method === "GET" &&
    ((lower[0] === "genres" && Boolean(segments[1]) && lower.length === 2) ||
      (lower[0] === "users" &&
        Boolean(segments[1]) &&
        lower[2] === "genres" &&
        Boolean(segments[3]) &&
        lower.length === 4))
  ) {
    const rawGenre = lower[0] === "users" ? segments[3]! : segments[1]!;
    let decodedGenre = rawGenre;
    try {
      decodedGenre = decodeURIComponent(rawGenre);
    } catch {
      decodedGenre = rawGenre;
    }
    const key = decodedGenre.trim().toLowerCase();
    const parentId = req.query.get("ParentId") ?? req.query.get("parentId") ?? undefined;
    const entries = collectCatalogGenreEntries(catalog, parentId ? { parentId } : undefined);
    const hit = entries.find((entry) => entry.name.toLowerCase() === key || entry.id.toLowerCase() === key);
    if (!hit) {
      return { kind: "json", status: 404, body: { error: `Genre not found: ${decodedGenre}` } };
    }
    return { kind: "json", status: 200, body: buildGenreDto(hit, dtoCtx) };
  }

  // Studios / Persons (empty valid collections)
  if (method === "GET" && (lower[0] === "studios" || lower[0] === "persons")) {
    return { kind: "json", status: 200, body: { Items: [], TotalRecordCount: 0, StartIndex: 0 } };
  }

  return {
    kind: "json",
    status: 404,
    body: { error: `Unsupported Virtual Emby route: ${method} /${segments.join("/")}` },
  };
}

// ── Endpoint Sub-Handlers ────────────────────────────────────────────────────

async function handleAuthenticateByName(
  req: VirtualEmbyRequest,
  repo: WorkflowRepository,
  serverId: string,
  loginThrottle?: VirtualEmbyLoginThrottle,
): Promise<VirtualEmbyResult> {
  const body = isRecord(req.body) ? req.body : {};
  const username = String(body["Username"] ?? body["username"] ?? "").trim();
  const pw = String(body["Pw"] ?? body["pw"] ?? body["Password"] ?? body["password"] ?? "");
  if (!pw) {
    return { kind: "json", status: 401, body: { error: "Password or Emby token is required" } };
  }

  // Normalize throttle identity BEFORE scanning accounts so throttled requests short-circuit
  // immediately without DB work; casing variants ("Owner" vs "owner") share one bucket.
  const throttleIdentity = username.toLowerCase();
  if (loginThrottle) {
    const verdict = loginThrottle.check(req.headers, throttleIdentity);
    if (!verdict.allowed) {
      return {
        kind: "json",
        status: 429,
        body: { error: "Too many login attempts, please try again later" },
        headers: { "Retry-After": String(verdict.retryAfterSec) },
      };
    }
  }

  const accounts = await repo.listAccounts();
  let account: Account | null = null;
  if (username) {
    account = accounts.find((a) => a.username.toLowerCase() === username.toLowerCase()) ?? null;
  } else if (accounts.length === 1 && accounts[0]?.id === DEFAULT_ACCOUNT_ID) {
    account = accounts[0]!;
  }

  if (!account) {
    loginThrottle?.recordFailure(req.headers, throttleIdentity);
    return { kind: "json", status: 401, body: { error: "Invalid username or password" } };
  }

  const storedToken = (await repo.getAccountSetting(account.id, VIRTUAL_EMBY_SETTING_KEYS.token))?.trim() ?? "";
  const matchedStoredToken = Boolean(storedToken && safeTokenEquals(pw.trim(), storedToken));
  const matchedPassword = !matchedStoredToken && Boolean(account.passwordHash)
    ? await verifyPassword(pw, account.passwordHash!)
    : false;
  if (!matchedStoredToken && !matchedPassword) {
    loginThrottle?.recordFailure(req.headers, throttleIdentity);
    return { kind: "json", status: 401, body: { error: "Invalid username or password" } };
  }

  // Only reset the password failure counter after verifying the actual account password,
  // never when authenticating with the independent Virtual Emby player token.
  if (matchedPassword) {
    loginThrottle?.recordSuccess(req.headers, throttleIdentity);
  }
  const accessToken = await ensureVirtualEmbyToken(repo, account.id);
  const clientInfo = parseClientHeader(req.headers);
  const userDto = buildUserDto(account, serverId);
  return {
    kind: "json",
    status: 200,
    body: {
      User: userDto,
      SessionInfo: {
        PlayState: {
          CanSeek: false,
          IsPaused: false,
          IsMuted: false,
          RepeatMode: "RepeatNone",
        },
        AdditionalUsers: [],
        Capabilities: {
          PlayableMediaTypes: ["Video"],
          SupportedCommands: [],
          SupportsMediaControl: false,
          SupportsPersistentIdentifier: true,
        },
        Id: randomUUID().replace(/-/g, ""),
        UserId: userDto["Id"],
        UserName: account.username,
        Client: clientInfo.client,
        DeviceName: clientInfo.device,
        DeviceId: clientInfo.deviceId,
        ApplicationVersion: clientInfo.version,
        ServerId: serverId,
        SupportsRemoteControl: false,
      },
      AccessToken: accessToken,
      ServerId: serverId,
    },
  };
}

async function handleItemImageRequest(
  itemId: string,
  imageType: string,
  repo: WorkflowRepository,
  tmdbImageBaseUrl: string,
  opts: { serverId: string; nowMs: number; tag?: string },
): Promise<VirtualEmbyResult> {
  const base = tmdbImageBaseUrl.replace(/\/+$/, "");
  const trimmedItemId = itemId.trim();
  if (GENRE_ITEM_ID_RE.test(trimmedItemId)) {
    const trimmedTag = opts.tag?.trim();
    if (!trimmedTag) {
      return { kind: "empty", status: 404 };
    }
    const imageSecret = await ensureVirtualEmbyImageSecret(repo);
    const coverPath = verifyGenreCoverTag(opts.serverId, imageSecret, trimmedItemId, trimmedTag);
    if (!coverPath) {
      return { kind: "empty", status: 404 };
    }
    return {
      kind: "redirect",
      status: 302,
      location: `${base}/w1280${coverPath}`,
      headers: { "Cache-Control": "public, max-age=86400" },
      tmdbImage: { size: "w1280", fileName: coverPath.slice(1) },
    };
  }

  const ref = parseEmbyItemId(itemId);
  if (!ref) {
    return { kind: "empty", status: 404 };
  }

  if (ref.kind === "library") {
    const trimmedTag = opts.tag?.trim();
    if (!trimmedTag) {
      return { kind: "empty", status: 404 };
    }
    // Stateless HMAC verification of self-contained library cover tag — works across
    // multiple web workers and restarts with zero DB catalog scans.
    const imageSecret = await ensureVirtualEmbyImageSecret(repo);
    const coverPath = verifyLibraryCoverTag(opts.serverId, imageSecret, ref.library, trimmedTag);
    if (!coverPath) {
      return { kind: "empty", status: 404 };
    }
    return {
      kind: "redirect",
      status: 302,
      location: `${base}/w1280${coverPath}`,
      headers: { "Cache-Control": "public, max-age=86400" },
      tmdbImage: { size: "w1280", fileName: coverPath.slice(1) },
    };
  }

  if (ref.kind === "person") {
    const trimmedTag = opts.tag?.trim();
    if (!trimmedTag) {
      return { kind: "empty", status: 404 };
    }
    const imageSecret = await ensureVirtualEmbyImageSecret(repo);
    const profilePath = verifyPersonImageTag(opts.serverId, imageSecret, ref.personId, trimmedTag);
    if (!profilePath) {
      return { kind: "empty", status: 404 };
    }
    return {
      kind: "redirect",
      status: 302,
      location: `${base}/w342${profilePath}`,
      headers: { "Cache-Control": "public, max-age=86400" },
      tmdbImage: { size: "w342", fileName: profilePath.slice(1) },
    };
  }

  const targetMediaType: MediaType = ref.kind === "movie" ? "movie" : ref.mediaType;
  // 只有未提供定向查询的仓库才走兼容路径。未命中时直接返回 404。
  const artwork = repo.getTrackedArtwork
    ? await repo.getTrackedArtwork(targetMediaType, ref.tmdbId)
    : (await repo.listAllTrackedSeasonStates()).find(
        (s) => s.title.tmdbId === ref.tmdbId && s.title.type === targetMediaType,
      )?.title;
  if (!artwork) {
    return { kind: "empty", status: 404 };
  }
  const lowerType = imageType.toLowerCase();

  // Season poster (w500) & per-episode 16:9 still image (w1280) from persisted TMDB enrichment cache.
  if (
    (ref.kind === "season" || ref.kind === "episode") &&
    repo.getTmdbEnrichment &&
    (lowerType === "primary" || lowerType === "thumb")
  ) {
    const seasonRecord = await repo
      .getTmdbEnrichment({ tmdbKind: "tv", tmdbId: ref.tmdbId, seasonNumber: ref.seasonNumber })
      .catch(() => null);
    if (ref.kind === "season" && lowerType === "primary" && seasonRecord?.seasonData?.posterPath) {
      const p = seasonRecord.seasonData.posterPath;
      const normalizedPath = p.startsWith("/") ? p : `/${p}`;
      if (SAFE_TMDB_IMAGE_PATH_RE.test(normalizedPath)) {
        return {
          kind: "redirect",
          status: 302,
          location: `${base}/w500${normalizedPath}`,
          headers: { "Cache-Control": "public, max-age=86400" },
          tmdbImage: { size: "w500", fileName: normalizedPath.slice(1) },
        };
      }
    }
    if (ref.kind === "episode" && seasonRecord?.seasonData) {
      const epInfo = seasonRecord.seasonData.episodes.find((e) => e.episodeNumber === ref.episodeNumber);
      if (epInfo?.stillPath) {
        const p = epInfo.stillPath;
        const normalizedPath = p.startsWith("/") ? p : `/${p}`;
        if (SAFE_TMDB_IMAGE_PATH_RE.test(normalizedPath)) {
          return {
            kind: "redirect",
            status: 302,
            location: `${base}/w1280${normalizedPath}`,
            headers: { "Cache-Control": "public, max-age=86400" },
            tmdbImage: { size: "w1280", fileName: normalizedPath.slice(1) },
          };
        }
      }
    }
  }

  const isLandscape = lowerType === "backdrop" || lowerType === "banner" || lowerType === "thumb";
  const imagePath = isLandscape
    ? artwork.backdropPath ?? artwork.posterPath
    : artwork.posterPath ?? artwork.backdropPath;
  if (!imagePath) {
    return { kind: "empty", status: 404 };
  }
  const size: "w500" | "w1280" = isLandscape ? "w1280" : "w500";
  const normalizedPath = imagePath.startsWith("/") ? imagePath : `/${imagePath}`;
  return {
    kind: "redirect",
    status: 302,
    location: `${base}/${size}${normalizedPath}`,
    headers: { "Cache-Control": "public, max-age=86400" },
    ...(SAFE_TMDB_IMAGE_PATH_RE.test(normalizedPath)
      ? { tmdbImage: { size, fileName: normalizedPath.slice(1) } }
      : {}),
  };
}

async function handlePlaybackInfo(
  catalog: AccountCatalog,
  itemId: string,
  dtoCtx: DtoContext,
  repository: WorkflowRepository,
  listDirectoryTree?: VirtualEmbyContext["listDirectoryTree"],
): Promise<VirtualEmbyResult> {
  const movie = catalog.movieById.get(itemId);
  const episode = catalog.episodeById.get(itemId);
  const copies = movie?.copies ?? episode?.copies;
  if (!copies || copies.length === 0) {
    return { kind: "json", status: 404, body: { error: `Playable item not found: ${itemId}` } };
  }
  const durationTicks = movie
    ? effectiveDurationTicksForMovie(movie)
    : effectiveDurationTicksForEpisode(episode!);
  const localResult = await loadLocalSubtitlesForItem(
    repository,
    movie
      ? {
          accountId: dtoCtx.accountId,
          tmdbId: movie.tmdbId,
          mediaType: "movie",
          seasonNumber: 0,
          episodeCode: "MOVIE",
        }
      : {
          accountId: dtoCtx.accountId,
          tmdbId: episode!.tmdbId,
          mediaType: episode!.mediaType,
          seasonNumber: episode!.seasonNumber,
          episodeCode: episode!.episodeCode,
        },
  );
  const metadataByCopyKey = await resolveMetadataForCopies(
    copies,
    movie
      ? { kind: "movie" }
      : { kind: "episode", seasonNumber: episode!.seasonNumber, episodeCode: episode!.episodeCode },
    listDirectoryTree,
    localResult.ok ? localResult.subtitles : [],
    localResult.ok && localResult.preferredSubtitleId
      ? { preferredLocalSubtitleId: localResult.preferredSubtitleId }
      : undefined,
  );
  return {
    kind: "json",
    status: 200,
    body: {
      MediaSources: copies.map((c) =>
        buildMediaSourceDto(
          itemId,
          c,
          dtoCtx.accountId,
          dtoCtx.token,
          durationTicks,
          dtoCtx.nowMs,
          metadataByCopyKey.get(`${c.storage.id}::${c.fileId}`),
        ),
      ),
      PlaySessionId: randomUUID().replace(/-/g, ""),
    },
  };
}

async function handleSubtitleStream(input: {
  accountId: string;
  itemId: string;
  mediaSourceId: string;
  rawIndex: string;
  rawStartTicks?: string;
  requestedFormat?: string;
  subFileId?: string;
  ctx: VirtualEmbyContext;
  allowProxyStreams: boolean;
}): Promise<VirtualEmbyResult> {
  if (!/^\d+$/.test(input.rawIndex)) {
    return { kind: "json", status: 404, body: { error: "Invalid subtitle stream index" } };
  }
  const subtitleIndex = Number(input.rawIndex);
  if (!Number.isSafeInteger(subtitleIndex) || subtitleIndex < 1) {
    return { kind: "json", status: 404, body: { error: "Invalid subtitle stream index" } };
  }
  if (input.rawStartTicks !== undefined && Number(input.rawStartTicks) !== 0) {
    return { kind: "json", status: 400, body: { error: "Non-zero subtitle start offset is not supported" } };
  }
  const ref = parseEmbyItemId(input.itemId);
  if (!ref || (ref.kind !== "movie" && ref.kind !== "episode")) {
    return { kind: "json", status: 404, body: { error: `Playable item not found: ${input.itemId}` } };
  }
  const decoded = decodeEmbyMediaSourceId(input.mediaSourceId);
  if (!decoded) {
    return { kind: "json", status: 404, body: { error: "Invalid MediaSourceId" } };
  }

  const copies = await loadPlayableCopiesForItem(input.ctx.repository, input.accountId, input.itemId);
  const copy = copies.find((c) => c.storage.id === decoded.storageId && c.fileId === decoded.fileId);
  if (!copy) {
    return { kind: "json", status: 404, body: { error: `Media source not found: ${input.mediaSourceId}` } };
  }
  if (!input.allowProxyStreams && !isDirectRedirectProvider(copy.storage.provider)) {
    return {
      kind: "json",
      status: 403,
      body: { error: PRIVATE_PLAYBACK_REQUIRED },
    };
  }

  const localResult = await loadLocalSubtitlesForItem(
    input.ctx.repository,
    ref.kind === "movie"
      ? {
          accountId: input.accountId,
          tmdbId: ref.tmdbId,
          mediaType: "movie",
          seasonNumber: 0,
          episodeCode: "MOVIE",
        }
      : {
          accountId: input.accountId,
          tmdbId: ref.tmdbId,
          mediaType: ref.mediaType,
          seasonNumber: ref.seasonNumber,
          episodeCode: copy.episodeCode,
        },
  );
  if (!localResult.ok) {
    return {
      kind: "json",
      status: 503,
      body: { error: "External subtitle temporarily unavailable" },
    };
  }
  const localSubtitles = localResult.subtitles;

  // Fast-path: direct local persistent-volume subtitle lookup (0 cloud drive API calls).
  if (input.subFileId && input.subFileId.startsWith(LOCAL_SUBTITLE_FILE_ID_PREFIX)) {
    const localMerged = mergeExternalSubtitles({ localSubtitles, driveSubtitles: [] });
    const localOnlyTrack = localMerged.find((s) => s.fileId === input.subFileId);
    if (!localOnlyTrack || !localOnlyTrack.localSubtitleId) {
      return { kind: "json", status: 404, body: { error: `Subtitle track #${subtitleIndex} not found` } };
    }
    if (
      subtitleIndex < localOnlyTrack.index ||
      subtitleIndex > 24 ||
      (!input.ctx.listDirectoryTree && subtitleIndex !== localOnlyTrack.index)
    ) {
      return { kind: "json", status: 404, body: { error: `Subtitle track #${subtitleIndex} not found` } };
    }
    const matchedLocal = localSubtitles.find((s) => s.id === localOnlyTrack.localSubtitleId);
    if (!matchedLocal) {
      return { kind: "json", status: 404, body: { error: `Subtitle track #${subtitleIndex} not found` } };
    }
    if (input.requestedFormat) {
      const fmt = input.requestedFormat.toLowerCase();
      if (fmt !== matchedLocal.ext && fmt !== matchedLocal.codec) {
        return { kind: "json", status: 406, body: { error: "Subtitle format conversion is not supported" } };
      }
    }
    const spec = getSubtitleFormatSpec(matchedLocal.ext);
    return {
      kind: "local-subtitle",
      subtitle: matchedLocal,
      contentType: spec?.contentType ?? "text/plain; charset=utf-8",
    };
  }

  // Resolve cloud drive sibling subtitles. If the drive directory listing fails or
  // returns null, fail explicitly (502/503) rather than resolving an index against a
  // partial local-only list that could silently shift tracks.
  let driveSubtitles: DiscoveredExternalSubtitle[] = [];
  let driveListUnavailable: 502 | 503 | null = null;
  if (input.ctx.listDirectoryTree && copy.directoryId && copy.storage.status === "active") {
    let tree: PackageTreeFile[] | null = null;
    try {
      tree = await input.ctx.listDirectoryTree({
        storage: copy.storage,
        directoryId: copy.directoryId,
        maxDepth: 3,
      });
    } catch {
      driveListUnavailable = 502;
    }
    if (driveListUnavailable === null) {
      if (tree === null) {
        driveListUnavailable = 503;
      } else if (tree.length > 0) {
        const meta = discoverCopyDirectoryMetadata({
          tree,
          videoFileId: copy.fileId,
          kind: ref.kind,
          ...(ref.kind === "episode"
            ? { seasonNumber: ref.seasonNumber, episodeCode: copy.episodeCode }
            : {}),
          boundSubtitleFileIds: copy.subtitleFiles?.map((file) => file.fileId) ?? [],
          bindingSource: copy.bindingSource ?? null,
        });
        driveSubtitles = meta.subtitles;
      }
    }
  } else if (localSubtitles.length === 0) {
    return { kind: "json", status: 404, body: { error: "External subtitle unavailable" } };
  }

  if (driveListUnavailable !== null) {
    return {
      kind: "json",
      status: driveListUnavailable,
      body: {
        error:
          driveListUnavailable === 502
            ? "Failed to list cloud drive directory for subtitles"
            : "External subtitle temporarily unavailable",
      },
    };
  }

  const merged = mergeExternalSubtitles({ localSubtitles, driveSubtitles });
  const sub = input.subFileId
    ? merged.find((s) => s.fileId === input.subFileId && s.index === subtitleIndex)
    : merged.find((s) => s.index === subtitleIndex);
  if (!sub) {
    return { kind: "json", status: 404, body: { error: `Subtitle track #${subtitleIndex} not found` } };
  }
  if (input.requestedFormat) {
    const fmt = input.requestedFormat.toLowerCase();
    if (fmt !== sub.ext && fmt !== sub.codec) {
      return { kind: "json", status: 406, body: { error: "Subtitle format conversion is not supported" } };
    }
  }

  if (sub.source === "local" && sub.localSubtitleId) {
    const matchedLocal = localSubtitles.find((s) => s.id === sub.localSubtitleId);
    if (!matchedLocal) {
      return { kind: "json", status: 404, body: { error: `Subtitle track #${subtitleIndex} not found` } };
    }
    return {
      kind: "local-subtitle",
      subtitle: matchedLocal,
      contentType: sub.contentType,
    };
  }

  try {
    // Omit caller User-Agent so 115 signs the download URL with its own desktop UA
    // (which is placed into `link.headers`) and our server proxy fetches cleanly.
    const link = await input.ctx.resolveDownloadLink({
      storage: copy.storage,
      fileId: sub.fileId,
    });
    return {
      kind: "subtitle-proxy",
      link,
      storage: copy.storage,
      fileId: sub.fileId,
      fileName: sub.fileName,
      codec: sub.codec,
      ext: sub.ext,
      isText: sub.isText,
      contentType: sub.contentType,
    };
  } catch (error) {
    if (isDriveFileNotFoundError(error)) {
      return { kind: "json", status: 404, body: { error: "External subtitle file no longer exists on drive" } };
    }
    return {
      kind: "json",
      status: 502,
      body: { error: "Failed to resolve external subtitle" },
    };
  }
}

async function handleVideoStream(
  baseCopies: readonly PlayableCopy[],
  itemId: string,
  mediaSourceId: string | undefined,
  userAgent: string | undefined,
  ctx: VirtualEmbyContext,
  nowIso: string,
  excludeCopyKeys?: ReadonlySet<string>,
  allowProxyStreams = true,
  strictSource = false,
): Promise<Extract<VirtualEmbyResult, { kind: "json" | "redirect" | "proxy" }>> {
  const strictTarget = strictSource ? (mediaSourceId ? decodeEmbyMediaSourceId(mediaSourceId) : null) : null;
  if (
    strictSource &&
    (!strictTarget?.storageId ||
      !strictTarget.fileId ||
      encodeEmbyMediaSourceId(strictTarget.storageId, strictTarget.fileId) !== mediaSourceId)
  ) {
    return { kind: "json", status: 400, body: { error: "Invalid MediaSourceId" } };
  }
  const filteredByExclusion = excludeCopyKeys?.size
    ? baseCopies.filter((c) => !excludeCopyKeys.has(`${c.storage.id}::${c.fileId}`))
    : [...baseCopies];
  const filteredCopies = strictTarget
    ? filteredByExclusion.filter(
        (c) => c.storage.id === strictTarget.storageId && c.fileId === strictTarget.fileId,
      )
    : filteredByExclusion;
  if (filteredCopies.length === 0) {
    return {
      kind: "json",
      status: 404,
      body: { error: strictTarget ? `Media source not found: ${mediaSourceId}` : `Playable item not found: ${itemId}` },
    };
  }

  const eligibleCopies = allowProxyStreams
    ? filteredCopies
    : filteredCopies.filter((c) => isDirectRedirectProvider(c.storage.provider));
  const skippedProxyCopy = eligibleCopies.length < filteredCopies.length;
  if (eligibleCopies.length === 0) {
    return {
      kind: "json",
      status: 403,
      body: { error: PRIVATE_PLAYBACK_REQUIRED },
    };
  }

  // Order candidates: requested MediaSourceId first (if valid), then remaining healthy copies for automatic failover
  // unless `strictSource=1` locked the playback to the exact selected copy.
  let candidates = [...eligibleCopies];
  if (mediaSourceId && !strictTarget) {
    const decoded = decodeEmbyMediaSourceId(mediaSourceId);
    if (decoded) {
      const idx = candidates.findIndex(
        (c) => c.storage.id === decoded.storageId && c.fileId === decoded.fileId,
      );
      if (idx > 0) {
        const [picked] = candidates.splice(idx, 1);
        candidates = [picked!, ...candidates];
      }
    }
  }

  let lastError: unknown = null;
  let allMissingOnDrive = true;
  let proxyBlocked = skippedProxyCopy;
  let hadNonMissingError = false;

  const toStreamResult = (
    copy: PlayableCopy,
    link: DriveDownloadLink,
  ): Extract<VirtualEmbyResult, { kind: "json" | "redirect" | "proxy" }> | null => {
    if (link.supportsRedirect) {
      return {
        kind: "redirect",
        status: 302,
        location: link.url,
        headers: { "Cache-Control": "no-store" },
      };
    }
    if (!allowProxyStreams) {
      allMissingOnDrive = false;
      proxyBlocked = true;
      return null;
    }
    return {
      kind: "proxy",
      link,
      storage: copy.storage,
      fileId: copy.fileId,
      trackedSeasonId: copy.trackedSeasonId,
      episodeCode: copy.episodeCode,
    };
  };

  for (const copy of candidates) {
    try {
      const link = await ctx.resolveDownloadLink({
        storage: copy.storage,
        fileId: copy.fileId,
        ...(userAgent ? { userAgent } : {}),
      });
      const resolved = toStreamResult(copy, link);
      if (resolved) return resolved;
      continue;
    } catch (error) {
      lastError = error;
      if (isDriveFileNotFoundError(error) && error.confirmedAbsent &&
          error.provider === copy.storage.provider && error.fileId === copy.fileId) {
        // An explicit missing-file verdict is a lead, never permission for a viewer to edit inventory.
        if (ctx.canMutateInventory === false) ctx.onMissingCopy?.(copy);
        if (ctx.canMutateInventory !== false) {
          let confirmed: boolean;
          if (ctx.confirmFileMissing) {
            try {
              confirmed = await ctx.confirmFileMissing({
                storage: copy.storage,
                fileId: copy.fileId,
                ...(userAgent ? { userAgent } : {}),
              });
            } catch (confirmError) {
              // Uncertain or upstream error during confirmation: never mark copy missing.
              lastError = confirmError;
              allMissingOnDrive = false;
              hadNonMissingError = true;
              continue;
            }
          } else {
            confirmed = true;
          }
          if (!confirmed) {
            // Re-check recovered a fresh link (or saw non-missing state): retry resolution once
            // so a single-copy title does not falsely 404.
            try {
              const recovered = await ctx.resolveDownloadLink({
                storage: copy.storage,
                fileId: copy.fileId,
                ...(userAgent ? { userAgent } : {}),
              });
              const resolved = toStreamResult(copy, recovered);
              if (resolved) return resolved;
              continue;
            } catch (retryError) {
              lastError = retryError;
              allMissingOnDrive = false;
              hadNonMissingError = true;
              continue;
            }
          }
          // Invalidate only this binding. Ordered parts stay together, and
          // episode_states.obtained remains the user's acquisition history.
          let mutated = false;
          if (ctx.repository.markEpisodeCopyFileMissing) {
            const res = await ctx.repository.markEpisodeCopyFileMissing({
              trackedSeasonId: copy.trackedSeasonId,
              episodeCode: copy.episodeCode,
              storageId: copy.storage.id,
              fileId: copy.fileId,
              verifiedAt: nowIso,
            });
            mutated = res !== false;
          } else if (ctx.repository.setEpisodeCopyFileStatus) {
            await ctx.repository.setEpisodeCopyFileStatus({
              trackedSeasonId: copy.trackedSeasonId,
              episodeCode: copy.episodeCode,
              storageId: copy.storage.id,
              fileStatus: "missing_on_drive",
              verifiedAt: nowIso,
            });
            mutated = true;
          }
          if (mutated) {
            ctx.catalogCache?.invalidate(copy.storage.accountId);
            ctx.onInventoryChanged?.(copy.storage.accountId);
          }
        }
        continue;
      }
      allMissingOnDrive = false;
      hadNonMissingError = true;
      // Try sibling copy if another drive holds this item; otherwise bubble up error after loop.
    }
  }

  if (proxyBlocked && !hadNonMissingError) {
    return {
      kind: "json",
      status: 403,
      body: { error: PRIVATE_PLAYBACK_REQUIRED },
    };
  }
  if (allMissingOnDrive) {
    return {
      kind: "json",
      status: 404,
      body: { error: "Media file no longer exists on any connected drive" },
      headers: { "X-Mediary-Copy": "missing", "Cache-Control": "no-store" },
    };
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError ?? "upstream error");
  return {
    kind: "json",
    status: 502,
    body: { error: `Failed to resolve cloud drive stream: ${message}` },
  };
}

function resolveEmbyPlaybackEvent(
  phase: "start" | "progress" | "stopped" | "mark",
  completed: boolean,
  isPaused: boolean,
  eventName: unknown,
): "mark" | "ended" | "stopped" | "pause" | "seek" | "start" | "timeupdate" {
  if (phase === "mark") return "mark";
  if (phase === "start") return "start";
  if (completed) return "ended";
  if (phase === "stopped") return "stopped";
  if (eventName === "Seek") return "seek";
  if (isPaused) return "pause";
  return "timeupdate";
}

async function handlePlaybackReport(
  phase: "start" | "progress" | "stopped" | "mark",
  req: VirtualEmbyRequest,
  accountId: string,
  ctx: VirtualEmbyContext,
  nowIso: string,
  pathItemId?: string,
): Promise<VirtualEmbyResult> {
  const empty = { kind: "empty", status: 204 } as const;
  const repo = ctx.repository;
  const manual = phase === "mark";
  const unsupported = { kind: "json", status: 501, body: { error: "Playback progress is not supported" } } as const;
  if (!repo.upsertPlaybackProgress || (!repo.getPlaybackProgress && !repo.listPlaybackProgress)) {
    return manual ? unsupported : empty;
  }
  const body = isRecord(req.body) ? req.body : {};
  // The legacy PlayingItems API sends the same fields as query parameters.
  const field = (name: string) => {
    const camel = name[0]!.toLowerCase() + name.slice(1);
    return body[name] ?? body[camel] ?? req.query.get(name) ?? req.query.get(camel);
  };
  const flag = (name: string) => field(name) === true || field(name) === "true";
  const itemId = pathItemId ?? String(field("ItemId") ?? "").trim();
  const ref = parseEmbyItemId(itemId);
  const unknown = { kind: "json", status: 404, body: { error: `Unknown item: ${itemId}` } } as const;
  if (manual && (ref?.kind === "series" || ref?.kind === "season")) {
    if (buildEmbyItemId(ref) !== itemId) return unknown;
    const title = { accountId, tmdbId: ref.tmdbId, mediaType: ref.mediaType };
    const signal = ctx.playbackSignal;
    return withPlaybackTitle(signal ?? repo, title, async () => {
      signal?.throwIfAborted();
      if (!repo.markPlaybackEpisodes || !repo.listPlaybackProgress) return unsupported;
      // Recheck just this title's visibility instead of authorizing a write from the browse cache.
      const scope = ref.kind === "season" ? { ...title, seasonNumber: ref.seasonNumber } : title;
      const targets = await loadPlayableEpisodeTargets(repo, scope, ctx.allowProxyStreams ?? true);
      signal?.throwIfAborted();
      if (!targets) return unsupported;
      if (!targets.length) return unknown;
      const played = req.method.toUpperCase() === "POST";
      await repo.markPlaybackEpisodes({ ...title, targets, played, now: nowIso, source: "emby", signal });
      signal?.throwIfAborted();
      ctx.catalogCache?.invalidate(accountId);
      ctx.onProgressBoundary?.(accountId);
      return { kind: "json", status: 200, body: folderUserData(targets.length, played ? 0 : targets.length) };
    });
  }
  if (!ref || (ref.kind !== "movie" && ref.kind !== "episode")) {
    return manual ? unknown : empty;
  }
  const item = { accountId, tmdbId: ref.tmdbId, mediaType: ref.kind === "movie" ? "movie" as const : ref.mediaType,
    seasonNumber: ref.kind === "movie" ? 1 : ref.seasonNumber,
    episodeNumber: ref.kind === "movie" ? 1 : ref.episodeNumber };
  const seconds = (name: string) => {
    const raw = field(name);
    const ticks = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
    return typeof ticks === "number" && Number.isSafeInteger(ticks) && ticks >= 0
      ? ticks / EMBY_TICKS_PER_SECOND : undefined;
  };
  const id = String(field("PlaySessionId") ?? "").trim().slice(0, 128);
  const session = id && !manual ? JSON.stringify([parseClientHeader(req.headers).deviceId.slice(0, 128), id]) : undefined;
  const sequence = field("SequenceNumber") ?? field("EventSequence") ?? field("Sequence") ?? field("ClientTimestampMs");
  const parsedSequence =
    sequence !== null && sequence !== undefined && (typeof sequence !== "string" || sequence.trim() !== "")
      ? Number(sequence)
      : NaN;
  const order = Number.isSafeInteger(parsedSequence) && parsedSequence >= 0 ? parsedSequence : undefined;
  const completed = flag("Played") || flag("PlaybackCompleted");
  const paused = flag("IsPaused");
  const positionSeconds = seconds("PositionTicks");
  // Invalid ticks still register a probe and its order, never an explicit seek to zero.
  const reportedEvent = resolveEmbyPlaybackEvent(phase, completed, paused, field("EventName"));
  const event = reportedEvent === "seek" && positionSeconds === undefined ? "timeupdate" : reportedEvent;
  const { row, ignored, wake, runtimeUpdated } = await writePlaybackReport(repo, {
    item, source: "emby", event, session, order, paused, now: nowIso, signal: ctx.playbackSignal,
    positionSeconds: positionSeconds ?? 0, durationSeconds: seconds("RunTimeTicks") ?? 0,
    ...(manual ? { played: req.method.toUpperCase() === "POST" } : {}),
  });
  // A committed seek always wakes. Replaying its receipt does not change the catalog.
  if ((!ignored && (event !== "seek" || wake)) || runtimeUpdated) ctx.catalogCache?.invalidate(accountId);
  if (!ignored && wake) ctx.onProgressBoundary?.(accountId);
  return manual ? { kind: "json", status: 200, body: buildUserDataDto(row) } : empty;
}

// ── Querying, Filtering, Sorting ─────────────────────────────────────────────

function pickLibraryCoverPath(
  items: ReadonlyArray<{ recordedAt: string; title: { backdropPath?: string | null; posterPath?: string | null } }>,
): string | null {
  const sorted = [...items].sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  for (const item of sorted) {
    const path = item.title.backdropPath ?? item.title.posterPath;
    if (path) return path;
  }
  return null;
}

function buildLibraryViews(catalog: AccountCatalog, dtoCtx: DtoContext): Record<string, unknown>[] {
  const views: Record<string, unknown>[] = [];
  if (catalog.movies.length > 0) {
    views.push(buildLibraryDto("movies", dtoCtx, catalog.movies.length, pickLibraryCoverPath(catalog.movies)));
  }
  if (catalog.tvSeries.length > 0) {
    views.push(buildLibraryDto("tv", dtoCtx, catalog.tvSeries.length, pickLibraryCoverPath(catalog.tvSeries)));
  }
  if (catalog.animeSeries.length > 0) {
    views.push(buildLibraryDto("anime", dtoCtx, catalog.animeSeries.length, pickLibraryCoverPath(catalog.animeSeries)));
  }
  // Never return an empty Views list (some Emby clients error if Views is empty).
  if (views.length === 0) {
    views.push(buildLibraryDto("movies", dtoCtx, 0));
    views.push(buildLibraryDto("tv", dtoCtx, 0));
  }
  return views;
}

function findSingleItemDto(
  catalog: AccountCatalog,
  itemId: string,
  dtoCtx: DtoContext,
): Record<string, unknown> | null {
  if (itemId === EMBY_LIBRARY_IDS.movies) {
    return buildLibraryDto("movies", dtoCtx, catalog.movies.length, pickLibraryCoverPath(catalog.movies));
  }
  if (itemId === EMBY_LIBRARY_IDS.tv) {
    return buildLibraryDto("tv", dtoCtx, catalog.tvSeries.length, pickLibraryCoverPath(catalog.tvSeries));
  }
  if (itemId === EMBY_LIBRARY_IDS.anime) {
    return buildLibraryDto("anime", dtoCtx, catalog.animeSeries.length, pickLibraryCoverPath(catalog.animeSeries));
  }

  const movie = catalog.movieById.get(itemId);
  if (movie) return buildMovieDto(movie, dtoCtx);

  const series = catalog.seriesById.get(itemId);
  if (series) return buildSeriesDto(series, dtoCtx);

  const season = catalog.seasonById.get(itemId);
  if (season) return buildSeasonDto(season, dtoCtx.serverId);

  const episode = catalog.episodeById.get(itemId);
  if (episode) return buildEpisodeDto(episode, dtoCtx);

  if (GENRE_ITEM_ID_RE.test(itemId)) {
    const key = itemId.toLowerCase();
    const hit = collectCatalogGenreEntries(catalog).find((entry) => entry.id.toLowerCase() === key);
    if (hit) return buildGenreDto(hit, dtoCtx);
  }

  return null;
}

function collectCatalogGenreEntries(
  catalog: AccountCatalog,
  opts?: {
    parentId?: string;
    includeItemTypes?: Set<string>;
    excludeItemTypes?: Set<string>;
    searchTerm?: string;
    sortOrder?: string;
  },
): CatalogGenreEntry[] {
  let movies: CatalogMovie[] = [];
  let seriesEntries: Array<{ series: CatalogSeries; episodeCount: number }> = [];

  if (!opts?.parentId) {
    movies = catalog.movies;
    seriesEntries = [...catalog.tvSeries, ...catalog.animeSeries].map((series) => ({
      series,
      episodeCount: series.seasons.reduce((sum, sea) => sum + sea.episodes.length, 0),
    }));
  } else {
    const parent = parseEmbyItemId(opts.parentId);
    if (parent?.kind === "library") {
      if (parent.library === "movies") {
        movies = catalog.movies;
      } else if (parent.library === "tv") {
        seriesEntries = catalog.tvSeries.map((series) => ({
          series,
          episodeCount: series.seasons.reduce((sum, sea) => sum + sea.episodes.length, 0),
        }));
      } else if (parent.library === "anime") {
        seriesEntries = catalog.animeSeries.map((series) => ({
          series,
          episodeCount: series.seasons.reduce((sum, sea) => sum + sea.episodes.length, 0),
        }));
      }
    } else if (parent?.kind === "movie") {
      const m = catalog.movieById.get(opts.parentId);
      if (m) movies = [m];
    } else if (parent?.kind === "series") {
      const s = catalog.seriesById.get(opts.parentId);
      if (s) {
        seriesEntries = [
          {
            series: s,
            episodeCount: s.seasons.reduce((sum, sea) => sum + sea.episodes.length, 0),
          },
        ];
      }
    } else if (parent?.kind === "season") {
      const sea = catalog.seasonById.get(opts.parentId);
      const s = sea ? catalog.seriesById.get(sea.seriesId) : undefined;
      if (s && sea) {
        seriesEntries = [{ series: s, episodeCount: sea.episodes.length }];
      }
    } else if (parent?.kind === "episode") {
      const ep = catalog.episodeById.get(opts.parentId);
      const s = ep ? catalog.seriesById.get(ep.seriesId) : undefined;
      if (s) {
        seriesEntries = [{ series: s, episodeCount: 1 }];
      }
    }
  }

  // Ignore "genre" itself inside includeItemTypes so /Genres?IncludeItemTypes=Genre does not zero out media items.
  const mediaInclude = opts?.includeItemTypes
    ? new Set([...opts.includeItemTypes].filter((t) => t !== "genre"))
    : undefined;
  const allowMovies =
    (!mediaInclude || mediaInclude.size === 0 || mediaInclude.has("movie")) &&
    !opts?.excludeItemTypes?.has("movie");
  const allowSeries =
    (!mediaInclude ||
      mediaInclude.size === 0 ||
      mediaInclude.has("series") ||
      mediaInclude.has("season") ||
      mediaInclude.has("episode")) &&
    !opts?.excludeItemTypes?.has("series");

  const byName = new Map<string, CatalogGenreEntry>();
  const ensureEntry = (name: string): CatalogGenreEntry => {
    let entry = byName.get(name);
    if (!entry) {
      entry = {
        id: deterministicNamedId("genre", name),
        name,
        movieCount: 0,
        seriesCount: 0,
        episodeCount: 0,
        coverPath: null,
      };
      byName.set(name, entry);
    }
    return entry;
  };

  if (allowMovies) {
    for (const m of movies) {
      const cover = m.title.backdropPath ?? m.enrichment?.backdropPath ?? m.title.posterPath ?? null;
      for (const name of resolveTitleGenres(m.title, m.enrichment)) {
        const entry = ensureEntry(name);
        entry.movieCount += 1;
        if (!entry.coverPath && cover) entry.coverPath = cover;
      }
    }
  }

  if (allowSeries) {
    for (const { series, episodeCount } of seriesEntries) {
      const cover = series.title.backdropPath ?? series.enrichment?.backdropPath ?? series.title.posterPath ?? null;
      for (const name of resolveTitleGenres(series.title, series.enrichment)) {
        const entry = ensureEntry(name);
        entry.seriesCount += 1;
        entry.episodeCount += episodeCount;
        if (!entry.coverPath && cover) entry.coverPath = cover;
      }
    }
  }

  let list = [...byName.values()];
  if (opts?.searchTerm) {
    const q = opts.searchTerm.trim().toLowerCase();
    if (q) {
      list = list.filter((entry) => entry.name.toLowerCase().includes(q));
    }
  }

  const desc = (opts?.sortOrder ?? "Ascending").trim().toLowerCase() === "descending";
  const dir = desc ? -1 : 1;
  list.sort((a, b) => dir * a.name.localeCompare(b.name, "zh-Hans-CN"));
  return list;
}

function collectCatalogFilters(
  catalog: AccountCatalog,
  parentId?: string,
): { genres: string[]; studios: string[]; years: number[] } {
  const genreSet = new Set<string>();
  const studioSet = new Set<string>();
  const yearSet = new Set<number>();
  const absorb = (title: MediaTitle, enrichment: TmdbTitleEnrichment | null) => {
    if (title.year && Number.isInteger(title.year) && title.year > 1800) yearSet.add(title.year);
    for (const g of resolveTitleGenres(title, enrichment)) genreSet.add(g);
    if (!enrichment) return;
    for (const s of enrichment.studios) studioSet.add(s);
  };

  if (!parentId) {
    for (const m of catalog.movies) absorb(m.title, m.enrichment);
    for (const s of catalog.tvSeries) absorb(s.title, s.enrichment);
    for (const s of catalog.animeSeries) absorb(s.title, s.enrichment);
  } else {
    const parent = parseEmbyItemId(parentId);
    if (parent?.kind === "library") {
      if (parent.library === "movies") {
        for (const m of catalog.movies) absorb(m.title, m.enrichment);
      } else if (parent.library === "tv") {
        for (const s of catalog.tvSeries) absorb(s.title, s.enrichment);
      } else if (parent.library === "anime") {
        for (const s of catalog.animeSeries) absorb(s.title, s.enrichment);
      }
    } else if (parent?.kind === "movie") {
      const m = catalog.movieById.get(parentId);
      if (m) absorb(m.title, m.enrichment);
    } else if (parent?.kind === "series") {
      const s = catalog.seriesById.get(parentId);
      if (s) absorb(s.title, s.enrichment);
    } else if (parent?.kind === "season") {
      const sea = catalog.seasonById.get(parentId);
      const s = sea ? catalog.seriesById.get(sea.seriesId) : undefined;
      if (s) absorb(s.title, s.enrichment);
    } else if (parent?.kind === "episode") {
      const ep = catalog.episodeById.get(parentId);
      const s = ep ? catalog.seriesById.get(ep.seriesId) : undefined;
      if (s) absorb(s.title, s.enrichment);
    }
  }

  return {
    genres: [...genreSet].sort((a, b) => a.localeCompare(b, "zh-Hans-CN")),
    studios: [...studioSet].sort((a, b) => a.localeCompare(b, "zh-Hans-CN")),
    years: [...yearSet].sort((a, b) => b - a),
  };
}

interface ItemQueryOptions {
  parentId?: string;
  ids?: Set<string>;
  includeItemTypes?: Set<string>;
  excludeItemTypes?: Set<string>;
  filters?: Set<string>;
  genres?: Set<string>;
  genreIds?: Set<string>;
  studios?: Set<string>;
  studioIds?: Set<string>;
  personIds?: Set<string>;
  years?: Set<number>;
  recursive: boolean;
  searchTerm?: string;
  sortBy: string;
  sortOrder: string;
}

function queryItems(
  catalog: AccountCatalog,
  dtoCtx: DtoContext,
  opts: ItemQueryOptions,
): Record<string, unknown>[] {
  let dtos: Record<string, unknown>[] = [];

  if (opts.ids && opts.ids.size > 0) {
    for (const id of opts.ids) {
      const dto = findSingleItemDto(catalog, id, dtoCtx);
      if (dto) dtos.push(dto);
    }
  } else if (opts.includeItemTypes && opts.includeItemTypes.size === 1 && opts.includeItemTypes.has("genre")) {
    dtos = collectCatalogGenreEntries(catalog, {
      ...(opts.parentId ? { parentId: opts.parentId } : {}),
      ...(opts.excludeItemTypes ? { excludeItemTypes: opts.excludeItemTypes } : {}),
    }).map((entry) => buildGenreDto(entry, dtoCtx));
  } else if (opts.parentId && GENRE_ITEM_ID_RE.test(opts.parentId)) {
    const targetGenreId = opts.parentId.toLowerCase();
    const matchesGenre = (dto: Record<string, unknown>): boolean => {
      const list = Array.isArray(dto["GenreItems"]) ? dto["GenreItems"] : [];
      return list.some((g) => isRecord(g) && typeof g["Id"] === "string" && g["Id"].toLowerCase() === targetGenreId);
    };
    for (const m of catalog.movies) {
      const dto = buildMovieDto(m, dtoCtx);
      if (matchesGenre(dto)) dtos.push(dto);
    }
    for (const s of [...catalog.tvSeries, ...catalog.animeSeries]) {
      const dto = buildSeriesDto(s, dtoCtx);
      if (!matchesGenre(dto)) continue;
      dtos.push(dto);
      if (opts.recursive) {
        for (const sea of s.seasons) {
          dtos.push(buildSeasonDto(sea, dtoCtx.serverId));
          for (const ep of sea.episodes) {
            dtos.push(buildEpisodeDto(ep, dtoCtx));
          }
        }
      }
    }
  } else if (opts.parentId) {
    const parent = parseEmbyItemId(opts.parentId);
    if (parent?.kind === "library") {
      if (parent.library === "movies") {
        dtos = catalog.movies.map((m) => buildMovieDto(m, dtoCtx));
      } else {
        const list = parent.library === "anime" ? catalog.animeSeries : catalog.tvSeries;
        if (opts.recursive) {
          for (const s of list) {
            dtos.push(buildSeriesDto(s, dtoCtx));
            for (const sea of s.seasons) {
              dtos.push(buildSeasonDto(sea, dtoCtx.serverId));
              for (const ep of sea.episodes) {
                dtos.push(buildEpisodeDto(ep, dtoCtx));
              }
            }
          }
        } else {
          dtos = list.map((s) => buildSeriesDto(s, dtoCtx));
        }
      }
    } else if (parent?.kind === "series") {
      const s = catalog.seriesById.get(opts.parentId);
      if (s) {
        if (opts.recursive) {
          for (const sea of s.seasons) {
            dtos.push(buildSeasonDto(sea, dtoCtx.serverId));
            for (const ep of sea.episodes) dtos.push(buildEpisodeDto(ep, dtoCtx));
          }
        } else {
          dtos = s.seasons.map((sea) => buildSeasonDto(sea, dtoCtx.serverId));
        }
      }
    } else if (parent?.kind === "season") {
      const sea = catalog.seasonById.get(opts.parentId);
      if (sea) {
        dtos = sea.episodes.map((ep) => buildEpisodeDto(ep, dtoCtx));
      }
    }
  } else if (opts.recursive || (opts.includeItemTypes && opts.includeItemTypes.size > 0)) {
    for (const m of catalog.movies) dtos.push(buildMovieDto(m, dtoCtx));
    for (const s of [...catalog.tvSeries, ...catalog.animeSeries]) {
      dtos.push(buildSeriesDto(s, dtoCtx));
      for (const sea of s.seasons) {
        dtos.push(buildSeasonDto(sea, dtoCtx.serverId));
        for (const ep of sea.episodes) dtos.push(buildEpisodeDto(ep, dtoCtx));
      }
    }
  } else {
    // Non-recursive root query returns top-level movies + series
    for (const m of catalog.movies) dtos.push(buildMovieDto(m, dtoCtx));
    for (const s of [...catalog.tvSeries, ...catalog.animeSeries]) dtos.push(buildSeriesDto(s, dtoCtx));
  }

  // Apply type filters
  if (opts.includeItemTypes && opts.includeItemTypes.size > 0) {
    dtos = dtos.filter((d) => opts.includeItemTypes!.has(String(d["Type"] ?? "").toLowerCase()));
  }
  if (opts.excludeItemTypes && opts.excludeItemTypes.size > 0) {
    dtos = dtos.filter((d) => !opts.excludeItemTypes!.has(String(d["Type"] ?? "").toLowerCase()));
  }

  // Apply play-state filters
  if (opts.filters && opts.filters.size > 0) {
    if (opts.filters.has("isresumable")) {
      dtos = dtos.filter((d) => {
        const id = typeof d["Id"] === "string" ? d["Id"] : "";
        const progress = catalog.movieById.get(id)?.progress ?? catalog.episodeById.get(id)?.progress;
        return Boolean(progress && hasPlaybackResume(progress));
      });
    }
    if (opts.filters.has("isunplayed")) {
      dtos = dtos.filter((d) => {
        const ud = isRecord(d["UserData"]) ? d["UserData"] : {};
        return ud["Played"] !== true;
      });
    }
    if (opts.filters.has("isplayed")) {
      dtos = dtos.filter((d) => {
        const ud = isRecord(d["UserData"]) ? d["UserData"] : {};
        return ud["Played"] === true;
      });
    }
  }

  // Apply metadata facet filters (Genres / GenreIds / Studios / StudioIds / PersonIds / Years)
  if (opts.genres && opts.genres.size > 0) {
    dtos = dtos.filter((d) => {
      const list = Array.isArray(d["Genres"]) ? d["Genres"] : [];
      return list.some((g) => typeof g === "string" && opts.genres!.has(g.toLowerCase()));
    });
  }
  if (opts.genreIds && opts.genreIds.size > 0) {
    dtos = dtos.filter((d) => {
      const list = Array.isArray(d["GenreItems"]) ? d["GenreItems"] : [];
      return list.some((g) => isRecord(g) && typeof g["Id"] === "string" && opts.genreIds!.has(g["Id"].toLowerCase()));
    });
  }
  if (opts.studios && opts.studios.size > 0) {
    dtos = dtos.filter((d) => {
      const list = Array.isArray(d["Studios"]) ? d["Studios"] : [];
      return list.some((s) => isRecord(s) && typeof s["Name"] === "string" && opts.studios!.has(s["Name"].toLowerCase()));
    });
  }
  if (opts.studioIds && opts.studioIds.size > 0) {
    dtos = dtos.filter((d) => {
      const list = Array.isArray(d["Studios"]) ? d["Studios"] : [];
      return list.some((s) => isRecord(s) && typeof s["Id"] === "string" && opts.studioIds!.has(s["Id"].toLowerCase()));
    });
  }
  if (opts.personIds && opts.personIds.size > 0) {
    dtos = dtos.filter((d) => {
      const list = Array.isArray(d["People"]) ? d["People"] : [];
      return list.some((p) => isRecord(p) && typeof p["Id"] === "string" && opts.personIds!.has(p["Id"].toLowerCase()));
    });
  }
  if (opts.years && opts.years.size > 0) {
    dtos = dtos.filter((d) => {
      const y = Number(d["ProductionYear"] ?? 0);
      return Number.isInteger(y) && opts.years!.has(y);
    });
  }

  // Apply SearchTerm
  if (opts.searchTerm) {
    const q = opts.searchTerm.toLowerCase();
    dtos = dtos.filter((d) => {
      const name = String(d["Name"] ?? "").toLowerCase();
      const orig = String(d["OriginalTitle"] ?? "").toLowerCase();
      return name.includes(q) || orig.includes(q);
    });
  }

  // Apply SortBy + SortOrder
  const primarySort = (opts.sortBy.split(",")[0] ?? "SortName").trim().toLowerCase();
  const desc = opts.sortOrder.trim().toLowerCase() === "descending";
  const dir = desc ? -1 : 1;

  dtos.sort((a, b) => {
    if (primarySort === "datecreated") {
      return dir * String(a["DateCreated"] ?? "").localeCompare(String(b["DateCreated"] ?? ""));
    }
    if (primarySort === "communityrating") {
      const ra = Number(a["CommunityRating"] ?? 0);
      const rb = Number(b["CommunityRating"] ?? 0);
      if (ra !== rb) return dir * (ra - rb);
    }
    if (primarySort === "premieredate" || primarySort === "productionyear") {
      const ya = Number(a["ProductionYear"] ?? 0);
      const yb = Number(b["ProductionYear"] ?? 0);
      if (ya !== yb) return dir * (ya - yb);
    }
    if (primarySort === "dateplayed") {
      const da = String((isRecord(a["UserData"]) ? a["UserData"]["LastPlayedDate"] : "") ?? "");
      const db = String((isRecord(b["UserData"]) ? b["UserData"]["LastPlayedDate"] : "") ?? "");
      if (da !== db) return dir * da.localeCompare(db);
    }
    if (primarySort === "indexnumber") {
      const ia = Number(a["IndexNumber"] ?? 0);
      const ib = Number(b["IndexNumber"] ?? 0);
      if (ia !== ib) return dir * (ia - ib);
    }
    return dir * String(a["SortName"] ?? a["Name"] ?? "").localeCompare(
      String(b["SortName"] ?? b["Name"] ?? ""),
      "zh-Hans-CN",
    );
  });

  return dtos;
}

function collectResumableItems(
  catalog: AccountCatalog,
  dtoCtx: DtoContext,
): Record<string, unknown>[] {
  const items: Array<{ lastPlayedAt: string; dto: Record<string, unknown> }> = [];
  for (const m of catalog.movies) {
    if (m.progress && hasPlaybackResume(m.progress)) {
      items.push({ lastPlayedAt: m.progress.lastPlayedAt, dto: buildMovieDto(m, dtoCtx) });
    }
  }
  for (const ep of catalog.episodeById.values()) {
    if (ep.progress && hasPlaybackResume(ep.progress)) {
      items.push({ lastPlayedAt: ep.progress.lastPlayedAt, dto: buildEpisodeDto(ep, dtoCtx) });
    }
  }
  items.sort((a, b) => b.lastPlayedAt.localeCompare(a.lastPlayedAt));
  return items.map((i) => i.dto);
}

function collectNextUpEpisodes(
  catalog: AccountCatalog,
  dtoCtx: DtoContext,
  seriesIdFilter?: string,
): Record<string, unknown>[] {
  const results: Array<{ lastPlayedAt: string; dto: Record<string, unknown> }> = [];
  const allSeries = seriesIdFilter
    ? (() => {
        const s = catalog.seriesById.get(seriesIdFilter);
        return s ? [s] : [];
      })()
    : [...catalog.tvSeries, ...catalog.animeSeries];

  for (const series of allSeries) {
    const flat = series.seasons.flatMap((s) => s.episodes);
    let lastInteractedIdx = -1;
    let latestPlayedAt = "";
    flat.forEach((ep, idx) => {
      if (ep.progress && (ep.progress.played || hasPlaybackResume(ep.progress))) {
        if (!latestPlayedAt || ep.progress.lastPlayedAt >= latestPlayedAt) {
          latestPlayedAt = ep.progress.lastPlayedAt;
          lastInteractedIdx = idx;
        }
      }
    });
    if (lastInteractedIdx === -1) continue;
    const current = flat[lastInteractedIdx]!;
    if (!current.progress?.played) {
      results.push({ lastPlayedAt: latestPlayedAt, dto: buildEpisodeDto(current, dtoCtx) });
      continue;
    }
    const next = flat.slice(lastInteractedIdx + 1).find((ep) => !ep.progress?.played);
    if (next) {
      results.push({ lastPlayedAt: latestPlayedAt, dto: buildEpisodeDto(next, dtoCtx) });
    }
  }
  results.sort((a, b) => b.lastPlayedAt.localeCompare(a.lastPlayedAt));
  return results.map((r) => r.dto);
}

/** Format Emby ticks as a concise Chinese playback progress label (e.g. "已看 42 分钟"). */
export function formatPlaybackProgressLabel(progress: PlaybackProgress | null | undefined): string | null {
  if (!progress) return null;
  if (progress.played) return "已看完";
  if (progress.positionTicks <= 0) return null;
  const minutes = Math.max(1, Math.floor(progress.positionTicks / EMBY_TICKS_PER_SECOND / 60));
  if (progress.durationTicks > 0) {
    const pct = Math.min(99, Math.max(1, Math.round((progress.positionTicks / progress.durationTicks) * 100)));
    return `已看 ${minutes} 分钟 (${pct}%)`;
  }
  return `已看 ${minutes} 分钟`;
}

// ── Small Pure Utilities ─────────────────────────────────────────────────────

function parseCsvSet(raw: string | null): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0),
  );
}

function parseDelimitedSet(raw: string | null): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(/[,|]/)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0),
  );
}

function parseYearSet(raw: string | null): Set<number> {
  if (!raw) return new Set();
  const out = new Set<number>();
  for (const part of raw.split(/[,|]/)) {
    const n = Number(part.trim());
    if (Number.isInteger(n) && n > 1800) out.add(n);
  }
  return out;
}

function parseNonNegInt(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function clampLimit(raw: string | null, fallback: number): number {
  const n = parseNonNegInt(raw, fallback);
  return Math.max(1, Math.min(n, 1000));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
