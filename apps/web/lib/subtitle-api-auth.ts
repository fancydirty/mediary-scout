import { NextResponse, type NextRequest } from "next/server";
import { DEFAULT_ACCOUNT_ID, type LocalSubtitle, type MediaType } from "@media-track/workflow";
import { verifyAgentApiToken } from "./agent-api/auth";
import { isDemoMode } from "./demo-mode";
import { resolveRequestOriginOrNull } from "./request-origin";
import { getCurrentAccountId } from "./workflow-runtime";

export const SUBTITLE_NO_STORE = { "Cache-Control": "no-store" } as const;

export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeded ${maxBytes} bytes limit`);
    this.name = "BodyTooLargeError";
  }
}

export async function readBoundedBodyBytes(
  request: NextRequest,
  maxBytes: number,
): Promise<Uint8Array> {
  const declaredLen = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new BodyTooLargeError(maxBytes);
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new BodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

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
  const str = typeof raw === "number" ? String(raw) : String(raw ?? "").trim();
  if (!/^\d+$/.test(str)) return null;
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

/** Parse a season number (0 for movies/specials, >=1 for regular seasons). */
export function parseSeasonNumber(raw: unknown): number | null {
  const str = typeof raw === "number" ? String(raw) : String(raw ?? "").trim();
  if (!/^\d+$/.test(str)) return null;
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}

export function parseAllowedSeasons(
  raw: unknown,
): { ok: true; value: number[] | undefined } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (Array.isArray(raw)) {
    if (raw.length === 0) return { ok: true, value: undefined };
    const nums = raw.map((v) => parseSeasonNumber(v));
    if (nums.some((v) => v === null)) return { ok: false };
    return { ok: true, value: [...new Set(nums as number[])].sort((a, b) => a - b) };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: undefined };
    const parts = trimmed.split(",").map((s) => s.trim());
    const nums = parts.map((s) => parseSeasonNumber(s));
    if (nums.some((v) => v === null)) return { ok: false };
    return { ok: true, value: [...new Set(nums as number[])].sort((a, b) => a - b) };
  }
  return { ok: false };
}

export function isSameOriginMutation(request: NextRequest): boolean {
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  const expected = resolveRequestOriginOrNull(request.headers)?.replace(/\/+$/, "").toLowerCase();
  const reqOrigin = request.headers.get("origin")?.trim();
  if (reqOrigin) {
    if (!expected) return false;
    return reqOrigin.replace(/\/+$/, "").toLowerCase() === expected;
  }
  const referer = request.headers.get("referer")?.trim();
  if (referer && expected) {
    try {
      return new URL(referer).origin.toLowerCase() === expected;
    } catch {
      return false;
    }
  }
  // Fail closed when neither Origin nor Referer proves same-origin (require explicit same-origin Fetch Metadata).
  return fetchSite === "same-origin";
}

export async function requireSubtitleApiAuth(
  request: NextRequest,
  options?: { mutating?: boolean; allowBearerRead?: boolean },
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
  if (accountId && accountId !== "acct_unauthenticated") {
    return { ok: true, accountId };
  }
  if (options?.allowBearerRead && !options.mutating) {
    const agentOk = await verifyAgentApiToken(request.headers.get("authorization"));
    if (agentOk) {
      return { ok: true, accountId: DEFAULT_ACCOUNT_ID };
    }
  }
  return {
    ok: false,
    response: NextResponse.json(
      { error: "未登录" },
      { status: 401, headers: SUBTITLE_NO_STORE },
    ),
  };
}
