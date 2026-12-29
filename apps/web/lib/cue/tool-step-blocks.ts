import type { CueLookupResult } from "@media-track/workflow/sync";
import type { SourceSetup } from "./source-setup";

export type SourceReceipt = Pick<CueLookupResult, "status" | "count" | "fourKCount" | "obtained" | "playable"> & {
  aired?: boolean; sourceSetup?: SourceSetup; message?: string; partial?: boolean | undefined; webSearch?: boolean;
};
export function lookupLine(result: SourceReceipt) {
  const status = {
    found: result.webSearch
      ? `联网找到 ${result.count} 个候选 · 仅核对了部分公开结果`
      : `找到 ${result.count} 个候选${result.partial ? " · 查询不完整" : ""}`,
    empty: "未找到匹配资源",
    unconfigured: result.sourceSetup === "connect_drive" ? "需要连接网盘" : result.sourceSetup === "disabled" ? "片源已停用" : "未接入搜索源",
    unavailable: "暂时查不到资源状态",
    offline: "主设备离线",
    inconclusive: "候选尚未核实完",
    unknown_episode: "未核实到播出信息",
  }[result.status];
  return [
    ...(result.aired === undefined ? [] : [result.aired ? "已播" : "未播"]),
    result.playable ? "可以播放" : result.obtained ? "在库，暂不可播" : "未入库",
    result.message || status,
    ...(result.fourKCount === undefined ? [] : [result.fourKCount ? `其中 ${result.fourKCount} 个标注 4K` : "候选未明确标注 4K"]),
  ].join(" · ");
}

export const CUE_UNVERIFIED_MEDIA = "unverified_media";

/** A step marker scopes SDK interaction state, but isn't visible chat content. */
export function findAdjacentCueToolStepBlock<T extends { kind: string }>(blocks: readonly T[]): T | undefined {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (!block || block.kind === "stepBoundary") continue;
    return block.kind === "toolSteps" ? block : undefined;
  }
  return undefined;
}

export function summarizeCueToolResult(name: string, output: unknown): string | null {
  if (!output || typeof output !== "object") return null;
  const out = output as Record<string, unknown>;
  if (out.duplicate === true && typeof out.previousSummary === "string") return `已跳过重复调用 · ${out.previousSummary}`;
  if (name === "queryLibrary" && Array.isArray(out.matches)) return `命中 ${out.matches.length} 部`;
  if (name === "searchTmdb" && Array.isArray(out.results)) return `找到 ${out.results.length} 部候选`;
  if (name === "checkMovieResources" || name === "checkEpisodeResources") {
    if (out.status === "found" && typeof out.count === "number") return `核实到 ${out.count} 个候选`;
    if (out.status === "empty") return "未找到匹配资源";
    if (out.status === "unconfigured") return out.sourceSetup === "connect_drive" ? "网盘尚未连接" : "尚无可用片源";
    return "尚未核实片源";
  }
  if (name === "searchPastConversations" && Array.isArray(out.hits)) return `回溯 ${out.hits.length} 条记录`;
  if (name === "webSearchMedia" && Array.isArray(out.hits)) return `检索到 ${out.hits.length} 条线索`;
  if (name === "readWebPage") return typeof out.content === "string" && out.content.length > 0 ? "已读取网页正文" : "未读到网页正文";
  if (name === "inspectDrivesAndQueue" && Array.isArray(out.drives)) {
    const active = typeof out.activeQueueCount === "number" ? out.activeQueueCount : 0;
    return `${out.drives.length} 个网盘 · ${active} 个进行中任务`;
  }
  if (name === "viewCueFile") return out.ok === true ? "已查阅记忆档案" : "未找到影伴档案";
  if (name === "manageCueFile") return out.ok === true && typeof out.changeSummary === "string" ? out.changeSummary : "档案未修改";
  if (out.status === CUE_UNVERIFIED_MEDIA) return "未找到已核实的影片，未发起确认";
  return null;
}

export type CueWebSource = {
  title: string;
  url: string;
  domain: string;
  snippet: string;
};

export type CueClue = {
  id: string;
  label: string;
  detail: string | null;
  status: "running" | "done" | "error";
  hasEvidence?: boolean | undefined;
  sources?: CueWebSource[] | undefined;
};

const MAX_CUE_WEB_SOURCES = 8;
const UNSAFE_WEB_URL_RE =
  /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\\]|\b(?:authorization|cookie|bearer|api[_-]?key|password|signature|access_token|refresh_token|session_token|token|x-mediary-[\w-]+)\s*[:= ]|\b(?:sk-|ms2_)[\w-]{5,}|[\w.+-]+@[\w.-]+\.[a-z]+/i;
const LOCAL_WEB_RE =
  /(?:^|[^a-z0-9])(?:localhost|metadata\.goog|[a-z0-9._-]+\.(?:lan|local|internal|localhost|nip\.io|sslip\.io|home\.arpa)|(?:\d{1,3}\.){3}\d{1,3})(?:$|[^a-z0-9])/i;
const BLOCKED_HOST_SUFFIX_RE =
  /(?:^|\.)(?:local|lan|internal|localhost|home\.arpa|nip\.io|sslip\.io|xip\.io|corp|home|private|intranet|onion|ts\.net|opentunnel\.xyz)$/i;
const SECRET_QUERY_RE =
  /[?&](?:key|sig|auth|pwd|code|session|api[_-]?key|[^=&]*token|x-amz-[^=&]+)=/i;
const RESERVED_FENCE_RE = /<\s*\/?\s*untrusted_(?:web_content|history)(?:\s[^>]*)?>/gi;
const CONTROL_BIDI_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]+/g;

function decodeBasicEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:39|x27);/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (match, code) => {
      const n = Number(code);
      return Number.isInteger(n) && n >= 32 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
    })
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => {
      const n = parseInt(hex, 16);
      return Number.isInteger(n) && n >= 32 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
    })
    .replace(/&amp;/gi, "&");
}

function cleanCueWebText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  let out = raw;
  for (let i = 0; i < 4; i += 1) {
    const next = decodeBasicEntities(out.replace(RESERVED_FENCE_RE, "")).replace(/<[^>]*>/g, " ");
    if (next === out) break;
    out = next;
  }
  out = out
    .replace(RESERVED_FENCE_RE, "")
    .replace(/^\s*---\s+[\w-]+:[\s\S]{1,800}?\s+---\s+/g, "")
    .replace(/!?\[([^\]\n]{1,300})\]\([^)\s]*\)/g, "$1")
    .replace(/(?:^|\s)(?:>+|#{1,6})\s+/g, " ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`\n]{1,120})`/g, "$1")
    .replace(CONTROL_BIDI_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  return out.length > maxLen ? `${out.slice(0, maxLen).trimEnd()}…` : out;
}

/** Browser-safe public HTTPS URL validator matching `@media-track/workflow` `publicWebUrl` invariants. */
export function safePublicWebUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048 || !/^https:\/\/[^\s@/?#\\]+(?:[/?#]|$)/i.test(raw) || UNSAFE_WEB_URL_RE.test(raw)) {
    return null;
  }
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      !host ||
      host === "localhost" ||
      host.includes("[") ||
      host.includes(":") ||
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
      !/\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i.test(host) ||
      BLOCKED_HOST_SUFFIX_RE.test(host)
    ) {
      return null;
    }
    const decodedPath = decodeURIComponent(url.pathname + url.search);
    if (
      UNSAFE_WEB_URL_RE.test(decodedPath) ||
      /(?:[a-z][\w+.-]*:)?\/\//i.test(decodedPath) ||
      LOCAL_WEB_RE.test(decodedPath) ||
      SECRET_QUERY_RE.test(decodedPath)
    ) {
      return null;
    }
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

export function cueWebSourceDomain(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./i, "");
  } catch {
    return "";
  }
}

function cleanCueWebTitle(raw: unknown, rawUrl: string, domain: string): string {
  const value = cleanCueWebText(raw, 160);
  if (!value || value === rawUrl || /^(?:n\/a|\(no title\)|untitled|https?:\/\/\S+)$/i.test(value)) {
    return domain;
  }
  return value;
}

export function dedupeCueWebSources(sources: readonly CueWebSource[], limit = MAX_CUE_WEB_SOURCES): CueWebSource[] {
  const unique = new Map<string, CueWebSource>();
  for (const item of sources) {
    const url = safePublicWebUrl(item.url);
    if (!url) continue;
    const domain = cueWebSourceDomain(url);
    if (!domain) continue;
    const title = cleanCueWebTitle(item.title, item.url, domain);
    const snippet = cleanCueWebText(item.snippet, 280);
    const existing = unique.get(url);
    if (!existing) {
      unique.set(url, { title, url, domain, snippet });
    } else {
      const nextTitle = existing.title === domain && title !== domain ? title : existing.title;
      const nextSnippet = snippet.length > existing.snippet.length ? snippet : existing.snippet;
      unique.set(url, { title: nextTitle, url, domain, snippet: nextSnippet });
    }
  }
  return [...unique.values()].slice(0, limit);
}

/** Extracts safe, deduplicated public web references from `webSearchMedia` / `readWebPage` outputs. */
export function extractCueWebSources(name: string, output: unknown): CueWebSource[] {
  if (!output || typeof output !== "object") return [];
  const out = output as Record<string, unknown>;
  if (name === "webSearchMedia" && Array.isArray(out.hits)) {
    const collected: CueWebSource[] = [];
    for (const raw of out.hits) {
      if (!raw || typeof raw !== "object") continue;
      const hit = raw as Record<string, unknown>;
      const url = safePublicWebUrl(hit.url);
      if (!url) continue;
      const domain = cueWebSourceDomain(url);
      if (!domain) continue;
      collected.push({
        url,
        domain,
        title: cleanCueWebTitle(hit.title, typeof hit.url === "string" ? hit.url : "", domain),
        snippet: cleanCueWebText(hit.snippet, 280),
      });
    }
    return dedupeCueWebSources(collected);
  }
  if (name === "readWebPage" && typeof out.content === "string" && out.content.trim().length > 0) {
    const url = safePublicWebUrl(out.url);
    if (!url) return [];
    const domain = cueWebSourceDomain(url);
    if (!domain) return [];
    return [
      {
        url,
        domain,
        title: cleanCueWebTitle(out.title, typeof out.url === "string" ? out.url : "", domain),
        snippet: cleanCueWebText(out.content, 180),
      },
    ];
  }
  return [];
}

/** True only when a completed tool returned real structured hits/evidence (zero-hit searches do not count as clues). */
export function cueClueHasEvidence(name: string, output: unknown): boolean {
  if (!output || typeof output !== "object") return false;
  const out = output as Record<string, unknown>;
  if (out.status === CUE_UNVERIFIED_MEDIA) return false;
  if (name === "searchTmdb") return Array.isArray(out.results) && out.results.length > 0;
  if (name === "queryLibrary") return Array.isArray(out.matches) && out.matches.length > 0;
  if (name === "webSearchMedia") return extractCueWebSources(name, output).length > 0;
  if (name === "searchPastConversations") return Array.isArray(out.hits) && out.hits.length > 0;
  if (name === "readWebPage") return typeof out.content === "string" && out.content.trim().length > 0;
  if (name === "checkMovieResources" || name === "checkEpisodeResources") {
    return out.status === "found" && typeof out.count === "number" && out.count > 0;
  }
  if (name === "inspectDrivesAndQueue") return Array.isArray(out.drives) && out.drives.length > 0;
  if (name === "viewCueFile" || name === "manageCueFile") return out.ok === true;
  if (out.ok === false) return false;
  if (Array.isArray(out.results)) return out.results.length > 0;
  if (Array.isArray(out.matches)) return out.matches.length > 0;
  if (Array.isArray(out.hits)) return out.hits.length > 0;
  return true;
}

export function cueClueCount(steps: readonly CueClue[]): number {
  const sources = dedupeCueWebSources(steps.flatMap((s) => (s.status === "done" && s.sources ? s.sources : [])));
  const internalCount = steps.filter(
    (s) => s.status === "done" && s.hasEvidence !== false && !(s.sources && s.sources.length > 0),
  ).length;
  return sources.length + internalCount;
}

export function cueWhisperLine(steps: readonly CueClue[], streaming: boolean) {
  const current = steps.find(s => s.status === "running");
  const previous = [...steps].reverse().find(s => s.status === "done" && s.detail);
  if (streaming && current) return [previous?.detail, current.label].filter(Boolean).join(" · ");
  if (streaming && previous) return previous.detail!;
  const count = cueClueCount(steps);
  if (count === 0) {
    const failed = steps.find(s => s.status === "error");
    if (failed) {
      if (failed.detail) return `${failed.label} · ${failed.detail}`;
      return /未|没|失败|异常/.test(failed.label) ? failed.label : `${failed.label} · 查询失败`;
    }
    return "";
  }
  const hasUnverified = steps.some(s => s.status === "error" || s.status === "running");
  return count + " 条线索" + (hasUnverified ? " · 部分未核实" : "");
}

/** Only report evidence from the typed result. Never echo a page title,
 * exception, URL path, model thought or tool implementation name. */
export function cueClueDetail(name: string, output: unknown) {
  const out = output as { results?: unknown[]; matches?: unknown[]; hits?: unknown[]; status?: string } | null;
  if (name === "searchTmdb" && Array.isArray(out?.results)) {
    return out.results.length ? `核对到 ${out.results.length} 部候选` : "没找到匹配的片目";
  }
  if (name === "queryLibrary" && Array.isArray(out?.matches)) {
    return out.matches.length ? `片库中有 ${out.matches.length} 部匹配` : "片库中没有匹配";
  }
  if (name === "webSearchMedia" && Array.isArray(out?.hits)) {
    return out.hits.length ? `找到 ${out.hits.length} 条公开线索` : "没有新的公开线索";
  }
  return summarizeCueToolResult(name, output);
}
