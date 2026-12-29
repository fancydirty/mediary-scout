import { decodeWebEntities } from "./http.js";

const skip = new Set(["head", "script", "style", "iframe", "svg", "noscript", "template", "nav", "form", "footer", "aside"]);
const inline = new Set([
  "a", "abbr", "b", "bdi", "bdo", "cite", "code", "data", "del", "dfn", "em",
  "i", "ins", "kbd", "mark", "q", "ruby", "rt", "rp", "s", "samp", "small",
  "span", "strong", "sub", "sup", "time", "u", "var", "wbr",
]);
const RESERVED_FENCE_RE = /<\s*\/?\s*untrusted_(?:web_content|history)(?:\s[^>]*)?>/gi;

function stripReservedFences(input: string): string {
  let out = input;
  for (let i = 0; i < 4; i++) {
    const next = out.replace(RESERVED_FENCE_RE, "");
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Text for a prompt, never HTML for a renderer. Ignore non-reading regions
 * and prefer the article over surrounding navigation and page chrome. */
export function cleanPageText(value: string): string {
  value = stripReservedFences(value);
  const all: string[] = [], main: string[] = [], article: string[] = [];
  let hidden = "", hiddenDepth = 0, insideMain = false, insideArticle = false;
  let last = 0;
  function pushChunk(text: string) {
    if (!text) return;
    all.push(text);
    if (insideArticle) article.push(text);
    if (insideMain) main.push(text);
  }
  function add(end: number) {
    if (hidden || end <= last) return;
    pushChunk(value.slice(last, end));
  }
  for (const tag of value.matchAll(/<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][a-z0-9]*)\b[^<>]*>/gi)) {
    add(tag.index!);
    last = tag.index! + tag[0].length;
    if (!tag[2]) continue;
    const name = tag[2].toLowerCase(), open = !tag[1], selfClosing = tag[0].endsWith("/>");
    if (hidden) {
      if (name === hidden && !selfClosing) {
        if (open) {
          hiddenDepth += 1;
        } else {
          hiddenDepth -= 1;
          if (hiddenDepth <= 0) {
            hidden = "";
            hiddenDepth = 0;
            pushChunk(" ");
          }
        }
      }
    } else if (skip.has(name) && open && !selfClosing) {
      hidden = name;
      hiddenDepth = 1;
      pushChunk(" ");
    } else if (name === "main") {
      insideMain = open;
      pushChunk(" ");
    } else if (name === "article") {
      insideArticle = open;
      pushChunk(" ");
    } else if (!inline.has(name)) {
      pushChunk(" ");
    }
  }
  add(value.length);
  const decoded = decodeWebEntities(article.join("").trim() || main.join("").trim() || all.join(""));
  const cleaned = stripReservedFences(decoded)
    .replace(/^\s*---\s+[\w-]+:[\s\S]{1,800}?\s+---\s+/g, "")
    .replace(/!?(?:\[([^\]\n]{1,300})\])\(https?:\/\/[^\s)]*\)/gi, "$1")
    .replace(/(?:^|\s)(?:>+|#{1,6})\s+/g, " ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`\n]{1,120})`/g, "$1")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripReservedFences(cleaned);
}
