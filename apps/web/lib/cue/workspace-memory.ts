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
  const lines = md.split("\n").filter((line) => !removed || line.trim() !== `- ${removed}`);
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
export function replaceRulesSection(md: string, rules: string) {
  const current = readRulesSection(md);
  const value = rules.startsWith(`## ${RULES}`) ? rules : `## ${RULES}\n${rules}`;
  return current ? md.replace(current, () => value) : `${md.trimEnd()}\n\n${value}`;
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
  return field(label).exec(md)?.[1]?.replace(/\n  /g, "\n").trim();
}
function setField(md: string, label: string, value: string) {
  const line = `- ${label}：${value.replace(/\n/g, "\n  ")}`;
  return field(label).test(md) ? md.replace(field(label), () => line) : addSectionText(md, RULES, line);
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
    md = md.replace(field("自定义选源规则"), "").trimEnd();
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
  return {
    preferred_language: lang === LANGUAGE || !lang ? "中文" : lang,
    quality_preference: /4k/i.test(quality ?? "") ? "high" : quality?.includes("1080p") ? "medium" : "any",
    selection_preference: rule === STRATEGY ? "" : cleanSelectionPreferenceForPrompt(rule),
    // The runtime recognizes mute keywords only inside a never-notify heading.
    "muse:brain:proactive":
      md +
      "\n\n## 绝不打扰我\n" +
      md
        .split("\n")
        .filter((l) => /^\s*[-*]?\s*(?:屏蔽|不要推|别推|不推)[：:]/.test(l))
        .join("\n"),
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
      if (heading.includes(RULES) && DEFAULT_MEMORY.includes(content)) return [];
      const key = heading.includes(RULES)
        ? "language"
        : /避雷|禁忌|绝不看/.test(heading) || /(?:不看|避开|拒绝|少推)/.test(content)
          ? "avoid"
          : "taste";
      return [{ key, content, file: f }];
    });
  });
}
