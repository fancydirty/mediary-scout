/**
 * Subtitle conversion (`SRT / ASS / SSA / VTT -> WebVTT`) and browser ASS sanitization.
 *
 * Uses `ass-compiler@0.1.16` (MIT, 0 deps) for spec-accurate ASS/SSA AST parsing instead of
 * fragile regexes — permanently eliminating false-positive drops on `{\fsp2}` letter spacing,
 * cleanly separating vector drawings (`fragment.drawing`), preserving basic emphasis & top
 * alignment (`\an7/\an8/\an9 -> line:0`), and sanitizing `\fn` / `Style.Fontname` against
 * CSS injection when rendered in-browser by `assjs`.
 */

import { compile as compileAss } from "ass-compiler";

const UNSAFE_HTML_TAG_RE = /<\/?(?:script|style|iframe|object|embed|link|meta)\b[^>]*>/gi;
const SRT_FONT_TAG_RE = /<\/?font\b[^>]*>/gi;

function formatVttTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hr = Math.floor(totalMin / 60);
  return `${String(hr).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

function parseSrtTimestamp(raw: string): number | null {
  const trimmed = raw.trim();
  // Accept HH:MM:SS,mmm | H:MM:SS.cc | MM:SS,mmm | HH:MM:SS (hours may be >= 100)
  const hms = /^(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(trimmed);
  if (hms) {
    const h = Number(hms[1]);
    const m = Number(hms[2]);
    const s = Number(hms[3]);
    const frac = hms[4] ? Number(hms[4].padEnd(3, "0")) : 0;
    if (m >= 60 || s >= 60) return null;
    return h * 3600 + m * 60 + s + frac / 1000;
  }
  const msOnly = /^(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(trimmed);
  if (msOnly) {
    const m = Number(msOnly[1]);
    const s = Number(msOnly[2]);
    const frac = msOnly[3] ? Number(msOnly[3].padEnd(3, "0")) : 0;
    if (s >= 60) return null;
    return m * 60 + s + frac / 1000;
  }
  return null;
}

/** Escape plain cue text for WebVTT so literal `<`, `>`, `&`, and `-->` (`--&gt;`) never break cue parsing. */
function escapeVttText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Sanitize an SRT cue body:
 *  - Detect top alignment (`{\an7}` / `{\an8}` / `{\an9}`) -> cue setting `line:0`
 *  - Preserve safe emphasis tags (`<i>`, `<b>`, `<u>`, `{i}`, `{b}`, `{u}`)
 *  - Strip `<font ...>`, unsafe HTML tags, and ASS/SSA `{\...}` override blocks while keeping literal `{text}`
 *  - Escape literal `&`, `<`, `>` safely without mangling preserved emphasis tags
 */
function formatSrtCueBody(rawLines: string[]): { text: string; topAligned: boolean } {
  let body = rawLines.join("\n").replace(UNSAFE_HTML_TAG_RE, "").replace(SRT_FONT_TAG_RE, "");
  const topAligned = /\{\\an[789]\}/i.test(body);

  // Convert legacy SRT `{i}...{/i}`, `{b}...{/b}`, `{u}...{/u}` into tokens before stripping `{\...}`
  body = body
    .replace(/\{([ibu])\}/gi, (_, t: string) => `\u0001${t.toLowerCase()}\u0002`)
    .replace(/\{\/([ibu])\}/gi, (_, t: string) => `\u0001/${t.toLowerCase()}\u0002`)
    .replace(/<([ibu])>/gi, (_, t: string) => `\u0001${t.toLowerCase()}\u0002`)
    .replace(/<\/([ibu])>/gi, (_, t: string) => `\u0001/${t.toLowerCase()}\u0002`)
    // Strip only ASS/SSA override blocks (`{\...}`) so literal `{name}` dialogue is preserved
    .replace(/\{\\[^}]*\}/g, "")
    .replace(/<\/?[a-z][^>]*>/gi, "");

  body = escapeVttText(body)
    .replace(/\u0001(\/?[ibu])\u0002/g, "<$1>")
    .trim();

  return { text: body, topAligned };
}

interface VttCue {
  start: number;
  end: number;
  settings: string;
  text: string;
  order: number;
}

function renderVttCues(cues: VttCue[]): string {
  cues.sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
  const out: string[] = ["WEBVTT", ""];
  for (const cue of cues) {
    const header = cue.settings
      ? `${formatVttTime(cue.start)} --> ${formatVttTime(cue.end)} ${cue.settings}`
      : `${formatVttTime(cue.start)} --> ${formatVttTime(cue.end)}`;
    out.push(header, cue.text, "");
  }
  return out.join("\n");
}

function readSrtCues(raw: string): VttCue[] {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];

  // Split on blank OR whitespace-only separator lines (`\n   \n` is common in Assrt Windows SRTs)
  const blocks = normalized.split(/\n[ \t]*\n+/);
  const cues: VttCue[] = [];
  let order = 0;

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    if (lines.length === 0) continue;

    let timeLineIdx = 0;
    if (!lines[0]!.includes("-->")) {
      if (lines.length >= 2 && lines[1]!.includes("-->")) {
        timeLineIdx = 1;
      } else {
        continue;
      }
    }

    const timeLine = lines[timeLineIdx]!;
    const arrowIdx = timeLine.indexOf("-->");
    if (arrowIdx < 0) continue;

    const startRaw = timeLine.slice(0, arrowIdx).trim();
    // Strip trailing SRT coordinates (e.g. `X1:0 X2:100`) after the end timestamp
    const endRaw = timeLine.slice(arrowIdx + 3).trim().split(/\s+/)[0] ?? "";
    const start = parseSrtTimestamp(startRaw);
    const end = parseSrtTimestamp(endRaw);
    if (start === null || end === null || end <= start) continue;

    const { text, topAligned } = formatSrtCueBody(lines.slice(timeLineIdx + 1));
    if (!text) continue;

    cues.push({
      start,
      end,
      settings: topAligned ? "line:0" : "",
      text,
      order: order++,
    });
  }

  return cues;
}

function readAssCues(raw: string): VttCue[] {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return [];

  let compiled: ReturnType<typeof compileAss>;
  try {
    compiled = compileAss(normalized, {});
  } catch (error) {
    throw new Error("SUBTITLE_ASS_INVALID", { cause: error });
  }

  const cues: VttCue[] = [];
  let order = 0;

  for (const dialogue of compiled.dialogues) {
    if (!Number.isFinite(dialogue.start) || !Number.isFinite(dialogue.end)) continue;
    if (dialogue.end <= dialogue.start) continue;

    const parts: string[] = [];
    for (const slice of dialogue.slices) {
      const styleTag = compiled.styles[slice.style]?.tag;
      for (const fragment of slice.fragments) {
        // `ass-compiler` cleanly separates vector drawing commands (`{\p1}...`) into `fragment.drawing`
        // without misclassifying font-spacing tags like `{\fsp2}`!
        if (fragment.drawing) continue;
        const rawText = fragment.text ?? "";
        if (!rawText) continue;

        const cleaned = rawText
          .replace(/\\[Nn]/g, "\n")
          .replace(/\\h/g, "\u00A0")
          .replace(UNSAFE_HTML_TAG_RE, "");
        if (!cleaned) continue;

        const effectiveU = fragment.tag.u ?? styleTag?.u;
        const effectiveI = fragment.tag.i ?? styleTag?.i;
        const effectiveB = fragment.tag.b ?? styleTag?.b;
        const isUnderline = effectiveU === 1;
        const isItalic = effectiveI === 1;
        const isBold = typeof effectiveB === "number" ? effectiveB >= 1 : Boolean(effectiveB);

        // Wrap style tags per non-empty line so leading/trailing `\N` inside `{\i1}` never emits orphan `<i>` lines.
        const lines = cleaned.split("\n").map((segment) => {
          if (!segment.trim()) return segment;
          let piece = escapeVttText(segment);
          if (isUnderline) piece = `<u>${piece}</u>`;
          if (isItalic) piece = `<i>${piece}</i>`;
          if (isBold) piece = `<b>${piece}</b>`;
          return piece;
        });
        parts.push(lines.join("\n"));
      }
    }

    const joined = parts
      .join("")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .join("\n")
      .trim();
    if (!joined) continue;

    const topAligned = dialogue.alignment >= 7 && dialogue.alignment <= 9;
    cues.push({
      start: dialogue.start,
      end: dialogue.end,
      settings: topAligned ? "line:0" : "",
      text: joined,
      order: order++,
    });
  }

  return cues;
}

/** Read timed, visible text only. Skip ASS styles, drawings and WebVTT headers. */
export function subtitleTextCues(raw: string, ext: string): readonly Pick<VttCue, "start" | "end" | "text">[] {
  const kind = ext.toLowerCase().replace(/^\./, "");
  if (kind === "ass" || kind === "ssa") return readAssCues(raw);
  if (kind === "srt" || kind === "vtt") return readSrtCues(raw);
  return [];
}

function sanitizeVttPassthrough(raw: string): string {
  const trimmed = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  const safe = trimmed.replace(UNSAFE_HTML_TAG_RE, "");
  if (!safe) return "WEBVTT\n\n";
  return safe.startsWith("WEBVTT") ? `${safe}\n` : `WEBVTT\n\n${safe}\n`;
}

function cleanFontName(raw: string): string {
  return raw
    .replace(/url\s*\(/gi, "")
    .replace(/expression\s*\(/gi, "")
    .replace(/["';{}<>\\`\r\n]/g, "")
    .trim();
}

/**
 * Sanitize raw ASS/SSA script before delivering to in-browser `assjs` renderer.
 * Closes the `assjs` `src/renderer/dom.js` `style.cssText` interpolation vector by stripping
 * quotes, semicolons, braces, angle brackets, backslashes, and `url(` from `[V4+ Styles]`
 * `Fontname` fields and inline `{\fn...}` override tags while preserving all valid styling.
 */
export function sanitizeAssForBrowser(raw: string): string {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let inStylesSection = false;
  let fontNameCol = 1;

  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inStylesSection = /^\[v4\+?\s*styles\]$/i.test(trimmed);
      fontNameCol = 1;
      return line;
    }
    if (inStylesSection && /^Format\s*:/i.test(trimmed)) {
      const cols = trimmed
        .slice(trimmed.indexOf(":") + 1)
        .split(",")
        .map((c) => c.trim().toLowerCase());
      const idx = cols.indexOf("fontname");
      if (idx >= 0) fontNameCol = idx;
      return line;
    }
    if (inStylesSection && /^Style\s*:/i.test(trimmed)) {
      const colonIdx = line.indexOf(":");
      const prefix = line.slice(0, colonIdx + 1);
      const rest = line.slice(colonIdx + 1);
      const cols = rest.split(",");
      if (fontNameCol >= 0 && fontNameCol < cols.length) {
        const leadingSpace = /^\s*/.exec(cols[fontNameCol] ?? "")?.[0] ?? "";
        cols[fontNameCol] = `${leadingSpace}${cleanFontName(cols[fontNameCol] ?? "") || "sans-serif"}`;
      }
      return `${prefix}${cols.join(",")}`;
    }
    // Sanitize inline `\fn...` override tags inside `{...}` blocks on dialogue lines (case-insensitive)
    if (/^Dialogue\s*:/i.test(trimmed) && /\\fn/i.test(line)) {
      return line.replace(/\{[^}]*\}/g, (block) =>
        block.replace(/\\fn([^\\}]*)/gi, (_m, fnVal: string) => `\\fn${cleanFontName(fnVal)}`),
      );
    }
    return line;
  });

  return out.join("\n");
}

/**
 * Convert raw subtitle text (`srt`, `ass`, `ssa`, or `vtt`) to valid sanitized WebVTT.
 */
export function convertSubtitleToWebVtt(raw: string, ext: string): string {
  const kind = ext.toLowerCase().replace(/^\./, "");
  if (kind === "vtt") {
    return sanitizeVttPassthrough(raw);
  }
  if (kind === "ass" || kind === "ssa") {
    return renderVttCues(readAssCues(raw));
  }
  return renderVttCues(readSrtCues(raw));
}
