import { inferVideoContainerFromPath } from "./virtual-emby-subtitles.js";

/** The original backfill copied the requested season quality even for unlabelled files. */
export const INDEXED_VIDEO_RUN_ID = "virtual_emby_backfill_v2";
export function knownCopyQuality(copy?: { runId: string; quality: string | null }): string | null {
  return copy && copy.runId !== "virtual_emby_backfill" && copy.quality?.trim() ? copy.quality : null;
}

/** A label on every file in a copy, never a claim about decoded video. */
export type CopyResolutionLabel = "4K" | "1080P" | "720P";
export interface LandedVideoEvidence { path?: string | null | undefined }

// Pre-release / cam / telesync / telecine / screener / upscale / preview markers
// disqualify any mechanical resolution tag on the same filename.
const ASCII_EXCLUDED_RE =
  /(?:(?<![A-Za-z0-9])|(?<=(?:2160|1080|720|480)p|4k))(?:(?:(?:hd|hq|hc)[\s._-]?)?(?:cam|ts|tc)(?:[\s._-]?rip)?|tele[\s._-]?sync|tele[\s._-]?cine|(?:(?:dvd|bd|web)[\s._-]?)?scr|screener|work[\s._-]?print|pre[\s._-]?(?:dvd|air)|pdvd|upscal(?:e|ed|ing)|sample|trailer|teaser|preview|promo|(?:not|non)[\s._-]*(?:4k|2160p|1080p|720p)|ai[\s._-]*(?:4k|2160p|1080p|720p)|4k[\s._-]*ai)(?:(?![A-Za-z0-9])|(?=(?:2160|1080|720|480)p|4k))/i;

const CJK_EXCLUDED_RE =
  /抢先|抢鲜|尝鲜|枪版|偷拍|盗摄|盗录|屏摄|摄屏|录屏|影院(?:录|版)|试看|预告片|样片|花絮|片花|送审|审片|泄密版|泄露版|未完成|无特效|超分|AI(?:修复|超分|放大|重制)|(?:伪|假|准|类|非|不是|无)\s*(?:4k|2160p|1080p|720p|高清|蓝光)|标清|低清|流畅版/i;

// Non-target or interlaced mechanical resolution markers: if present alone they
// stay unknown (null); if paired with 4K/1080p/720p they indicate conflict (null).
const OTHER_RESOLUTION_RE =
  /(?<![A-Za-z0-9])(?:(?:4320|2880|1440|900|576|540|480|360|240)p|(?:2160|1080|720|576|480)i|(?:8|6|5|2)k|dvd[\s._-]?rip|s?vcd|sdtv)(?![A-Za-z0-9])/i;

// Explicit pixel dimensions in a video basename (e.g. 3840x2160, 1920x1080, 1280x720).
const DIMENSION_RE = /(?<![A-Za-z0-9])(\d{3,4})\s*[x×*]\s*(\d{3,4})(?![A-Za-z0-9])/gi;

// Explicit progressive resolution markers (optional attached frame rate like 1080p60 / 2160p60fps).
const P_TAG_RE =
  /(?<![A-Za-z0-9])(2160|1080|720)p(?:(?:24|25|30|48|50|60|120)(?:fps|帧)?)?(?![A-Za-z0-9])/gi;

// Site/domain watermarks ("www.4k.com", "4k.tv", "4K影院") and master/restoration
// qualifiers ("4K Remastered", "4K修复") are not reliable standalone 4K output labels.
const AMBIGUOUS_4K_WATERMARK_RE =
  /(?:(?<![A-Za-z0-9])(?:https?:\/\/)?www\.4k(?![A-Za-z0-9])|(?<![A-Za-z0-9])4k(?:\.(?:com|cn|net|org|tv|cc|me|xyz|vip|top|info|la|io)(?![A-Za-z0-9])|[\s._-]*(?:影院|影视|电影网|资源网|资源站|资源|之家|屋|吧|论坛|社区|字幕组|压制组)))/gi;

const AMBIGUOUS_4K_MASTER_RE =
  /(?<![A-Za-z0-9])(?:4k[\s._-]*(?:remaster(?:ed)?|restor(?:ation|ed)|master(?:ed)?|scan|transfer|修复|重制)|mastered[\s._-]+in[\s._-]+4k)(?![A-Za-z0-9])/gi;

const CLEAN_4K_RE =
  /(?<![A-Za-z0-9])4k(?:(?:24|25|30|48|50|60|120)(?:fps|帧))?(?![A-Za-z0-9])/i;

function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  if (normalized.endsWith("/")) return "";
  const idx = normalized.lastIndexOf("/");
  return (idx >= 0 ? normalized.slice(idx + 1) : normalized).trim();
}

function videoStemOf(filePath: string): string | null {
  const name = basenameOf(filePath);
  if (!name) return null;
  if (!inferVideoContainerFromPath(name)) return null;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : null;
}

function hasExcludedQualityMarker(stem: string): boolean {
  return ASCII_EXCLUDED_RE.test(stem) || CJK_EXCLUDED_RE.test(stem);
}

export function resolveReleaseResolutionLabel(stem: string): CopyResolutionLabel | null {
  if (hasExcludedQualityMarker(stem)) return null;
  if (OTHER_RESOLUTION_RE.test(stem)) return null;

  const targets = new Set<CopyResolutionLabel>();

  for (const match of stem.matchAll(DIMENSION_RE)) {
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (width < 320 || width > 8192 || height < 240 || height > 4320) continue;
    if ((width === 3840 || width === 4096) && height === 2160) {
      targets.add("4K");
    } else if (width === 1920 && height === 1080) {
      targets.add("1080P");
    } else if (width === 1280 && height === 720) {
      targets.add("720P");
    } else {
      return null;
    }
  }

  for (const match of stem.matchAll(P_TAG_RE)) {
    const digits = match[1];
    if (digits === "2160") targets.add("4K");
    else if (digits === "1080") targets.add("1080P");
    else if (digits === "720") targets.add("720P");
  }

  let hasAmbiguous4k = false;
  const stripped = stem
    .replace(AMBIGUOUS_4K_WATERMARK_RE, () => {
      hasAmbiguous4k = true;
      return " ";
    })
    .replace(AMBIGUOUS_4K_MASTER_RE, () => {
      hasAmbiguous4k = true;
      return " ";
    });

  if (CLEAN_4K_RE.test(stripped)) {
    targets.add("4K");
  }

  if (hasAmbiguous4k && (targets.has("1080P") || targets.has("720P"))) {
    return null;
  }

  return targets.size === 1 ? [...targets][0]! : null;
}

export function resolveVideoResolutionLabel(video: LandedVideoEvidence): CopyResolutionLabel | null {
  const stem = video.path && videoStemOf(video.path);
  return stem ? resolveReleaseResolutionLabel(stem) : null;
}

/**
 * Resolve the resolution label for an `episode_copies` row from ALL of its landed
 * video files. Every video in the copy must independently yield the exact same
 * trusted label — one video's label is never spread onto another video.
 */
export function resolveCopyQualityFromVideos(
  videos: readonly LandedVideoEvidence[],
): CopyResolutionLabel | null {
  if (videos.length === 0) return null;
  let agreed: CopyResolutionLabel | null = null;
  for (const video of videos) {
    const label = resolveVideoResolutionLabel(video);
    if (label === null) return null;
    if (agreed === null) agreed = label;
    else if (agreed !== label) return null;
  }
  return agreed;
}

/** Order-independent equality check for two file-ID lists. */
export function sameFileIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  if (a.length === 1) return a[0] === b[0];
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const id of setA) {
    if (!setB.has(id)) return false;
  }
  return true;
}
