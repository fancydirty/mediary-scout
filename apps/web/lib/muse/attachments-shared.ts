export const MUSE_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
export const MUSE_MAX_IMAGES_PER_TURN = 3;
export const MUSE_MAX_SUBTITLES_PER_TURN = 3;
export const MUSE_IMAGE_MEDIA_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const MUSE_SUBTITLE_EXTS = ["srt", "ass", "ssa", "vtt"] as const;
export const MUSE_ATTACHMENT_ID_RE = /^matt_[a-f0-9]{24}$/;
export const MUSE_ATTACHMENT_URL_RE = /^\/api\/muse\/attachments\/(matt_[a-f0-9]{24})$/;

export type MuseAttachmentKind = "image" | "subtitle";
export type MuseImageMediaType = (typeof MUSE_IMAGE_MEDIA_TYPES)[number];
export type MuseSubtitleExt = (typeof MUSE_SUBTITLE_EXTS)[number];

export interface MuseAttachmentDescriptor {
  id: string;
  kind: MuseAttachmentKind;
  mediaType: string;
  filename: string;
  sizeBytes: number;
  url: `/api/muse/attachments/${string}`;
  subtitle?: {
    format: MuseSubtitleExt;
    cueCount: number;
    languageHint: string | null;
  };
}

export interface MuseImageObservation {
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

export function subtitleCanonicalMediaType(ext: MuseSubtitleExt): string {
  if (ext === "srt") return "application/x-subrip";
  if (ext === "ass" || ext === "ssa") return "text/x-ssa";
  return "text/vtt";
}

export function isMuseSubtitleExt(ext: string): ext is MuseSubtitleExt {
  return (MUSE_SUBTITLE_EXTS as readonly string[]).includes(ext);
}

export function isMuseImageMediaType(mediaType: string): mediaType is MuseImageMediaType {
  return (MUSE_IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType);
}

export function extractMuseAttachmentIdFromUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const matched = MUSE_ATTACHMENT_URL_RE.exec(url.trim());
  return matched?.[1] ?? null;
}

export function extractMuseAttachmentIdsFromPartsJson(partsJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(partsJson);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of parsed) {
      if (!part || typeof part !== "object") continue;
      const rec = part as { type?: unknown; url?: unknown };
      if (rec.type !== "file") continue;
      const id = extractMuseAttachmentIdFromUrl(rec.url);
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
