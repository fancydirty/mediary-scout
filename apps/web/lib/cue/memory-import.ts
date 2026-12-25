import "server-only";
import { createHash } from "node:crypto";
import { generateText, type LanguageModel } from "ai";

function normalizeMemoryFingerprint(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s，。、；：！？,.!?;:·\-—_()（）【】「」"'`]/g, "")
    .trim();
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const first = candidate.indexOf("{");
  const last = candidate.lastIndexOf("}");
  if (first < 0 || last <= first) return null;
  try {
    const parsed: unknown = JSON.parse(candidate.slice(first, last + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function sanitizeMemoryKey(rawKey: string, fallbackPrefix: string, content: string): string {
  const cleaned = rawKey
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:_-]/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 60);
  if (/^(?:taste|avoid|language|device):(?=.*[a-z0-9])[a-z0-9_-]{2,}$/.test(cleaned)) {
    return cleaned;
  }
  const explicitPrefixMatch = /^(taste|avoid|language|device):/i.exec(rawKey.trim());
  const effectivePrefix = explicitPrefixMatch ? explicitPrefixMatch[1]!.toLowerCase() : fallbackPrefix;
  const hash = createHash("sha256").update(content, "utf8").digest("hex").slice(0, 8);
  return `${effectivePrefix}:m_${hash}`;
}

export function inferMemoryPrefix(text: string): "taste" | "avoid" | "language" | "device" {
  // 1. Positive override (double-negative): not an avoid rule; continue to remaining categories.
  const hasPositiveOverride = /不讨厌|不排斥|不介意|不拒绝|并不怕|不怕/.test(text);
  // 2. Language / subtitle / dubbing ("不要国配" is a language preference, not genre avoid).
  if (/字幕|原声|国配|粤语|日语|英语|双语|简繁|简体|繁体|配音|\b(?:ass|ssa|srt)\b/i.test(text)) {
    return "language";
  }
  // 3. Explicit avoidance intent ONLY (bare genre words like 恐怖/血腥/惊悚 never trigger avoid).
  if (!hasPositiveOverride && /不看|别推|避雷|讨厌|绝不|不要|拒绝|受不了|不喜欢|反感|别再/.test(text)) {
    return "avoid";
  }
  // 4. Device / drive habits, else general taste.
  if (/电视|Apple TV|Infuse|IINA|PotPlayer|mpv|投影|Mac|iPad|手机/i.test(text)) {
    return "device";
  }
  return "taste";
}

const LIST_BULLET_PREFIX_RE = /^\s*(?:[-*•·]\s+|\d+[.、)）]\s*)/;
const EPHEMERAL_MOOD_RE = /^(?:今晚|今天晚上|这周末|刚才|现在)(?:有点|比较|只想|想看|来部)/;

export function deterministicExtractImportedMemories(
  rawText: string,
): Array<{ key: string; content: string }> {
  const out: Array<{ key: string; content: string }> = [];
  const seen = new Map<string, { index: number; explicit: boolean; prefix: "taste" | "avoid" | "language" | "device" }>();
  let currentPrefix: "taste" | "avoid" | "language" | "device" | null = null;
  let nonDeviceCount = 0;

  for (const rawLine of rawText.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const isBullet = /^\s*[-*•·]\s+/.test(rawLine);
    const headingCore = trimmed
      .replace(/^#+\s*/, "")
      .replace(/^\d+[.、)）]\s*/, "")
      .replace(/[:：]$/, "")
      .trim();
    if (!isBullet && headingCore) {
      if (/^(?:明确)?避雷(?:清单|项)?$/.test(headingCore)) {
        currentPrefix = "avoid";
        continue;
      }
      if (/^(?:语言与字幕|语言与配音|语言偏好|字幕偏好|语言|字幕|配音)$/.test(headingCore)) {
        currentPrefix = "language";
        continue;
      }
      if (/^(?:观影设备与场景|观影设备|设备与场景|播放设备|观影场景|设备|场景)$/.test(headingCore)) {
        currentPrefix = "device";
        continue;
      }
      if (/^(?:口味偏好|观影偏好|观影口味|题材偏好|核心口味|口味|偏好)$/.test(headingCore)) {
        currentPrefix = "taste";
        continue;
      }
    }
    const clean = trimmed.replace(LIST_BULLET_PREFIX_RE, "").trim();
    if (clean.length < 2 || clean.length > 200 || clean.startsWith("#") || EPHEMERAL_MOOD_RE.test(clean)) continue;
    // Legacy labels are display hints only. A hard constraint must come
    // from an explicitly labelled section or the isolated semantic decision.
    const hint = inferMemoryPrefix(clean);
    const isExplicit = currentPrefix !== null;
    const prefix = currentPrefix ?? (hint === "avoid" ? "taste" : hint);
    const fp = normalizeMemoryFingerprint(clean);
    if (!fp) continue;
    const hash = createHash("sha256").update(clean, "utf8").digest("hex").slice(0, 8);
    const prior = seen.get(fp);
    if (prior) {
      if (!prior.explicit && isExplicit) {
        out[prior.index] = { key: `${prefix}:imp_${hash}`, content: clean };
        if (prior.prefix !== "device" && prefix === "device") nonDeviceCount -= 1;
        else if (prior.prefix === "device" && prefix !== "device") nonDeviceCount += 1;
        seen.set(fp, { index: prior.index, explicit: true, prefix });
      }
      continue;
    }
    if (nonDeviceCount >= 20 && prefix !== "device") continue;
    seen.set(fp, { index: out.length, explicit: isExplicit, prefix });
    out.push({ key: `${prefix}:imp_${hash}`, content: clean });
    if (prefix !== "device") nonDeviceCount += 1;
  }

  return out;
}

export async function extractImportedMemories(input: {
  rawText: string;
  model?: LanguageModel | null;
}): Promise<{ entries: Array<{ key: string; content: string }>; usedLlm: boolean }> {
  const cleanText = input.rawText.trim().slice(0, 6000);
  if (!cleanText) return { entries: [], usedLlm: false };

  if (input.model) {
    try {
      const res = await generateText({
        model: input.model,
        abortSignal: AbortSignal.timeout(45_000),
        system: [
          "从用户粘贴的文本中提取长期观影偏好，不提取设备型号或单晚心情，按三类整理：",
          "- `taste:` 喜欢的导演、题材、氛围或节奏",
          "- `avoid:` 明确避雷的内容",
          "- `language:` 语言、配音或字幕习惯",
          "最多提取 16 条，每条用一句精炼中文（≤80字），绝不编造未提及内容。",
          '只返回严格 JSON：{"memories":[{"key":"taste:scifi","content":"..."}]}',
        ].join("\n"),
        prompt: cleanText,
      });
      const parsed = extractJsonObject(res.text);
      if (Array.isArray(parsed?.memories)) {
        const entries: Array<{ key: string; content: string }> = [];
        const seen = new Set<string>();
        for (const item of parsed.memories) {
          if (!item || typeof item !== "object") continue;
          const rec = item as { key?: unknown; content?: unknown };
          const content = typeof rec.content === "string" ? rec.content.trim() : "";
          if (content.length < 2 || content.length > 200) continue;
          const rawKeyStr = typeof rec.key === "string" ? rec.key.trim() : "";
          const explicitPrefix = /^(taste|avoid|language|device):/i.exec(rawKeyStr);
          const inferred = inferMemoryPrefix(content);
          const fallbackPrefix = inferred === "avoid" ? "taste" : inferred;
          const key = sanitizeMemoryKey(
            rawKeyStr,
            explicitPrefix ? explicitPrefix[1]!.toLowerCase() : fallbackPrefix,
            content,
          );
          if (seen.has(key)) continue;
          seen.add(key);
          entries.push({ key, content });
          if (entries.length >= 16) break;
        }
        return { entries, usedLlm: true };
      }
    } catch {
      // Fall back to deterministic extraction
    }
  }

  return { entries: deterministicExtractImportedMemories(cleanText), usedLlm: false };
}
