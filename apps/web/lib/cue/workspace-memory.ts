import { cleanSelectionPreferenceForPrompt } from "@media-track/workflow";
import type { CueWorkspaceFileRecord } from "./shared";

import {
  AVOID, CUE_DEFAULT_LANGUAGE as LANGUAGE, DEFAULT_MEMORY, RULES, STRATEGY, addSectionText, demoteEmbeddedHeadings, readRulesSection, replaceRulesSection,
} from "@media-track/workflow/sync";

export {
  AVOID, DEFAULT_MEMORY, MAX_MEMORY_INDEX_CHARS, MAX_SOUL_CHARS, MAX_TOPIC_FILES, MAX_TOPIC_MEMORY_CHARS, PROFILE, RULES,
  STRATEGY, TOPIC_INDEX, addSectionText, demoteEmbeddedHeadings, preserveRulesOnMemoryReset, readRulesSection,
  reconcileTopicIndex, replaceRulesSection, stripTopicIndexSection, type TopicIndexEntry,
} from "@media-track/workflow/sync";

const DEFAULT_RULE_BULLETS = new Set(
  DEFAULT_MEMORY.split("\n")
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2).trim()),
);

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
        : [AVOID, "防剧透"].includes(heading.replace(/^#{1,6}\s+/, "").trim())
          ? "avoid"
          : "taste";
      return [{ key, content, rawLine: raw, file: f }];
    });
  });
}
