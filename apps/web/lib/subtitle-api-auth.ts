import { NextResponse, type NextRequest } from "next/server";
import type { LocalSubtitle, MediaType } from "@media-track/workflow";
import { isDemoMode } from "./demo-mode";
import { resolveRequestOriginOrNull } from "./request-origin";
import { getCurrentAccountId } from "./workflow-runtime";

export const SUBTITLE_NO_STORE = { "Cache-Control": "no-store" } as const;

export interface LocalSubtitleClientItem {
  id: string;
  tmdbId: number;
  mediaType: MediaType;
  seasonNumber: number;
  episodeCode: string;
  fileName: string;
  ext: LocalSubtitle["ext"];
  language: string;
  title: string;
  isForced: boolean;
  isHearingImpaired: boolean;
  sizeBytes: number;
  source: LocalSubtitle["source"];
  createdAt: string;
}

export function serializeLocalSubtitle(sub: LocalSubtitle): LocalSubtitleClientItem {
  return {
    id: sub.id,
    tmdbId: sub.tmdbId,
    mediaType: sub.mediaType,
    seasonNumber: sub.seasonNumber,
    episodeCode: sub.episodeCode,
    fileName: sub.fileName,
    ext: sub.ext,
    language: sub.language,
    title: sub.title,
    isForced: sub.isForced,
    isHearingImpaired: sub.isHearingImpaired,
    sizeBytes: sub.sizeBytes,
    source: sub.source,
    createdAt: sub.createdAt,
  };
}

export function parseSubtitleMediaType(raw: unknown): MediaType | null {
  return raw === "movie" || raw === "tv" || raw === "anime" ? raw : null;
}

export function parsePositiveInt(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

export function parseAllowedSeasons(raw: unknown): number[] | undefined {
  if (Array.isArray(raw)) {
    const nums = raw.map((v) => parsePositiveInt(v)).filter((v): v is number => v !== null);
    return nums.length > 0 ? [...new Set(nums)].sort((a, b) => a - b) : undefined;
  }
  if (typeof raw === "string" && raw.trim()) {
    const nums = raw
      .split(",")
      .map((s) => parsePositiveInt(s))
      .filter((v): v is number => v !== null);
    return nums.length > 0 ? [...new Set(nums)].sort((a, b) => a - b) : undefined;
  }
  return undefined;
}

function isSameOriginMutation(request: NextRequest): boolean {
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite === "cross-site") {
    return false;
  }
  const reqOrigin = request.headers.get("origin")?.trim();
  if (reqOrigin) {
    const expected = resolveRequestOriginOrNull(request.headers);
    if (!expected) return false;
    return reqOrigin.replace(/\/+$/, "").toLowerCase() === expected.replace(/\/+$/, "").toLowerCase();
  }
  return true;
}

export async function requireSubtitleApiAuth(
  request: NextRequest,
  options?: { mutating?: boolean },
): Promise<{ ok: true; accountId: string } | { ok: false; response: NextResponse }> {
  if (isDemoMode()) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "演示模式不支持管理外挂字幕" },
        { status: 403, headers: SUBTITLE_NO_STORE },
      ),
    };
  }
  if (options?.mutating && !isSameOriginMutation(request)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "跨站请求被拒绝" },
        { status: 403, headers: SUBTITLE_NO_STORE },
      ),
    };
  }
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "未登录" },
        { status: 401, headers: SUBTITLE_NO_STORE },
      ),
    };
  }
  return { ok: true, accountId };
}
