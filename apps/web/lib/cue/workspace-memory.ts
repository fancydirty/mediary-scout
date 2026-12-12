import { cleanSelectionPreferenceForPrompt } from "@media-track/workflow";
import type { CueWorkspaceFileRecord } from "./shared";

export const PROFILE = "核心底线与称呼";
export const AVOID = "明确避雷";
export const RULES = "选源、字幕与免打扰规则";
export const TOPIC_INDEX = "专题记忆索引";
export const MAX_SOUL_CHARS = 4000;
export const MAX_MEMORY_INDEX_CHARS = 4800;
export const MAX_TOPIC_MEMORY_CHARS = 6000;
export const MAX_TOPIC_FILES = 32;
export const STRATEGY = "剧集与新番以已播集数完整收齐优先；电影优先高画质稳定片源";
const LANGUAGE = "中文（优先原声双语/中文字幕）";
export const DEFAULT_MEMORY = `# 记忆索引

## ${PROFILE}
- （仅记怎么称呼你；具体导演、类型、长期场景习惯与私人推荐规矩一律建入 memories/*.md 并在下方索引）

## ${AVOID}
- （仅记绝不触碰的硬雷区，如血腥恐怖、虐待动物、严禁剧透）

## ${RULES}
- 字幕与语言偏好：${LANGUAGE}
- 画质与选源策略：${STRATEGY}
- 免打扰与安静时段：未启用安静时段；毫无变化的例行巡检不打扰`;

const DEFAULT_RULE_BULLETS = new Set(
  DEFAULT_MEMORY.split("\n")
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2).trim()),
);

export function demoteEmbeddedHeadings(text: string): string {
  return text.replace(/^(#{1,4})\s+/gm, (_m, hashes: string) => `${"#".repeat(Math.min(6, hashes.length + 2))} `);
}

export function addSectionText(md: string, heading: string, text: string) {
  const re = new RegExp(`(^## ${heading} *$)([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m");
  if (!re.test(md)) return `${md.trimEnd()}\n\n## ${heading}\n${text}`;
  return md
    .replace(
      re,
      (_, h: string, body: string) => `${h}\n${body.trim().replace(/^- （[^\n]*）$/, "")}\n${text}\n\n`,
    )
    .trimEnd();
}

export type TopicIndexEntry =
  | string
  | {
      path: string;
      title?: string | undefined;
      subtitle?: string | undefined;
    };

function normalizeTopicEntry(item: TopicIndexEntry): { path: string; title: string; subtitle: string } {
  if (typeof item === "string") return { path: item, title: "", subtitle: "" };
  return {
    path: item.path,
    title: (item.title ?? "").replace(/[\r\n[\]]+/g, " ").trim(),
    // A summary is plain text in the index; only the file entry is a link.
    subtitle: (item.subtitle ?? "").replace(/[\r\n[\]]+/g, " ").trim(),
  };
}

function formatTopicBullet(entry: { path: string; title: string; subtitle: string }): string {
  if (!entry.title) return `- ${entry.path}`;
  return `- [${entry.title}](${entry.path})${entry.subtitle ? ` — ${entry.subtitle}` : ""}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const INDEX_SECTION_RE = /^## (?:专题索引|专题记忆索引) *$[\s\S]*?(?=^## |(?![\s\S]))/m;

export function stripTopicIndexSection(md: string): string {
  return md.replace(INDEX_SECTION_RE, "").trimEnd();
}

/**
 * Keep `MEMORY.md`'s `## 专题记忆索引` synchronized with `memories/*.md` files.
 * Strictly scoped to the `## 专题记忆索引` (or legacy `## 专题索引`) section so user prose
 * and intentional whitespace outside the managed index section are NEVER altered.
 */
export function reconcileTopicIndex(
  md: string,
  topicsInput: readonly TopicIndexEntry[],
  removed?: string,
) {
  const topics = topicsInput
    .map(normalizeTopicEntry)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const activeMap = new Map(topics.map((t) => [t.path, t]));
  const removedEsc = removed ? escapeRegExp(removed) : "";
  const removedLineRe = removedEsc
    ? new RegExp(
        `^\\s*[-*]\\s+(?:\\[[^\\]]*\\]\\(${removedEsc}\\)|${removedEsc})(?:$|\\s|[—:：·（(])`,
      )
    : null;

  const existingMatch = INDEX_SECTION_RE.exec(md);
  if (!existingMatch) {
    if (topics.length === 0) return md;
    return `${md.trimEnd()}\n\n## ${TOPIC_INDEX}\n${topics.map(formatTopicBullet).join("\n")}`;
  }

  const sectionLines = existingMatch[0].split("\n").slice(1);
  const keptLines: string[] = [];
  const seenPaths = new Set<string>();

  for (const line of sectionLines) {
    if (!line.trim()) continue;
    if (removedLineRe && removedLineRe.test(line)) continue;
    const linkMatch = /^\s*[-*]\s+\[[^\]]*\]\((memories\/[a-z0-9][a-z0-9-]{1,47}\.md)\)(?:\s*—\s*.*)?$/.exec(
      line,
    );
    const bareMatch = /^\s*[-*]\s+(memories\/[a-z0-9][a-z0-9-]{1,47}\.md)(?:\s*[—:：·（(].*)?\s*$/.exec(
      line,
    );
    const matchedPath = linkMatch?.[1] ?? bareMatch?.[1];
    if (matchedPath) {
      const entry = activeMap.get(matchedPath);
      if (!entry || seenPaths.has(matchedPath)) continue;
      seenPaths.add(matchedPath);
      if (entry.title && (linkMatch || /^\s*[-*]\s+memories\/[a-z0-9][a-z0-9-]{1,47}\.md\s*$/.test(line))) {
        keptLines.push(formatTopicBullet(entry));
      } else {
        keptLines.push(line);
      }
      continue;
    }
    keptLines.push(line);
  }

  for (const topic of topics) {
    if (!seenPaths.has(topic.path)) {
      keptLines.push(formatTopicBullet(topic));
    }
  }

  const before = md.slice(0, existingMatch.index).trimEnd();
  const after = md.slice(existingMatch.index + existingMatch[0].length).replace(/^\n+/, "");

  if (keptLines.length === 0) {
    if (!before) return after;
    if (!after) return before;
    return `${before}\n\n${after}`;
  }

  const renderedSection = `## ${TOPIC_INDEX}\n${keptLines.join("\n")}`;
  const head = before ? `${before}\n\n${renderedSection}` : renderedSection;
  return after ? `${head}\n\n${after}` : head;
}

export function readRulesSection(md: string) {
  return /^## 选源、字幕与免打扰规则 *$[\s\S]*?(?=^## |(?![\s\S]))/m.exec(md)?.[0]?.trimEnd() ?? "";
}
function effectiveRulesScope(md: string) {
  const explicit = readRulesSection(md);
  if (explicit) return explicit;
  return md
    .replace(
      /^## (?:核心底线与称呼|观影画像与常驻口味|明确避雷|专题索引|专题记忆索引) *$[\s\S]*?(?=^## |(?![\s\S]))/gm,
      "",
    )
    .trim();
}
export function replaceRulesSection(md: string, rules: string) {
  const current = readRulesSection(md);
  const value = rules.startsWith(`## ${RULES}`) ? rules : `## ${RULES}\n${rules}`;
  return current ? md.replace(current, () => value) : `${md.trimEnd()}\n\n${value}`;
}

export function preserveRulesOnMemoryReset(currentMd: string): string {
  const currentRules = readRulesSection(currentMd);
  return currentRules ? replaceRulesSection(DEFAULT_MEMORY, currentRules) : DEFAULT_MEMORY;
}

const ACQUISITION_FIELD_LABELS = [
  "字幕与语言偏好",
  "默认画质偏好",
  "画质与选源策略",
  "自定义选源规则",
] as const;

export function extractAcquisitionLinesFromRules(md: string): string[] {
  const rules = readRulesSection(md);
  if (!rules) return [];
  const out: string[] = [];
  for (const label of ACQUISITION_FIELD_LABELS) {
    const m = field(label).exec(rules);
    if (m) out.push(m[0]);
  }
  return out;
}

export function stripAcquisitionLinesFromRules(rulesText: string): string {
  let out = rulesText;
  for (const label of ACQUISITION_FIELD_LABELS) {
    out = out.replace(new RegExp(`^[-*] ${label}[：:][^\\n]*(?:\\n  [^\\n]*)*\\n?`, "gm"), "");
  }
  return out.trimEnd();
}

export function dedupeRulesSection(md: string): string {
  const current = readRulesSection(md);
  if (!current) return md;
  const rawLines = current.split("\n").slice(1);
  const items: string[] = [];
  for (const line of rawLines) {
    if (/^#{1,6}\s*选源、字幕与免打扰规则\s*$/.test(line.trim())) continue;
    if (/^\s{2,}\S/.test(line) && items.length > 0 && items[items.length - 1] !== "") {
      items[items.length - 1] = `${items[items.length - 1]}\n${line}`;
      continue;
    }
    items.push(line.trim() === "" ? "" : line);
  }
  const seenBullets = new Set<string>();
  let currentSubheading = "";
  const kept: string[] = [];
  for (const item of items) {
    if (item === "") {
      if (kept.length > 0 && kept[kept.length - 1] !== "") kept.push("");
      continue;
    }
    const trimmed = item.trim();
    if (/^#{3,6}\s+\S/.test(trimmed)) {
      currentSubheading = trimmed.toLowerCase();
      kept.push(item);
      continue;
    }
    if (/^[-*•·]\s+/.test(trimmed)) {
      const key = `${currentSubheading}::${trimmed.replace(/^[-*•·]\s+/, "").trim().toLowerCase()}`;
      if (seenBullets.has(key)) continue;
      seenBullets.add(key);
    }
    kept.push(item);
  }
  while (kept[kept.length - 1] === "") kept.pop();
  return replaceRulesSection(md, `## ${RULES}\n${kept.join("\n")}`);
}

export function readLegacyProactiveAcquisitionFallback(raw: string): AcquisitionChange {
  if (!raw.trim()) return {};
  const lang = readField(raw, "字幕与语言偏好");
  const qualityRaw = readField(raw, "默认画质偏好");
  const rule = readField(raw, "自定义选源规则") ?? readField(raw, "画质与选源策略");
  const qualityWatchMode =
    qualityRaw === "4K 优先"
      ? "4k"
      : qualityRaw === "1080p 优先"
        ? "1080p"
        : qualityRaw === "不限"
          ? "any"
          : undefined;
  return {
    preferredLanguage: lang || undefined,
    selectionPreference: rule || undefined,
    qualityWatchMode,
  };
}

/** The feed edits the free-form part only. Selecting sources and subtitles has its own controls. */
export function curationNotes(rules: string) {
  const plain = (text: string) => stripAcquisitionLinesFromRules(readRulesSection(text))
    .replace(`## ${RULES}`, "").trim().replace(/^[-*] /gm, "");
  const content = plain(rules) || plain(DEFAULT_MEMORY);
  return { content, isCustomized: content !== plain(DEFAULT_MEMORY) };
}

export function mergeProactiveIntoRulesSection(currentMd: string, nextProactiveRaw: string): string {
  const acqLines = extractAcquisitionLinesFromRules(currentMd);
  const defaultAcqLines = extractAcquisitionLinesFromRules(DEFAULT_MEMORY);
  const preservedAcq = acqLines.length > 0 ? acqLines : defaultAcqLines;
  const cleanedIncoming = stripAcquisitionLinesFromRules(
    nextProactiveRaw
      .trim()
      .replace(/^#{1,6}\s*选源、字幕与免打扰规则\s*$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  );
  const notifyPart = cleanedIncoming
    ? demoteEmbeddedHeadings(cleanedIncoming)
    : "- 免打扰与安静时段：未启用安静时段；毫无变化的例行巡检不打扰";
  return dedupeRulesSection(replaceRulesSection(currentMd, `## ${RULES}\n${[...preservedAcq, notifyPart].join("\n")}`));
}

export interface AcquisitionChange {
  preferredLanguage?: string | undefined;
  selectionPreference?: string | undefined;
  qualityWatchMode?: "4k" | "1080p" | "any" | undefined;
}

function field(label: string) {
  return new RegExp(`^[-*] ${label}[：:]([^\\n]*(?:\\n  [^\\n]*)*)`, "m");
}
function readField(md: string, label: string) {
  const section = effectiveRulesScope(md);
  if (!section) return undefined;
  return field(label).exec(section)?.[1]?.replace(/\n  /g, "\n").trim();
}
function setField(md: string, label: string, value: string) {
  const line = `- ${label}：${value.replace(/\n/g, "\n  ")}`;
  const section = readRulesSection(md);
  if (!section) return addSectionText(md, RULES, line);
  const nextSection = field(label).test(section)
    ? section.replace(field(label), () => line)
    : `${section}\n${line}`;
  return replaceRulesSection(md, nextSection);
}
export function applyAcquisitionChange(md: string, change: AcquisitionChange) {
  if (change.preferredLanguage !== undefined) md = setField(md, "字幕与语言偏好", change.preferredLanguage);
  if (change.qualityWatchMode !== undefined) {
    md = setField(
      md,
      "默认画质偏好",
      { "4k": "4K 优先", "1080p": "1080p 优先", any: "不限" }[change.qualityWatchMode],
    );
  }
  if (change.selectionPreference !== undefined || change.qualityWatchMode !== undefined) {
    const section = readRulesSection(md);
    if (section && field("自定义选源规则").test(section)) {
      md = replaceRulesSection(md, section.replace(field("自定义选源规则"), "").replace(/\n{3,}/g, "\n\n").trimEnd());
    }
    md = setField(
      md,
      "画质与选源策略",
      cleanSelectionPreferenceForPrompt(change.selectionPreference) || STRATEGY,
    );
  }
  return md;
}

export function validAcquisitionFields(md: string) {
  const rule = readField(md, "自定义选源规则") ?? readField(md, "画质与选源策略");
  return !rule || rule === STRATEGY || cleanSelectionPreferenceForPrompt(rule) === rule;
}

export function syncRuntimeSettingsFromMemoryMd(md: string) {
  const lang = readField(md, "字幕与语言偏好");
  const quality = readField(md, "默认画质偏好");
  const rule = readField(md, "自定义选源规则") ?? readField(md, "画质与选源策略");
  const notifyRulesOnly = stripAcquisitionLinesFromRules(effectiveRulesScope(md));
  const mutedBullets = notifyRulesOnly
    .split("\n")
    .filter((l) => /^\s*[-*]?\s*(?:屏蔽|不要推|别推|不推)[：:]/.test(l))
    .join("\n");
  return {
    preferred_language: lang === LANGUAGE || !lang ? "中文" : lang,
    quality_preference: /4k/i.test(quality ?? "") ? "high" : quality?.includes("1080p") ? "medium" : "any",
    selection_preference: rule === STRATEGY || !rule ? "" : cleanSelectionPreferenceForPrompt(rule),
    "muse:brain:proactive": mutedBullets
      ? `${notifyRulesOnly}\n\n## 绝不打扰我\n${mutedBullets}`
      : notifyRulesOnly,
  };
}

export function workspaceMemoryLines(files: readonly CueWorkspaceFileRecord[]) {
  return files.flatMap((f) => {
    if (f.path !== "MEMORY.md" && f.kind !== "memory") return [];
    let heading = "";
    return f.content.split("\n").flatMap((raw) => {
      if (/^#{1,6} /.test(raw)) {
        heading = raw;
        return [];
      }
      const content = raw.replace(/^\s*[-*]\s*/, "").trim();
      if (!content || content.startsWith("（") || content.includes("memories/")) return [];
      if (heading.includes(RULES) && DEFAULT_RULE_BULLETS.has(content)) return [];
      const key = heading.includes(RULES)
        ? "language"
        : /避雷|禁忌|绝不看/.test(heading) || /(?:不看|避开|拒绝|少推)/.test(content)
          ? "avoid"
          : "taste";
      return [{ key, content, rawLine: raw, file: f }];
    });
  });
}
