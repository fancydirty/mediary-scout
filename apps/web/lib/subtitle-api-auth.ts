import { NextResponse, type NextRequest } from "next/server";
import { DEFAULT_ACCOUNT_ID, type LocalSubtitle, type MediaType, type WorkflowRepository } from "@media-track/workflow";
import { verifyAgentApiToken } from "./agent-api/auth";
import { SyncHttpError } from "@media-track/workflow/sync";
import { subtitleCapabilities, subtitleError, subtitleMessages, subtitleTracks, type SubtitleAvailability, type SubtitleOrigin } from "./subtitle-service";
import type { SubtitleCommand } from "./sync/subtitle-delegation";
import { CinemaError, managedFor, mediaDenial } from "./sync/v2-access";
import { isDemoMode } from "./demo-mode";
import { resolveRequestOriginOrNull } from "./request-origin";
import { getCurrentAccountId } from "./workflow-runtime";

export const SUBTITLE_NO_STORE = { "Cache-Control": "no-store" } as const;

export { BodyTooLargeError, readBoundedBodyBytes } from "./bounded-body";

export interface LocalSubtitleClientItem {
  id: string;
  origin?: SubtitleOrigin;
  availability?: SubtitleAvailability;
  deletable?: boolean;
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

export function serializeLocalSubtitle(sub: LocalSubtitle & Pick<LocalSubtitleClientItem, "origin" | "availability" | "deletable">): LocalSubtitleClientItem {
  return {
    id: sub.id,
    ...(sub.origin ? { origin: sub.origin } : {}),
    ...(sub.availability ? { availability: sub.availability } : {}),
    ...(sub.deletable !== undefined ? { deletable: sub.deletable } : {}),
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

export async function subtitleDenial(repo: WorkflowRepository, request: Request) {
  const denial = await mediaDenial(repo);
  if (denial) return denial;
  const expected = request.headers.get("X-Mediary-View");
  if (expected && expected !== managedFor(repo)?.mediaScope) return subtitleError("partition_changed");
  return null;
}

export function subtitleRequestFailure(error: unknown): keyof typeof subtitleMessages {
  // Next instrumentation owns the shared ManagedCinema. Route handlers can
  // have a different copy of the same error constructor.
  if (!(error instanceof Error)) return "unavailable";
  if ((error instanceof CinemaError || error.name === "CinemaError") && "code" in error &&
      typeof error.code === "string" && Object.hasOwn(subtitleMessages, error.code)) {
    return error.code as keyof typeof subtitleMessages;
  }
  if ((error instanceof SyncHttpError || error.name === "SyncHttpError") &&
      "status" in error && typeof error.status === "number") {
    if (error.status === 429) return "rate_limited";
    if (error.status === 507) return "quota";
    if (error.status === 404) return "unsupported";
    if (error.status >= 500 || error.status === 408) return "offline";
    return "restricted";
  }
  return error.name === "TimeoutError" ? "timeout" : "unavailable";
}

export async function delegatedSubtitleResponse(repo: WorkflowRepository, accountId: string, command: SubtitleCommand,
  signal: AbortSignal) {
  const service = managedFor(repo);
  if (!service?.attached || signal.aborted) return subtitleError("partition_changed");
  const result = await service.requestSubtitle(accountId, command, signal);
  if (signal.aborted || await mediaDenial(repo)) return subtitleError("partition_changed");
  if (result.status === "error") return subtitleError(result.code);
  const capabilities = await subtitleCapabilities(repo, accountId, command.mediaType);
  if (signal.aborted) return subtitleError("partition_changed");
  if (result.status === "candidates") {
    return Response.json({ capabilities, candidates: result.candidates, expiresAt: result.expiresAt,
      ...(result.partial ? { warning: "部分字幕来源未能完成查询。" } : {}) }, { headers: { "Cache-Control": "no-store" } });
  }
  const { tmdbId, mediaType, episodeCode, seasonNumber } = command;
  const title = { accountId, tmdbId, mediaType };
  const rows = await subtitleTracks(repo, title, capabilities);
  const selected = rows.find(s => s.origin === "cinema" && s.episodeCode === episodeCode && s.seasonNumber === seasonNumber &&
    s.sha256 === result.hashes[0]);
  if (signal.aborted || !selected) return subtitleError("partition_changed");
  // Hydrate only the explicitly chosen track. Other devices retain the lazy
  // index and download it on first play, as before.
  let ready = selected.availability === "available";
  if (selected.availability === "needs_network") {
    const bytes = await service.ensureLocalSubtitleFile(selected).catch(() => null);
    if (signal.aborted || await mediaDenial(repo)) return subtitleError("partition_changed");
    if (bytes) {
      selected.availability = "available";
      ready = true;
    }
  }
  if (!ready) {
    if (command.op === "upload") {
      try {
        const saved = await service.subtitleSession.attach(
          repo, accountId, command, command.fileName, Buffer.from(command.data), signal,
        );
        if (signal.aborted || await mediaDenial(repo)) return subtitleError("partition_changed");
        const sessionTrack = saved.savedSubtitles[0];
        if (saved.status === "succeeded" && sessionTrack) {
          const refreshed = await subtitleTracks(repo, title, capabilities).catch(() => rows);
          if (signal.aborted || await mediaDenial(repo)) return subtitleError("partition_changed");
          return Response.json({
            ok: true, scope: "cinema", hydrationPending: true,
            notice: "已加入影院，本机暂时无法下载，已先挂载临时副本播放。",
            landedCount: result.hashes.length, skippedCount: result.skippedCount,
            deduplicatedCount: result.deduplicatedCount, episodes: [episodeCode],
            selectedId: sessionTrack.id,
            subtitles: refreshed.map(serializeLocalSubtitle), capabilities,
          }, { headers: { "Cache-Control": "no-store" } });
        }
      } catch {
        if (signal.aborted || await mediaDenial(repo)) return subtitleError("partition_changed");
      }
    }
    return Response.json({
      ok: true, scope: "cinema", hydrationPending: true,
      notice: "已加入影院，本机暂未下载完成，联网后即可使用。",
      landedCount: result.hashes.length, skippedCount: result.skippedCount,
      deduplicatedCount: result.deduplicatedCount, episodes: [episodeCode],
      subtitles: rows.map(serializeLocalSubtitle), capabilities,
    }, { headers: { "Cache-Control": "no-store" } });
  }
  return Response.json({ ok: true, scope: "cinema", landedCount: result.hashes.length, skippedCount: result.skippedCount,
    deduplicatedCount: result.deduplicatedCount, episodes: [episodeCode], selectedId: selected.id,
    subtitles: rows.map(serializeLocalSubtitle), capabilities }, { headers: { "Cache-Control": "no-store" } });
}
