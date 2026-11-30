/**
 * Zero-API-key Chinese subtitle provider backed by Xunlei's public subtitle oracle
 * (`https://api-shoulei-ssl.xunlei.com/oracle/subtitle`).
 *
 * - Zero API key, zero registration, zero CAPTCHA — works out of the box for Chinese users.
 * - Direct HTTPS `.srt` / `.ass` / `.ssa` / `.vtt` downloads (no RAR/7z archive unpacking needed).
 * - Strict HTTPS host allowlist (`*.geilijiasu.com`, `*.sandai.net`, `*.xunlei.com`) + `redirect: "error"` on JSON queries.
 * - Soft-fail philosophy (aligned with AssrtSubtitleProvider & SubdlSubtitleProvider): any miss or outage returns `[]`.
 */
import { createHash } from "node:crypto";
import type { AssrtCandidate, AssrtFetchJson, AssrtProviderPort, AssrtSubtitleFile } from "./subtitle-provider.js";

const XUNLEI_ORACLE_ENDPOINT = "https://api-shoulei-ssl.xunlei.com/oracle/subtitle";
const XUNLEI_TIMEOUT_MS = 15_000;
export const XUNLEI_SYNTHETIC_MIN_ID = 1_000_000_001;
export const XUNLEI_SYNTHETIC_MAX_ID = 1_999_999_999;
const XUNLEI_SYNTHETIC_ID_BASE = 1_000_000_000;
const XUNLEI_SYNTHETIC_ID_SPAN = 900_000_000;
const MAX_CACHED_ROUTES = 256;
const MAX_RESULTS_PER_SEARCH = 15;

const SUPPORTED_TEXT_EXTS = new Set(["srt", "ass", "ssa", "vtt"]);
const TRUSTED_CDN_SUFFIXES = [".geilijiasu.com", ".sandai.net", ".xunlei.com"];

export interface XunleiSubtitleProviderOptions {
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

function stableXunleiSyntheticId(externalUrl: string): number {
  const hash = createHash("sha256").update(`xunlei:${externalUrl}`).digest();
  const num = hash.readUInt32BE(0) % XUNLEI_SYNTHETIC_ID_SPAN;
  return XUNLEI_SYNTHETIC_ID_BASE + num + 1;
}

export function sanitizeXunleiSubtitleUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) return null;
  // Reject dot-segments & backslashes BEFORE WHATWG URL normalization resolves them away!
  if (trimmed.includes("..") || trimmed.includes("\\") || /%2e/i.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.port || parsed.username || parsed.password || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase();
  const trusted = TRUSTED_CDN_SUFFIXES.some((suffix) => host.endsWith(suffix));
  if (!trusted) return null;
  if (parsed.pathname.includes("..") || parsed.pathname.includes("\\") || /%2e/i.test(parsed.pathname)) {
    return null;
  }
  const extMatch = /\.([a-z0-9]{2,5})$/i.exec(parsed.pathname);
  const ext = extMatch?.[1]?.toLowerCase() ?? "";
  if (!SUPPORTED_TEXT_EXTS.has(ext)) return null;
  return parsed.toString();
}

function normalizeXunleiFilename(rawName: string, safeUrl: string, fallbackExt: string): string {
  const cleaned = rawName.replace(/[\\/\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  const ext = SUPPORTED_TEXT_EXTS.has(fallbackExt.toLowerCase()) ? fallbackExt.toLowerCase() : "srt";
  if (cleaned) {
    const extMatch = /\.((?:srt|ass|ssa|vtt))$/i.exec(cleaned);
    if (extMatch) {
      const actualExt = extMatch[1]!.toLowerCase();
      const stem = cleaned.slice(0, cleaned.length - actualExt.length - 1).trim();
      const safeStem = (stem || "xunlei-subtitle").slice(0, 174);
      return `${safeStem}.${actualExt}`;
    }
    return `${cleaned.slice(0, 174)}.${ext}`;
  }
  const urlBase = safeUrl.slice(safeUrl.lastIndexOf("/") + 1).split("?")[0] ?? "";
  return urlBase && /\.(?:srt|ass|ssa|vtt)$/i.test(urlBase) ? urlBase : `xunlei-subtitle.${ext}`;
}

function normalizeXunleiLang(languages: unknown, simpleName: string, rawName: string): string {
  const tags = Array.isArray(languages)
    ? languages
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter((s) => s.length > 0 && s !== "默认")
    : [];
  const merged = `${tags.join(" ")} ${simpleName} ${rawName}`;
  const isBilingual = /双语|中英|简英|繁英|chs[.&_-]?eng|cht[.&_-]?eng/i.test(merged);
  const isSimp = /简体|简中|chs|gb|sc\b/i.test(merged);
  const isTrad = /繁体|繁體|繁中|cht|big5|tc\b/i.test(merged);
  if (isBilingual && isSimp) return "简英双语";
  if (isBilingual && isTrad) return "繁英双语";
  if (isBilingual) return "中英双语";
  if (isSimp && isTrad) return "简繁中文";
  if (isSimp) return "简体中文";
  if (isTrad) return "繁体中文";
  if (tags.length > 0) return tags.join(" ");
  return "中文字幕";
}

function rankXunleiCandidate(c: AssrtCandidate, ext: string): number {
  let score = typeof c.voteScore === "number" ? c.voteScore : 0;
  const hay = `${c.lang} ${c.title}`;
  if (/双语|中英|简英/.test(hay)) score += 40;
  else if (/简体|简中|chs/i.test(hay)) score += 30;
  else if (/繁体|繁中|中文|cht/i.test(hay)) score += 20;
  if (ext === "ass") score += 6;
  else if (ext === "srt") score += 4;
  if (/HDTS|CAM|TS\b/i.test(c.title)) score -= 25;
  return score;
}

export class XunleiSubtitleProvider implements AssrtProviderPort {
  private readonly mediaType: "movie" | "tv" | "anime" | undefined;
  private readonly seasonNumber: number | undefined;
  private readonly episodeNumber: number | undefined;
  private readonly fetchJson: AssrtFetchJson;
  private readonly routeById = new Map<number, { url: string; filename: string }>();

  constructor(options: XunleiSubtitleProviderOptions = {}) {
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
      options.fetchJson ?? ((url: string) => defaultXunleiFetchJson(url, options.signal));
  }

  resolveCandidateSource(): "xunlei" {
    return "xunlei";
  }

  private rememberRoute(id: number, route: { url: string; filename: string }): void {
    if (this.routeById.has(id)) {
      this.routeById.delete(id);
    } else if (this.routeById.size >= MAX_CACHED_ROUTES) {
      const oldest = this.routeById.keys().next().value;
      if (oldest !== undefined) this.routeById.delete(oldest);
    }
    this.routeById.set(id, route);
  }

  private async queryOnce(nameQuery: string): Promise<Array<{ candidate: AssrtCandidate; rank: number }>> {
    const url = `${XUNLEI_ORACLE_ENDPOINT}?gcid=&cid=&name=${encodeURIComponent(nameQuery)}`;
    let body: unknown;
    try {
      body = await this.fetchJson(url);
    } catch {
      return [];
    }
    if (!isRecord(body) || body["code"] !== 0 || !Array.isArray(body["data"])) {
      return [];
    }
    const items: Array<{ candidate: AssrtCandidate; rank: number }> = [];
    const seenUrls = new Set<string>();
    for (const raw of body["data"]) {
      if (!isRecord(raw)) continue;
      const safeUrl = sanitizeXunleiSubtitleUrl(str(raw["url"]));
      if (!safeUrl || seenUrls.has(safeUrl)) continue;
      seenUrls.add(safeUrl);

      const rawExt = str(raw["ext"]).trim().toLowerCase();
      const urlExtMatch = /\.([a-z0-9]{2,5})$/i.exec(new URL(safeUrl).pathname);
      const ext = SUPPORTED_TEXT_EXTS.has(rawExt) ? rawExt : (urlExtMatch?.[1]?.toLowerCase() ?? "srt");
      if (!SUPPORTED_TEXT_EXTS.has(ext)) continue;

      const rawName = str(raw["name"]).trim();
      const simpleName = str(raw["simple_name"]).trim();
      const extraName = str(raw["extra_name"]).trim();
      const filename = normalizeXunleiFilename(rawName || simpleName, safeUrl, ext);
      const lang = normalizeXunleiLang(raw["languages"], simpleName, rawName);
      const title =
        simpleName && rawName && !rawName.includes(simpleName)
          ? `${simpleName} · ${rawName}`
          : rawName || simpleName || filename;
      const rawScore = raw["score"];
      const voteScore = typeof rawScore === "number" && Number.isFinite(rawScore) ? rawScore : undefined;

      let id = stableXunleiSyntheticId(safeUrl);
      while (this.routeById.has(id) && this.routeById.get(id)?.url !== safeUrl) {
        id = id >= XUNLEI_SYNTHETIC_MAX_ID ? XUNLEI_SYNTHETIC_MIN_ID : id + 1;
      }
      this.rememberRoute(id, { url: safeUrl, filename });
      const candidate: AssrtCandidate = {
        id,
        source: "xunlei",
        externalId: safeUrl,
        title: title.slice(0, 200),
        lang,
        ...(voteScore !== undefined && voteScore > 0 ? { voteScore } : {}),
        releaseSite: extraName ? `迅雷字幕${extraName}` : "迅雷字幕",
      };
      items.push({ candidate, rank: rankXunleiCandidate(candidate, ext) });
    }
    return items;
  }

  async search(keyword: string): Promise<AssrtCandidate[]> {
    const trimmed = keyword.trim();
    if (!trimmed) return [];

    const queries: string[] = [];
    const hasEpisodeTag = /S\d{1,2}E\d{1,3}/i.test(trimmed);
    if (!hasEpisodeTag && (this.mediaType === "tv" || this.mediaType === "anime") && this.seasonNumber) {
      const s = String(this.seasonNumber).padStart(2, "0");
      if (this.episodeNumber) {
        const e = String(this.episodeNumber).padStart(2, "0");
        queries.push(`${trimmed} S${s}E${e}`);
      } else {
        queries.push(`${trimmed} S${s}E01`);
      }
    }
    queries.push(trimmed);

    const seenUrls = new Set<string>();
    const combined: Array<{ candidate: AssrtCandidate; rank: number }> = [];
    const perQueryCap = queries.length > 1 ? Math.ceil(MAX_RESULTS_PER_SEARCH / 2) : MAX_RESULTS_PER_SEARCH;
    for (const q of queries) {
      const rows = await this.queryOnce(q);
      let addedFromQuery = 0;
      for (const row of rows) {
        const key = row.candidate.externalId ?? String(row.candidate.id);
        if (seenUrls.has(key)) continue;
        seenUrls.add(key);
        combined.push(row);
        addedFromQuery += 1;
        if (addedFromQuery >= perQueryCap) break;
      }
    }

    combined.sort((a, b) => b.rank - a.rank);
    return combined.slice(0, MAX_RESULTS_PER_SEARCH).map((entry) => entry.candidate);
  }

  async detailByExternalId(externalUrl: string, filenameHint?: string): Promise<AssrtSubtitleFile[]> {
    const safeUrl = sanitizeXunleiSubtitleUrl(externalUrl);
    if (!safeUrl) return [];
    const extMatch = /\.([a-z0-9]{2,5})$/i.exec(new URL(safeUrl).pathname);
    const ext = extMatch?.[1]?.toLowerCase() ?? "srt";
    const filename = normalizeXunleiFilename(filenameHint ?? "", safeUrl, ext);
    return [{ filename, url: safeUrl }];
  }

  async detail(id: number): Promise<AssrtSubtitleFile[]> {
    const route = this.routeById.get(id);
    if (!route) return [];
    return [{ filename: route.filename, url: route.url }];
  }
}

async function defaultXunleiFetchJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const timeoutSignal = AbortSignal.timeout(XUNLEI_TIMEOUT_MS);
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: effectiveSignal,
  });
  if (!response.ok) {
    throw new Error(`xunlei subtitle request failed with HTTP ${response.status}`);
  }
  return response.json();
}
