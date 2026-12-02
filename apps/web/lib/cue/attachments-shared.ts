export const CUE_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
export const MUSE_ATTACHMENT_MAX_BYTES = CUE_ATTACHMENT_MAX_BYTES;

export const CUE_MAX_IMAGES_PER_TURN = 3;
export const MUSE_MAX_IMAGES_PER_TURN = CUE_MAX_IMAGES_PER_TURN;

export const CUE_MAX_SUBTITLES_PER_TURN = 3;
export const MUSE_MAX_SUBTITLES_PER_TURN = CUE_MAX_SUBTITLES_PER_TURN;

export const CUE_IMAGE_MEDIA_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const MUSE_IMAGE_MEDIA_TYPES = CUE_IMAGE_MEDIA_TYPES;

export const CUE_SUBTITLE_EXTS = ["srt", "ass", "ssa", "vtt"] as const;
export const MUSE_SUBTITLE_EXTS = CUE_SUBTITLE_EXTS;

export const CUE_ATTACHMENT_ID_RE = /^matt_[a-f0-9]{24}$/;
export const MUSE_ATTACHMENT_ID_RE = CUE_ATTACHMENT_ID_RE;

/** Accepts both new `/api/cue/attachments/matt_<24hex>` and legacy `/api/muse/attachments/matt_<24hex>` URLs. */
export const CUE_ATTACHMENT_URL_RE = /^\/api\/(?:cue|muse)\/attachments\/(matt_[a-f0-9]{24})$/;
export const MUSE_ATTACHMENT_URL_RE = CUE_ATTACHMENT_URL_RE;

export type CueAttachmentKind = "image" | "subtitle";
export type MuseAttachmentKind = CueAttachmentKind;
export type CueImageMediaType = (typeof CUE_IMAGE_MEDIA_TYPES)[number];
export type MuseImageMediaType = CueImageMediaType;
export type CueSubtitleExt = (typeof CUE_SUBTITLE_EXTS)[number];
export type MuseSubtitleExt = CueSubtitleExt;

export type CueAttachmentUrl = `/api/cue/attachments/${string}` | `/api/muse/attachments/${string}`;

export interface CueAttachmentDescriptor {
  id: string;
  kind: CueAttachmentKind;
  mediaType: string;
  filename: string;
  sizeBytes: number;
  url: CueAttachmentUrl;
  subtitle?: {
    format: CueSubtitleExt;
    cueCount: number;
    languageHint: string | null;
  };
}
export type MuseAttachmentDescriptor = CueAttachmentDescriptor;

export interface CueImageObservation {
  status: "ok" | "unsupported" | "failed";
  modelKey: string;
  at: string;
  kind?: "poster" | "cast_photo" | "film_list" | "screenshot" | "other";
  visibleText?: string[];
  candidateTitles?: Array<{
    title: string;
    year?: number;
    confidence: "high" | "medium" | "low";
  }>;
  people?: string[];
  summary?: string;
  failure?: string;
}
export type MuseImageObservation = CueImageObservation;

export function subtitleCanonicalMediaType(ext: CueSubtitleExt): string {
  if (ext === "srt") return "application/x-subrip";
  if (ext === "ass" || ext === "ssa") return "text/x-ssa";
  return "text/vtt";
}

export function isCueSubtitleExt(ext: string): ext is CueSubtitleExt {
  return (CUE_SUBTITLE_EXTS as readonly string[]).includes(ext);
}
export const isMuseSubtitleExt = isCueSubtitleExt;

export function isCueImageMediaType(mediaType: string): mediaType is CueImageMediaType {
  return (CUE_IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType);
}
export const isMuseImageMediaType = isCueImageMediaType;

export function extractCueAttachmentIdFromUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const matched = CUE_ATTACHMENT_URL_RE.exec(url.trim());
  return matched?.[1] ?? null;
}
export const extractMuseAttachmentIdFromUrl = extractCueAttachmentIdFromUrl;

/** Normalize historical `/api/muse/attachments/matt_...` URLs to `/api/cue/attachments/matt_...`. */
export function normalizeCueAttachmentUrl(url: string): `/api/cue/attachments/${string}` {
  const trimmed = url.trim();
  const matched = CUE_ATTACHMENT_URL_RE.exec(trimmed);
  if (matched?.[1]) {
    return `/api/cue/attachments/${matched[1]}`;
  }
  return trimmed as `/api/cue/attachments/${string}`;
}

export function extractCueAttachmentIdsFromPartsJson(partsJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(partsJson);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of parsed) {
      if (!part || typeof part !== "object") continue;
      const rec = part as { type?: unknown; url?: unknown };
      if (rec.type !== "file") continue;
      const id = extractCueAttachmentIdFromUrl(rec.url);
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  } catch {
    return [];
  }
}
export const extractMuseAttachmentIdsFromPartsJson = extractCueAttachmentIdsFromPartsJson;

export function sanitizeClientAttachmentFileName(raw: string): string {
  const normalized = raw.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith("._")) {
    return "";
  }
  if (cleaned.length <= 200) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  if (dot > 0 && dot < cleaned.length - 1) {
    const ext = cleaned.slice(dot);
    return `${cleaned.slice(0, Math.max(1, 200 - ext.length))}${ext}`;
  }
  return cleaned.slice(0, 200);
}

export function extractLowerExtension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot >= filename.length - 1) return "";
  return filename.slice(dot + 1).toLowerCase();
}
