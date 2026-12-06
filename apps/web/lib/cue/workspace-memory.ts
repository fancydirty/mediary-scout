import { cleanSelectionPreferenceForPrompt } from "@media-track/workflow";
import type { CueWorkspaceFileRecord } from "./shared";

export const PROFILE = "观影画像与常驻口味";
export const AVOID = "明确避雷";
export const RULES = "选源、字幕与免打扰规则";
export const STRATEGY = "剧集与新番以已播集数完整收齐优先；电影优先高画质稳定片源";
const LANGUAGE = "中文（优先原声双语/中文字幕）";
export const DEFAULT_MEMORY = `# 记忆总纲

## ${PROFILE}
- （记录怎么称呼你、常驻偏爱的导演/题材/节奏，单次临时心情不记入此处）

## ${AVOID}
- （记录绝不触碰的题材、雷点或严禁剧透底线）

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

/** Keep plain path pointers in sync without rewriting hand-curated descriptions. */
export function reconcileTopicIndex(md: string, paths: readonly string[], removed?: string) {
  const escapedRemoved = removed ? removed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
  const removedBulletRe = escapedRemoved
    ? new RegExp(`^\\s*[-*]\\s+${escapedRemoved}(?:$|\\s|[—:：·（(])`)
    : null;
  const lines = md.split("\n").filter((line) => !removedBulletRe || !removedBulletRe.test(line));
  const missing = paths.filter((path) => !lines.some((line) => line.includes(path))).sort();
  const clean = lines
    .join("\n")
    .replace(/\n+## 专题索引\s*$/, "")
    .trimEnd();
  return missing.length ? addSectionText(clean, "专题索引", missing.map((p) => `- ${p}`).join("\n")) : clean;
}

export function readRulesSection(md: string) {
  return /^## 选源、字幕与免打扰规则 *$[\s\S]*?(?=^## |(?![\s\S]))/m.exec(md)?.[0]?.trimEnd() ?? "";
}
function effectiveRulesScope(md: string) {
  const explicit = readRulesSection(md);
  if (explicit) return explicit;
  return md
    .replace(/^## (?:观影画像与常驻口味|明确避雷|专题索引) *$[\s\S]*?(?=^## |(?![\s\S]))/gm, "")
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

export function mergeProactiveIntoRulesSection(currentMd: string, nextProactiveRaw: string): string {
  const acqLines = extractAcquisitionLinesFromRules(currentMd);
  const defaultAcqLines = extractAcquisitionLinesFromRules(DEFAULT_MEMORY);
  const preservedAcq = acqLines.length > 0 ? acqLines : defaultAcqLines;
  const cleanedIncoming = stripAcquisitionLinesFromRules(
    nextProactiveRaw
      .trim()
      .replace(/^##\s*选源、字幕与免打扰规则\s*\n?/m, "")
      .trim(),
  );
  const notifyPart = cleanedIncoming
    ? demoteEmbeddedHeadings(cleanedIncoming)
    : "- 免打扰与安静时段：未启用安静时段；毫无变化的例行巡检不打扰";
  return replaceRulesSection(currentMd, `## ${RULES}\n${[...preservedAcq, notifyPart].join("\n")}`);
}

export interface AcquisitionChange {
  preferredLanguage?: string | undefined;
  selectionPreference?: string | undefined;
  qualityWatchMode?: "4k" | "1080p" | "any" | undefined;
}

// Continuation lines in a setting are indented: multiline selection prose round-trips
// without ever turning a quoted heading or bullet into another runtime directive.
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

/** Entries are committed in the SAME transaction as the Markdown and manifest. */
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
    // Scope notification parsing strictly to notification rules inside `## 选源、字幕与免打扰规则`
    // so profile tastes or multiline selection rules can never hijack push delivery.
    "muse:brain:proactive": mutedBullets
      ? `${notifyRulesOnly}\n\n## 绝不打扰我\n${mutedBullets}`
      : notifyRulesOnly,
  };
}

/** Read-only projections for feed and transitional UI. No KV memory is consulted after migration. */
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
