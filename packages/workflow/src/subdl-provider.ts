import { subtitleSearchIssue, SubtitleSourceHttpError, type SubtitleSearchIssue, type SubtitleSearchWarning } from "./subtitle-provider.js";
/**
 * SubDL official free REST API subtitle client (`https://api.subdl.com/api/v1/subtitles`).
 * - Official API, zero CAPTCHA, supports precise `tmdb_id` + `languages=ZH` matching.
 * - Soft-fail philosophy (aligned with AssrtSubtitleProvider): any miss / quota /
 *   network error returns `[]` and never throws to break acquisition.
 */
import { createHash } from "node:crypto";
import type { AssrtCandidate, AssrtFetchJson, AssrtProviderPort, AssrtSubtitleFile } from "./subtitle-provider.js";

const SUBDL_API_BASE = "https://api.subdl.com/api/v1/subtitles";
const SUBDL_DOWNLOAD_BASE = "https://dl.subdl.com";
const SUBDL_TIMEOUT_MS = 15_000;
const SUBDL_SYNTHETIC_ID_BASE = 2_000_000_000;
const SUBDL_SYNTHETIC_ID_SPAN = 90_000_000;
const MAX_CACHED_ROUTES = 256;

export interface SubdlSubtitleProviderOptions {
  apiKey: string;
  tmdbId?: number;
  mediaType?: "movie" | "tv" | "anime";
  seasonNumber?: number;
  episodeNumber?: number;
  signal?: AbortSignal | undefined;
  fetchJson?: AssrtFetchJson;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function stableSubdlSyntheticId(externalPath: string): number {
  const hash = createHash("sha256").update(`subdl:${externalPath}`).digest();
  const num = hash.readUInt32BE(0) % SUBDL_SYNTHETIC_ID_SPAN;
  return SUBDL_SYNTHETIC_ID_BASE + num + 1;
}

export function sanitizeSubdlExternalPath(rawPath: string): string | null {
  let candidate = rawPath.trim();
  if (!candidate || candidate.length > 320) return null;
  if (/^https:\/\//i.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      if (parsed.origin !== SUBDL_DOWNLOAD_BASE || parsed.search || parsed.hash) {
        return null;
      }
      candidate = parsed.pathname;
    } catch {
      return null;
    }
  }
  if (!candidate.startsWith("/") || candidate.startsWith("//")) return null;
  // Block percent-encoding, dot-segments, query/hash, whitespace, backslashes, and control chars.
  if (/[%?#\\]|\.\.|[\u0000-\u001f\u007f\s]/.test(candidate)) return null;
  if (!/^\/subtitle\/[A-Za-z0-9._/-]+$/.test(candidate)) return null;
  if (candidate.length > 280) return null;
  try {
    const resolved = new URL(candidate, SUBDL_DOWNLOAD_BASE);
    if (resolved.origin !== SUBDL_DOWNLOAD_BASE || resolved.pathname !== candidate) {
      return null;
    }
  } catch {
    return null;
  }
  return candidate;
}

function inferSubdlFilename(safePath: string, fallbackId?: number): string {
  const baseName = safePath.slice(safePath.lastIndexOf("/") + 1);
  if (/\.(?:zip|srt|ass|ssa|vtt|sup)$/i.test(baseName)) {
    return baseName;
  }
  return fallbackId !== undefined ? `subdl-${fallbackId}.zip` : "subdl-package.zip";
}

function normalizeSubdlLang(rawLang: string): string {
  const upper = rawLang.trim().toUpperCase();
  if (!upper) return "中文";
  if (upper === "ZH" || upper === "ZH_BG" || upper === "CHINESE" || upper.includes("CHINESE")) {
    return "中文字幕";
  }
  return rawLang.trim();
}

export class SubdlSubtitleProvider implements AssrtProviderPort {
  private readonly apiKey: string;
  private readonly tmdbId: number | undefined;
  private readonly mediaType: "movie" | "tv" | "anime" | undefined;
  private readonly seasonNumber: number | undefined;
  private readonly episodeNumber: number | undefined;
  private readonly fetchJson: AssrtFetchJson;
  private readonly pathById = new Map<number, { path: string; filename: string }>();

  constructor(options: SubdlSubtitleProviderOptions) {
    this.apiKey = options.apiKey.trim();
    this.tmdbId = options.tmdbId;
    this.mediaType = options.mediaType;
    this.seasonNumber =
      typeof options.seasonNumber === "number" && Number.isInteger(options.seasonNumber) && options.seasonNumber > 0
        ? options.seasonNumber
        : undefined;
    this.episodeNumber =
      typeof options.episodeNumber === "number" && Number.isInteger(options.episodeNumber) && options.episodeNumber > 0
        ? options.episodeNumber
        : undefined;
    this.fetchJson =
      options.fetchJson ??
      ((url: string) => defaultSubdlFetchJson(url, options.signal));
  }

  resolveCandidateSource(): "subdl" {
    return "subdl";
  }

  private rememberRoute(id: number, path: string, filename: string): void {
    if (this.pathById.has(id)) {
      this.pathById.delete(id);
    } else if (this.pathById.size >= MAX_CACHED_ROUTES) {
      const oldest = this.pathById.keys().next().value;
      if (oldest !== undefined) this.pathById.delete(oldest);
    }
    this.pathById.set(id, { path, filename });
  }

  private async queryApi(
    params: URLSearchParams,
    onIncomplete?: SubtitleSearchWarning,
  ): Promise<{ candidates: AssrtCandidate[]; rateLimited: boolean }> {
    const failed = (issue: SubtitleSearchIssue = "source_failed") => {
      onIncomplete?.(issue);
      return { candidates: [] as AssrtCandidate[], rateLimited: issue === "rate_limited" };
    };
    const url = `${SUBDL_API_BASE}?${params.toString()}`;
    let body: unknown;
    try {
      body = await this.fetchJson(url);
    } catch (error) {
      return failed(subtitleSearchIssue(error));
    }
    if (!isRecord(body) || body["status"] !== true) return failed();
    const subs = body["subtitles"];
    if (!Array.isArray(subs)) return failed();

    const out: AssrtCandidate[] = [];
    const seenIds = new Set<number>();

    for (const raw of subs) {
      if (!isRecord(raw)) continue;
      const safePath = sanitizeSubdlExternalPath(str(raw["url"]));
      if (!safePath) continue;
      const id = stableSubdlSyntheticId(safePath);
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const releaseName = str(raw["release_name"]).trim();
      const name = str(raw["name"]).trim();
      const title = releaseName || name || `SubDL ${safePath.slice(-12)}`;
      const lang = normalizeSubdlLang(str(raw["lang"]) || str(raw["language"]));
      const author = str(raw["author"]).trim();
      const season = typeof raw["season"] === "number" && raw["season"] > 0 ? `S${String(raw["season"]).padStart(2, "0")}` : "";
      const episode = typeof raw["episode"] === "number" && raw["episode"] > 0 ? `E${String(raw["episode"]).padStart(2, "0")}` : "";
      const tag = season || episode ? ` ${season}${episode}` : "";
      const filename = inferSubdlFilename(safePath, id);

      this.rememberRoute(id, safePath, filename);
      out.push({
        id,
        source: "subdl",
        externalId: safePath,
        title: `${title}${tag}`.trim(),
        lang,
        releaseSite: author ? `SubDL · ${author}` : "SubDL",
      });
      if (out.length >= 15) break;
    }
    if (!out.length && subs.length) onIncomplete?.();
    return { candidates: out, rateLimited: false };
  }

  async search(keyword: string, onIncomplete?: SubtitleSearchWarning): Promise<AssrtCandidate[]> {
    if (!this.apiKey) return [];

    const applyMediaParams = (params: URLSearchParams) => {
      if (this.mediaType === "movie") {
        params.set("type", "movie");
      } else if (this.mediaType === "tv" || this.mediaType === "anime") {
        // SubDL API only distinguishes `movie` vs `tv`; anime series live under `tv`.
        params.set("type", "tv");
        if (this.seasonNumber) params.set("season_number", String(this.seasonNumber));
        if (this.episodeNumber) params.set("episode_number", String(this.episodeNumber));
      }
    };

    // Prefer exact TMDB ID match first when known; fall back to keyword search if empty.
    if (this.tmdbId && Number.isInteger(this.tmdbId) && this.tmdbId > 0) {
      const tmdbParams = new URLSearchParams({
        api_key: this.apiKey,
        tmdb_id: String(this.tmdbId),
        languages: "ZH,ZH_BG",
        subs_per_page: "15",
      });
      applyMediaParams(tmdbParams);
      const byTmdb = await this.queryApi(tmdbParams, onIncomplete);
      if (byTmdb.candidates.length > 0 || byTmdb.rateLimited) return byTmdb.candidates;
    }

    const trimmed = keyword.trim();
    if (!trimmed) return [];
    const kwParams = new URLSearchParams({
      api_key: this.apiKey,
      film_name: trimmed,
      languages: "ZH,ZH_BG",
      subs_per_page: "15",
    });
    applyMediaParams(kwParams);
    return (await this.queryApi(kwParams, onIncomplete)).candidates;
  }

  async detailByExternalId(externalPath: string): Promise<AssrtSubtitleFile[]> {
    const safePath = sanitizeSubdlExternalPath(externalPath);
    if (!safePath) return [];
    return [{ filename: inferSubdlFilename(safePath), url: `${SUBDL_DOWNLOAD_BASE}${safePath}` }];
  }

  async detail(id: number): Promise<AssrtSubtitleFile[]> {
    const cached = this.pathById.get(id);
    if (!cached) return [];
    return [{ filename: cached.filename, url: `${SUBDL_DOWNLOAD_BASE}${cached.path}` }];
  }
}

async function defaultSubdlFetchJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const timeoutSignal = AbortSignal.timeout(SUBDL_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(url, {
    method: "GET",
    redirect: "error",
    headers: { Accept: "application/json", "User-Agent": "MediaryScout/1.0" },
    signal: combinedSignal,
  });
  if (!response.ok) {
    throw new SubtitleSourceHttpError(response.status);
  }
  return response.json();
}
