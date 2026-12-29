import { assertSafeExternalHttpUrl, isPublicFqdnHostname } from "../safe-url.js";
import { WebSearchConfigError, WebSearchParseError } from "./http.js";
import { fetchPages, searchDetailed, type SearchOptions, type WebSearchHit } from "./search.js";
import { cleanPageText } from "./text.js";

export { isDeepSeekEndpoint } from "./search.js";
export { classifyWebSearchFailure } from "./http.js";

const MAX_BYTES = 1024 * 1024;
type PublicOptions = Pick<SearchOptions, "fetch" | "signal" | "timeoutMs">;
export interface PublicWebHit extends WebSearchHit { domain: string }
const unsafe = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\\]|\b(?:authorization|cookie|bearer|api[_-]?key|password|signature|access_token|refresh_token|session_token|token|x-mediary-[\w-]+)\s*[:= ]|\b(?:sk-|ms2_)[\w-]{5,}|[\w.+-]+@[\w.-]+\.[a-z]+/i;
const unsafeQuery = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\\]|\b(?:cookie|password|api[_-]?key|signature|access_token|refresh_token|session_token|token|x-mediary-[\w-]+)\s*[:=]|\b(?:authorization|bearer)(?:\s*[:=]\s*|\s+)\S|\b(?:sk-|ms2_)[\w-]{5,}|[\w.+-]+@[\w.-]+\.[a-z]+/i;
const local = /(?:^|[^a-z0-9])(?:localhost|metadata\.goog|[a-z0-9._-]+\.(?:lan|local|internal|localhost|nip\.io|sslip\.io|home\.arpa)|(?:\d{1,3}\.){3}\d{1,3})(?:$|[^a-z0-9])/i;
const TIMESTAMP_RE = /^\d{1,2}:\d{2}:\d{2}(?:\.\d{1,3})?$/;

function hasIpv6Literal(term: string): boolean {
  if (/\[[a-f0-9:.]*:[a-f0-9:.]*\]/i.test(term)) return true;
  for (const part of term.split(/[\s,;/()'"<>]+/)) {
    if (!part || part.indexOf(":") === part.lastIndexOf(":")) continue;
    const candidate = part.replace(/^\[|\]$/g, "");
    if (TIMESTAMP_RE.test(candidate)) continue;
    if (candidate.includes("::")) return true;
    const colons = candidate.split(":").length - 1;
    if (colons >= 3 && /^[a-f0-9:.]+$/i.test(candidate)) return true;
    if (colons >= 2 && /[a-f]/i.test(candidate) && /^[a-f0-9:.]+$/i.test(candidate)) return true;
  }
  return false;
}

/** Only public DNS names on the default HTTPS port. Reject literal IPs in
 * every notation, credentials, nested URLs, and parameters carrying secrets. */
export function publicWebUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048 || !/^https:\/\/[^\s@/?#\\]+(?:[/?#]|$)/i.test(raw) || unsafe.test(raw)) return null;
  try {
    const url = new URL(assertSafeExternalHttpUrl(raw, "Cue"));
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (url.protocol !== "https:" || url.port || !isPublicFqdnHostname(host) ||
        !/\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i.test(host) ||
        /(?:^|\.)(?:nip\.io|sslip\.io|xip\.io|corp|home|private|intranet|onion|ts\.net|opentunnel\.xyz)$/i.test(host)) return null;
    const path = decodeURIComponent(url.pathname + url.search);
    if (unsafe.test(path) || /(?:[a-z][\w+.-]*:)?\/\//i.test(path) || local.test(path) ||
        /[?&](?:key|sig|auth|pwd|code|session|api[_-]?key|[^=&]*token|x-amz-[^=&]+)=/i.test(path)) return null;
    url.hash = "";
    return url.toString();
  } catch { return null; }
}

function sourceTitle(raw: string, url: string, domain: string) {
  const value = cleanPageText(raw);
  return !value || value === url || /^(?:n\/a|\(no title\)|untitled|https?:\/\/\S+)$/i.test(value) ? domain : value.slice(0, 160);
}

export function publicWebHit(hit: WebSearchHit): PublicWebHit | null {
  const url = publicWebUrl(hit.url);
  if (!url || typeof hit.title !== "string" || typeof hit.snippet !== "string") return null;
  const domain = new URL(url).hostname;
  const title = sourceTitle(hit.title, hit.url, domain);
  const snippet = cleanPageText(hit.snippet).slice(0, 400);
  return { title, url, domain, snippet };
}

function project(hits: WebSearchHit[]) {
  const unique = new Map<string, PublicWebHit>();
  for (const hit of hits) {
    const clean = publicWebHit(hit);
    if (clean && !unique.has(clean.url)) unique.set(clean.url, clean);
  }
  return [...unique.values()];
}

export async function searchPublicWeb(query: string, options: PublicOptions & Pick<SearchOptions, "llmBaseURL" | "llmApiKey"> = {}) {
  const term = query.trim().normalize("NFKC");
  if (!term || term.length > 160 || unsafeQuery.test(term) || local.test(term) ||
      /:\/\/|\b(?:file|javascript|data):|\b(?:115|123|quark|uc|guangya|tianyi):|[\w-]{40,}/i.test(term) ||
      hasIpv6Literal(term)) {
    throw new WebSearchConfigError("Only short public search terms are allowed");
  }
  const outcome = await searchDetailed(term, { ...options, limit: 5, preferExa: true, redirect: "manual", maxBytes: MAX_BYTES }, undefined, project);
  return { ...outcome, hits: outcome.hits as PublicWebHit[] };
}

/** The phone dials only fixed, anonymous HTTPS MCP origins. A model- or
 * page-controlled hostname is never resolved on the household network. */
export async function readPublicWebPage(raw: string, options: PublicOptions = {}) {
  const url = publicWebUrl(raw);
  if (!url) throw new WebSearchConfigError("Public HTTPS article required");
  const [page] = await fetchPages([url], { fetch: options.fetch, signal: options.signal, preferExa: true,
    timeoutMs: options.timeoutMs ?? 15_000, redirect: "manual", maxBytes: MAX_BYTES });
  if (!page || page.url !== url || !page.content) throw new WebSearchParseError("Article unavailable");
  const domain = new URL(url).hostname;
  return { domain, url, title: sourceTitle(page.title, url, domain),
    content: page.content.slice(0, 6000) };
}
