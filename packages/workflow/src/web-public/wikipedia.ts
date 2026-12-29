import { requestWebText, cleanWebText, WebSearchParseError, type WebRequestOptions } from "./http.js";
import type { WebSearchHit } from "./search.js";

export function parseWikipediaSearchPayload(
  raw: string,
  lang: "zh" | "en",
  limit: number,
): WebSearchHit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WebSearchParseError(`Invalid JSON from ${lang}.wikipedia.org`);
  }
  const queryObj =
    parsed && typeof parsed === "object"
      ? ((parsed as { query?: unknown }).query as Record<string, unknown> | undefined)
      : undefined;
  const search = queryObj && Array.isArray(queryObj.search) ? queryObj.search : null;
  if (!search) {
    throw new WebSearchParseError(`Invalid Wikipedia response shape (${lang})`);
  }
  const hits: WebSearchHit[] = [];
  for (const item of search) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const title = typeof rec.title === "string" ? cleanWebText(rec.title) : "";
    if (!title) continue;
    const snippet = typeof rec.snippet === "string" ? cleanWebText(rec.snippet) : "";
    const url = `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title)}`;
    hits.push({ title, url, snippet });
    if (hits.length >= limit) break;
  }
  return hits;
}

export async function runWikipediaSearch(
  query: string,
  options: WebRequestOptions & { limit: number },
): Promise<WebSearchHit[]> {
  const fetchLang = async (lang: "zh" | "en"): Promise<WebSearchHit[]> => {
    const params = new URLSearchParams({
      action: "query",
      list: "search",
      format: "json",
      utf8: "1",
      srlimit: String(options.limit),
      srsearch: query,
    });
    if (lang === "zh") {
      params.set("variant", "zh-cn");
    }
    const { text } = await requestWebText(`https://${lang}.wikipedia.org/w/api.php?${params.toString()}`, options);
    return parseWikipediaSearchPayload(text, lang, options.limit);
  };

  const [zhOutcome, enOutcome] = await Promise.allSettled([fetchLang("zh"), fetchLang("en")]);
  if (zhOutcome.status === "rejected" && enOutcome.status === "rejected") {
    throw zhOutcome.reason;
  }
  const merged: WebSearchHit[] = [];
  const seenUrls = new Set<string>();
  const append = (items: WebSearchHit[]) => {
    for (const hit of items) {
      if (seenUrls.has(hit.url)) continue;
      seenUrls.add(hit.url);
      merged.push(hit);
      if (merged.length >= options.limit) break;
    }
  };
  if (zhOutcome.status === "fulfilled") append(zhOutcome.value);
  if (merged.length < options.limit && enOutcome.status === "fulfilled") append(enOutcome.value);
  return merged.slice(0, options.limit);
}
