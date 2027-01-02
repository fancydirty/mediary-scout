/**
 * assrt.net(伪射手)字幕 API 客户端。免费官方 API,零反爬。两段式:
 *   search(keyword) → sub/search → 候选降维成 {id, title, lang}(agent 只看这些)
 *   detail(id)      → sub/detail → 该字幕包的 filelist(文件名 + 单集直链)
 * 容错策略:任何非命中——空结果 / 配额超限(30900)/ invalid token
 * (20001)/ HTTP 错误 / 网络异常——一律返回空,绝不抛错,让上层软评判。
 */
import { cleanSubtitleTitle, subtitleLanguageLabel, subtitleFormat } from "./sync/subtitle-display.js";
import { safeSubtitleLabel } from "./sync/subtitle.js";

const ASSRT_BASE_URL = "https://api.assrt.net/v1";
const ASSRT_FETCH_TIMEOUT_MS = 15000;

export type SubtitleSearchIssue = "timeout" | "rate_limited" | "source_failed";
export type SubtitleSearchWarning = (issue?: SubtitleSearchIssue) => void;
export class SubtitleSourceHttpError extends Error {
  constructor(readonly status: number) { super("Subtitle source HTTP " + status); }
}
export function subtitleSearchIssue(error: unknown): SubtitleSearchIssue {
  if (error instanceof SubtitleSourceHttpError && (error.status === 429 || error.status === 493)) return "rate_limited";
  if (error instanceof Error && error.name === "TimeoutError" ||
      error instanceof SubtitleSourceHttpError && (error.status === 408 || error.status === 504)) return "timeout";
  return "source_failed";
}

export type AssrtFetchJson = (url: string) => Promise<unknown>;

export type SubtitleCandidateSource = "assrt" | "subdl" | "xunlei" | "connector";

export interface AssrtCandidate {
  id: number;
  /** Subtitle source brand (absent on legacy assrt callers → defaults to "assrt"). */
  source?: SubtitleCandidateSource;
  /** Provider-specific external key (e.g. SubDL path) for stateless detail fetches. */
  externalId?: string;
  /** native_name(中文名)· videoname(发布名),给 agent 语义判断用。 */
  title: string;
  /** 语言标签,如 "英 简 双语"。空串表示未知。 */
  lang: string;
  /** 社区评分(vote_score)。API 无排序参数,这是给 agent 的"大家选择"证据。 */
  voteScore?: number;
  versions?: number;
  formats?: string[];
  /** 字幕组/来源站(release_site),质量语义判断的证据。 */
  releaseSite?: string;
  /** 上传时间(upload_time),新旧判断证据。 */
  uploadTime?: string;
}

export interface AssrtSubtitleFile {
  filename: string;
  /** Empty for inline subtitle files: these must never initiate an external download. */
  url: string;
  inlineText?: string;
}

export interface SubtitleCandidateRef {
  id: number;
  source?: SubtitleCandidateSource | undefined;
  externalId?: string | undefined;
  filenameHint?: string | undefined;
}

/** The subtitle-provider surface the orchestrator/sandbox depend on (search +
 *  detail). AssrtSubtitleProvider & CompositeSubtitleProvider implement it;
 *  tests inject a spy of the same shape. */
export interface AssrtProviderPort {
  search(keyword: string): Promise<AssrtCandidate[]>;
  detail(id: number): Promise<AssrtSubtitleFile[]>;
  detailByCandidate?(input: SubtitleCandidateRef): Promise<AssrtSubtitleFile[]>;
  resolveCandidateSource?(id: number): SubtitleCandidateSource | undefined;
}

export interface AssrtSubtitleProviderOptions {
  token: string;
  seasonNumber?: number | undefined;
  episodeNumber?: number | undefined;
  signal?: AbortSignal | undefined;
  fetchJson?: AssrtFetchJson;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

const ASSRT_EPISODE_RE = /(?:^|[/\\\s._\-[\]()【（])S0*(\d{1,2})E0*(\d{1,4})(?=$|[/\\\s._\-[\]()】）vV])/i;
function normalizeTitleColons(raw: string): string {
  if (!raw.includes(":") && !raw.includes("：")) return raw;
  const nfkc = raw.normalize("NFKC");
  if (/[a-z][a-z0-9+.-]*:\/\//i.test(nfkc) || /\bmagnet:/i.test(nfkc) || /\[[0-9a-f:]+\]:\d+/i.test(nfkc) ||
      /(?:^|[\s,(])(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}(?:$|[\s,)])/i.test(nfkc) ||
      /(?:^|[\s"'(\[])[a-z]:[\\/]/i.test(nfkc) || /:\//.test(nfkc) || /:\d{2,5}(?:$|[/?#\s])/i.test(nfkc)) {
    return raw;
  }
  return raw.replace(/\s*[：:]\s+/g, " · ").replace(/：/g, " · ");
}

export class AssrtSubtitleProvider {
  private readonly token: string;
  private readonly seasonNumber: number | undefined;
  private readonly episodeNumber: number | undefined;
  private readonly fetchJson: AssrtFetchJson;

  constructor(options: AssrtSubtitleProviderOptions) {
    this.token = options.token;
    this.seasonNumber = options.seasonNumber;
    this.episodeNumber = options.episodeNumber;
    this.fetchJson = options.fetchJson ?? ((url: string) => defaultAssrtFetchJson(url, options.signal));
  }

  /** Search assrt for a keyword. Returns [] on ANY miss/error (never throws). */
  async search(keyword: string, onIncomplete?: SubtitleSearchWarning): Promise<AssrtCandidate[]> {
    const failed = (issue: SubtitleSearchIssue = "source_failed") => { onIncomplete?.(issue); return []; };
    const url = `${ASSRT_BASE_URL}/sub/search?token=${encodeURIComponent(this.token)}&q=${encodeURIComponent(keyword)}&cnt=15`;
    let body: unknown;
    try {
      body = await this.fetchJson(url);
    } catch (error) {
      return failed(subtitleSearchIssue(error));
    }
    if (isRecord(body) && body["status"] === 30900) return failed("rate_limited");
    if (!isRecord(body) || body["status"] !== 0) return failed();
    const sub = body["sub"];
    if (!isRecord(sub)) return failed();
    const subs = sub["subs"];
    // No-result sends an empty OBJECT {}, a hit sends an ARRAY — so guard on Array.
    if (!Array.isArray(subs)) return isRecord(subs) && Object.keys(subs).length === 0 ? [] : failed();
    const out: AssrtCandidate[] = [];
    for (const entry of subs) {
      if (!isRecord(entry)) continue;
      const id = entry["id"];
      if (typeof id !== "number") continue;
      const nativeName = str(entry["native_name"]).trim();
      const videoName = str(entry["videoname"]).trim();
      const publicPart = (s: string) => safeSubtitleLabel(s, 512) && !(this.token.length >= 4 && s.includes(this.token)) ? s : "";
      const publicTitlePart = (s: string) => publicPart(normalizeTitleColons(s));
      const title = cleanSubtitleTitle(publicTitlePart(nativeName), publicTitlePart(videoName)) || "射手网字幕";
      let lang = isRecord(entry["lang"]) ? cleanSubtitleTitle(publicPart(str(entry["lang"]["desc"]).trim())) : "";
      const descriptors = Array.isArray(entry["filelist"]) ? entry["filelist"].slice(0, 120).flatMap(file => {
        const name = isRecord(file) ? publicPart(str(file["f"]).trim()) : "";
        const format = subtitleFormat(name);
        if (!format || format === "zip") return [];
        const epMatch = ASSRT_EPISODE_RE.exec(name);
        return [{
          format,
          language: subtitleLanguageLabel("", name),
          season: epMatch ? Number(epMatch[1]) : undefined,
          episode: epMatch ? Number(epMatch[2]) : undefined,
        }];
      }) : [];
      const hasExplicitEpisodes = descriptors.some(d => d.episode !== undefined);
      const relevantDescriptors = hasExplicitEpisodes && this.episodeNumber !== undefined
        ? descriptors.filter(d => d.episode === undefined || (d.episode === this.episodeNumber &&
            (this.seasonNumber === undefined || d.season === this.seasonNumber)))
        : descriptors;
      const fileCount = relevantDescriptors.length || (hasExplicitEpisodes && this.episodeNumber !== undefined ? 0 : Number(entry["file_count"]));
      if (relevantDescriptors.length) {
        const distinct = [...new Set(relevantDescriptors.map(d => d.language).filter(Boolean))];
        if (distinct.length) lang = distinct.join(" · ");
      }
      // Community-pick evidence: the API can't sort by votes/downloads, so we
      // surface what search already returns (vote_score/release_site/upload_time)
      // and let the agent weigh it semantically. Keys omitted when absent.
      const voteScoreRaw = entry["vote_score"];
      const voteScore = typeof voteScoreRaw === "number" ? voteScoreRaw : undefined;
      const releaseSite = publicPart(str(entry["release_site"]).trim());
      const uploadTime = str(entry["upload_time"]).trim();
      out.push({
        id,
        title,
        lang,
        ...(relevantDescriptors.length > 1 ? { formats: [...new Set(relevantDescriptors.map(d => d.format.toUpperCase()))] } : {}),
        ...(Number.isInteger(fileCount) && fileCount > 1 && fileCount <= 120 ? { versions: fileCount } : {}),
        ...(voteScore === undefined ? {} : { voteScore }),
        ...(releaseSite ? { releaseSite } : {}),
        ...(uploadTime ? { uploadTime } : {}),
      });
    }
    if (out.length !== subs.length) onIncomplete?.();
    return out;
  }

  /** Fetch one subtitle package's downloadable files. Prefers the per-episode
   *  filelist; falls back to the whole-package zip. [] on any miss/error. */
  async detail(id: number): Promise<AssrtSubtitleFile[]> {
    const url = `${ASSRT_BASE_URL}/sub/detail?token=${encodeURIComponent(this.token)}&id=${id}`;
    let body: unknown;
    try {
      body = await this.fetchJson(url);
    } catch {
      return [];
    }
    if (!isRecord(body) || body["status"] !== 0) return [];
    const sub = body["sub"];
    if (!isRecord(sub) || !Array.isArray(sub["subs"]) || sub["subs"].length === 0) return [];
    const record = sub["subs"][0];
    if (!isRecord(record)) return [];
    const filelist = record["filelist"];
    if (Array.isArray(filelist) && filelist.length > 0) {
      const files: AssrtSubtitleFile[] = [];
      for (const item of filelist) {
        if (!isRecord(item)) continue;
        const filename = str(item["f"]).trim();
        const fileUrl = str(item["url"]).trim();
        if (filename && fileUrl) files.push({ filename, url: fileUrl });
      }
      if (files.length > 0) return files;
    }
    // Fallback: the whole-package zip.
    const zipName = str(record["filename"]).trim();
    const zipUrl = str(record["url"]).trim();
    return zipName && zipUrl ? [{ filename: zipName, url: zipUrl }] : [];
  }
}

async function defaultAssrtFetchJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const timeoutSignal = AbortSignal.timeout(ASSRT_FETCH_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(url, {
    method: "GET",
    redirect: "error",
    headers: { Accept: "application/json" },
    signal: combinedSignal,
  });
  if (!response.ok) {
    throw new SubtitleSourceHttpError(response.status);
  }
  return response.json();
}
