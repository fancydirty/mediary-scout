import { createHash } from "node:crypto";
import { canonicalizeInfoHash, canonicalizeShareCandidateUrl, shareBrandOfHost } from "./acquisition-v2/resource-link.js";
import type { ConnectorChannel, ConnectorMediaHit } from "./connector-protocol.js";
import { discoveryObservation } from "./discovery-evidence.js";
import type { ResourceSnapshot } from "./domain.js";
import { readExaPages, searchExa } from "./exa-mcp.js";
import { inspectConnectorReply } from "./external-connector-provider.js";
import type { ResourceProvider, ResourceSearchInput, WebResourceAccess } from "./ports.js";
import type { MergedSourceHealth } from "./resource-source-health.js";
import type { WebSearchHit } from "./web-search.js";
import { WebSearchHttpError, WebSearchParseError } from "./web-search-fallback.js";

const channelNames: Record<ConnectorChannel, string> = {
  "115": "115网盘", "123": "123网盘", quark: "夸克网盘", uc: "UC网盘",
  guangya: "光鸭云盘", tianyi: "天翼云盘", magnet: "magnet:?xt=urn:btih:",
};
const MAX_CALLS = 4;
const origin = { sourceId: "exa" };
const linkPattern = /(?:https?:\/\/|magnet:\?)[^\s<>"'()[\]{}，。；、【】（）]+/giu;

/** Public text is untrusted evidence. Never expose the underlying locators
 * or extraction codes in agent-facing labels, activity, or reflection. */
function label(raw: string): string {
  return raw.replace(linkPattern, " ")
    .replace(/(?:提取码|访问码|密码|pass(?:word|code)|pwd)\s*[:：=]?\s*[a-z0-9_-]+/gi, " ")
    .replace(/\b(?:[a-f0-9]{40}|[a-z2-7]{32})\b/gi, " ")
    .replace(/[<>\p{Cc}\p{Bidi_Control}\uD800-\uDFFF]/gu, " ").replace(/\s+/g, " ").trim();
}

function pageTitle(hit: WebSearchHit) {
  // Exa uses N/A for untitled documents even when their markdown
  // includes a page heading. Keep this separate from the individual links.
  const heading = hit.title === "N/A" ? /^#{1,6} (.+)$/m.exec(hit.snippet)?.[1] : hit.title;
  return label(heading ?? "").slice(0, 140);
}

function locator(raw: string, title: string, channels: readonly ConnectorChannel[], password?: string): ConnectorMediaHit | null {
  const url = raw.replace(/&amp;/g, "&").replace(/[.,;]+$/, "");
  if (url.length > 2048) return null;
  if (/^magnet:\?/i.test(url)) {
    const magnet = channels.includes("magnet") && canonicalizeInfoHash(url);
    if (!magnet) return null;
    const name = label(new URLSearchParams(url.slice(8)).get("dn") ?? "").slice(0, 140);
    const description = [name, title].filter(Boolean).join(" · ");
    return description ? { kind: "magnet", infoHash: magnet.infoHash, title: description } : null;
  }
  if (!title) return null;
  let host: string;
  try { host = new URL(url).hostname; } catch { return null; }
  const brand = shareBrandOfHost(host);
  if (!brand || !channels.includes(brand)) return null;
  const share = canonicalizeShareCandidateUrl(url, brand, password);
  if (!share || (share.password && !/^[a-z0-9_-]{1,32}$/i.test(share.password))) return null;
  return { kind: "share", brand, ...share, title };
}

/** Parse locators, never decide whether the release matches. Keep each
 * link's local text separate from adjacent releases on the same page. */
function extract(hits: WebSearchHit[], channels: readonly ConnectorChannel[]) {
  const results: ConnectorMediaHit[] = [];
  for (const hit of hits) {
    const heading = pageTitle(hit);
    const direct = locator(hit.url, heading, channels);
    if (direct) results.push(direct);
    for (const line of hit.snippet.split("\n")) {
      let offset = 0;
      for (const match of line.matchAll(linkPattern)) {
        const local = label(line.slice(offset, match.index)).slice(-145);
        const title = [...new Set([local, heading].filter(Boolean))].join(" · ");
        offset = match.index! + match[0].length;
        const password = /^[\s)】），,；;]*(?:提取码|访问码|密码|passcode|pwd)\s*[:：=]?\s*([a-z0-9_-]{1,32})(?![a-z0-9_-])/i
          .exec(line.slice(offset, offset + 64))?.[1];
        const item = locator(match[0], title, channels, password);
        if (item) results.push(item);
        if (results.length >= 100) return results;
      }
    }
  }
  return results;
}

interface Options {
  channels: readonly ConnectorChannel[];
  titles: readonly string[];
  configured?: ResourceProvider | undefined;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal | undefined;
}

/** One instance per interactive lookup or acquisition. Installed services
 * remain first. Web searches can only use public catalog identities. */
export class ExaResourceProvider implements ResourceProvider {
  readonly web: WebResourceAccess;
  private readonly pages: Array<{ url: string; title: string }> = [];
  private readonly requests = new Map<string, Promise<ResourceSnapshot>>();
  private calls = 0;
  private limited = false;

  constructor(private readonly options: Options) {
    this.web = {
      only: !options.configured, channels: options.channels,
      titles: [...new Set(options.titles.map(name => name.trim()).filter(name =>
        name && name.length <= 256 && !/https?:|magnet:|[\p{Cc}\p{Bidi_Control}]/iu.test(name)))],
      pages: () => this.pages.map(({ title }, i) => ({ id: i + 1, title })),
    };
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    if (!input.web && this.options.configured) return this.options.configured.search(input);
    const { channel, pageIds } = input.web ?? {};
    const title = this.web.titles.find(t => t.toLowerCase() === input.keyword.trim().toLowerCase());
    if (!title) {
      throw new Error("Only use this work's verified title or one of its supplied aliases");
    }
    if (!this.options.channels.length || (channel && !this.options.channels.includes(channel))) {
      throw new Error("Choose a channel supported by the current drive");
    }
    const channels = channel ? [channel] : this.options.channels;
    const { year, season } = input.mediaContext ?? {};
    const episode = input.episode;
    const part = season ? "S" + String(season).padStart(2, "0") + (episode ? "E" + String(episode).padStart(2, "0") : "") : "";
    const query = [title, year, part, ...channels.map(c => channelNames[c])].filter(Boolean).join(" ");
    const urls = pageIds?.map(id => {
      const page = this.pages[id - 1];
      if (!page) throw new Error("Use a page number from this search");
      return page.url;
    });
    if (urls && (!urls.length || urls.length > 3)) throw new Error("Choose up to three pages from this search");
    const key = JSON.stringify([input.workflowRunId, query, urls]);
    const cached = this.requests.get(key);
    if (cached) return cached;
    if (this.limited || this.calls >= MAX_CALLS) throw new Error("Public search limit reached. Use the evidence already gathered.");
    this.calls++;
    const pending = this.lookup(input, query, channels, urls);
    this.requests.set(key, pending);
    try {
      const result = await pending;
      if (result.sourceHealth?.status !== "healthy") this.requests.delete(key);
      return result;
    } catch (error) {
      this.requests.delete(key);
      throw error;
    }
  }

  private async lookup(input: ResourceSearchInput, query: string, channels: readonly ConnectorChannel[], urls?: string[]): Promise<ResourceSnapshot> {
    let facts: ReturnType<typeof inspectConnectorReply>["facts"] = [];
    let sourceHealth: MergedSourceHealth;
    try {
      const hits = urls ? await readExaPages(urls, this.options) : await searchExa(query, this.options);
      if (!urls) for (const hit of hits) {
        if (!this.pages.some(p => p.url === hit.url) && !shareBrandOfHost(new URL(hit.url).hostname)) {
          this.pages.push({ url: hit.url, title: pageTitle(hit) });
        }
      }
      const results = extract(hits, channels);
      const partial = (urls && hits.length < new Set(urls).size) || results.length >= 100;
      ({ facts, sourceHealth } = inspectConnectorReply({ status: partial ? "degraded" : "ok", reason: "truncated", results },
        channels, "Exa", origin));
    } catch (error) {
      this.options.signal?.throwIfAborted();
      const limited = error instanceof WebSearchHttpError && error.status === 429;
      if (limited) this.limited = true;
      sourceHealth = { status: error instanceof WebSearchParseError ? "protocol_error" : "unreachable",
        unhealthySources: ["Exa"], errorCode: limited ? "EXA_RATE_LIMIT" : "EXA_UNAVAILABLE" };
    }
    const digest = createHash("sha256").update(JSON.stringify([input, facts, sourceHealth])).digest("hex").slice(0, 24);
    const id = "exa_" + digest;
    return { id, keyword: input.keyword, provider: "exa", createdAt: new Date().toISOString(), sourceHealth,
      searches: [discoveryObservation(origin, sourceHealth, facts.length, { channels })],
      candidates: facts.map((fact, index) => ({ ...fact, source: "Exa", index, snapshotId: id, id: id + "_candidate_" + (index + 1) })),
    };
  }
}
