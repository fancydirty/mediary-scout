import { managedFor, mediaDenial } from "../../../../lib/sync/v2-access";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  DEFAULT_ACCOUNT_ID,
  PLAYBACK_RESUME_MIN_SECONDS,
  PLAYBACK_TICKS_PER_SECOND,
  computeResumeFloorSeconds,
  hasReachedWatchedThreshold,
  isMeaningfulResumePosition,
} from "@media-track/workflow";
import { z } from "zod";
import { verifyAgentApiToken } from "../../../../lib/agent-api/auth";
import { isDemoMode } from "../../../../lib/demo-mode";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { getCurrentAccountId, getWorkflowRepository } from "../../../../lib/workflow-runtime";

const NO_STORE = { "Cache-Control": "no-store" } as const;

const PlaybackProgressInputSchema = z.object({
  tmdbId: z.number().int().positive(),
  mediaType: z.enum(["movie", "tv", "anime"]),
  // Season 0 is valid for TMDB Specials / anime OVAs
  seasonNumber: z.number().int().min(0).max(200).default(1),
  episodeNumber: z.number().int().min(1).max(2000).default(1),
  positionSeconds: z.number().min(0).max(86_400),
  durationSeconds: z.number().min(0).max(86_400).default(0),
  played: z.boolean().optional(),
  applyToTitle: z.boolean().optional(),
  event: z.enum(["timeupdate", "pause", "seek", "ended", "close"]).optional(),
  clientTimestampMs: z.number().int().positive().optional(),
  clientSessionId: z.string().min(1).max(64).optional(),
});

// Bounded per-item client clock watermark so we only reject truly out-of-order packets
// from the SAME client clock (never comparing browser wall clock against NAS/Docker server clock!).
const MAX_WATERMARK_ENTRIES = 1000;
const lastClientTimestampByItem = new Map<string, number>();

export function __resetPlaybackWatermarksForTests(): void {
  lastClientTimestampByItem.clear();
}

function recordClientWatermark(key: string, ts: number): void {
  const prev = lastClientTimestampByItem.get(key) ?? 0;
  if (ts > prev) {
    lastClientTimestampByItem.delete(key);
    lastClientTimestampByItem.set(key, ts);
    if (lastClientTimestampByItem.size > MAX_WATERMARK_ENTRIES) {
      const oldest = lastClientTimestampByItem.keys().next().value;
      if (oldest !== undefined) lastClientTimestampByItem.delete(oldest);
    }
  }
}

function computeProgressMetrics(played: boolean, positionTicks: number, durationTicks: number): {
  progressPercent: number;
  remainingMinutes: number;
} {
  const posSec = positionTicks / PLAYBACK_TICKS_PER_SECOND;
  const durSec = durationTicks / PLAYBACK_TICKS_PER_SECOND;
  const hasResume = !played && isMeaningfulResumePosition(posSec, durSec);
  const progressPercent = played
    ? 100
    : hasResume && durationTicks > 0
      ? Math.min(99, Math.max(1, Math.round((positionTicks / durationTicks) * 100)))
      : 0;
  const remainingMinutes =
    hasResume && durationTicks > positionTicks
      ? Math.max(1, Math.ceil((durationTicks - positionTicks) / (PLAYBACK_TICKS_PER_SECOND * 60)))
      : 0;
  return { progressPercent, remainingMinutes };
}

export async function POST(request: NextRequest) {
  await connection();
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403, headers: NO_STORE });
  }

  // Check valid Bearer token FIRST so Electron Desktop `mpv` writebacks in single-user LAN mode
  // (where `getCurrentAccountId()` returns `acct_default` without Origin/Referer headers) are
  // authenticated cleanly instead of tripping browser-only CSRF checks.
  const authHeader = request.headers.get("authorization");
  let accountId: string;
  let authedViaBearer = false;

  if (authHeader) {
    const agentOk = await verifyAgentApiToken(authHeader);
    if (!agentOk) {
      return NextResponse.json({ error: "访问令牌无效" }, { status: 401, headers: NO_STORE });
    }
    const resolved = await getCurrentAccountId();
    accountId = resolved && resolved !== "acct_unauthenticated" ? resolved : DEFAULT_ACCOUNT_ID;
    authedViaBearer = true;
  } else {
    accountId = await getCurrentAccountId();
    if (!accountId || accountId === "acct_unauthenticated") {
      return NextResponse.json({ error: "请先登录" }, { status: 401, headers: NO_STORE });
    }
  }

  if (!authedViaBearer) {
    if (!isSameOriginMutation(request)) {
      return NextResponse.json({ error: "跨站请求被拒绝" }, { status: 403, headers: NO_STORE });
    }
    const ct = request.headers.get("content-type")?.toLowerCase() ?? "";
    if (!ct.includes("application/json")) {
      return NextResponse.json({ error: "请求内容格式不受支持" }, { status: 415, headers: NO_STORE });
    }
  }

  const repo = getWorkflowRepository();
  const denial = await mediaDenial(repo);
  if (denial) return denial;
  const signal = managedFor(repo)?.signal;
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: "播放进度数据格式无效" }, { status: 400, headers: NO_STORE });
  }
  if (signal?.aborted) {
    return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
  }

  const parsed = PlaybackProgressInputSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ error: "播放进度参数无效" }, { status: 400, headers: NO_STORE });
  }

  const {
    tmdbId,
    mediaType,
    seasonNumber,
    episodeNumber,
    positionSeconds,
    durationSeconds,
    event,
    clientTimestampMs,
    applyToTitle,
  } = parsed.data;
  if (!repo.upsertPlaybackProgress) {
    return NextResponse.json({ error: "当前存储不支持播放进度" }, { status: 501, headers: NO_STORE });
  }

  // Title-level watched toggle for multi-episode TV/anime (used by Spaces "标为已看 / 标为未看"):
  // Updates every episode row consistently so unmarking never snaps back on reload.
  if (applyToTitle && mediaType !== "movie" && parsed.data.played !== undefined) {
    const targetPlayed = parsed.data.played;
    const nowIso = new Date().toISOString();
    const existingRows = repo.listPlaybackProgress
      ? (await repo.listPlaybackProgress(accountId, { tmdbId })).filter((r) => r.mediaType !== "movie")
      : [];

    if (!targetPlayed) {
      for (const row of existingRows) {
        if (signal?.aborted) {
          return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
        }
        await repo.upsertPlaybackProgress({
          accountId,
          tmdbId,
          mediaType: row.mediaType,
          seasonNumber: row.seasonNumber,
          episodeNumber: row.episodeNumber,
          positionTicks: 0,
          durationTicks: row.durationTicks,
          played: false,
          playCount: row.playCount,
          lastPlayedAt: nowIso,
        });
      }
    } else {
      const states = await repo.listTrackedSeasonStates({ accountId, connectedStorageId: null });
      const matchingStates = states.filter((s) => s.title.tmdbId === tmdbId && s.title.type !== "movie");
      const targets: Array<{ seasonNumber: number; episodeNumber: number }> = [];
      const seenTargets = new Set<string>();
      for (const st of matchingStates) {
        for (const ep of st.episodes) {
          if (!ep.obtained) continue;
          // Production `episodeCode` uses `S01E01` / `S02E05` (also accept legacy `E01`)
          const m = ep.episodeCode.trim().match(/^(?:S0*(\d+))?E0*(\d+)$/i);
          if (!m) continue;
          const sNum = m[1] ? Number(m[1]) : st.season.seasonNumber;
          const epNum = Number(m[2]);
          if (Number.isInteger(sNum) && sNum >= 0 && Number.isInteger(epNum) && epNum >= 1) {
            const key = `${sNum}:${epNum}`;
            if (!seenTargets.has(key)) {
              seenTargets.add(key);
              targets.push({ seasonNumber: sNum, episodeNumber: epNum });
            }
          }
        }
      }
      if (targets.length === 0) {
        targets.push({ seasonNumber: 1, episodeNumber: 1 });
      }
      const existingMap = new Map(existingRows.map((r) => [`${r.seasonNumber}:${r.episodeNumber}`, r]));
      for (const t of targets) {
        if (signal?.aborted) {
          return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
        }
        const prev = existingMap.get(`${t.seasonNumber}:${t.episodeNumber}`);
        await repo.upsertPlaybackProgress({
          accountId,
          tmdbId,
          mediaType,
          seasonNumber: t.seasonNumber,
          episodeNumber: t.episodeNumber,
          positionTicks: 0,
          durationTicks: prev?.durationTicks ?? 0,
          played: true,
          playCount: prev?.played ? prev.playCount : (prev?.playCount ?? 0) + 1,
          lastPlayedAt: nowIso,
        });
      }
    }

    return NextResponse.json(
      {
        ok: true,
        played: targetPlayed,
        positionTicks: 0,
        durationTicks: 0,
        progressPercent: targetPlayed ? 100 : 0,
        remainingMinutes: 0,
      },
      { headers: NO_STORE },
    );
  }

  // Normalize movie coordinates BEFORE lookup so existing record is always found accurately
  const normSeason = mediaType === "movie" ? 1 : seasonNumber;
  const normEpisode = mediaType === "movie" ? 1 : episodeNumber;
  const clientScope =
    parsed.data.clientSessionId?.trim() ||
    request.headers.get("x-mediary-session")?.trim() ||
    request.headers.get("user-agent")?.trim().slice(0, 64) ||
    "default";
  const watermarkKey = `${managedFor(repo)?.partitionId ?? "local"}:${accountId}:${mediaType}:${tmdbId}:${normSeason}:${normEpisode}:${clientScope}`;

  const existing = repo.getPlaybackProgress
    ? (await repo.getPlaybackProgress({
        accountId,
        tmdbId,
        mediaType,
        seasonNumber: normSeason,
        episodeNumber: normEpisode,
      })) ?? undefined
    : repo.listPlaybackProgress
      ? (await repo.listPlaybackProgress(accountId, { tmdbId, mediaType })).find(
          (r) => r.seasonNumber === normSeason && r.episodeNumber === normEpisode,
        )
      : undefined;

  // Reject stale out-of-order `timeupdate` packets using same-client monotonic timestamps only
  // (scoped per client session/UA so two devices with different clocks never block each other!).
  if (clientTimestampMs !== undefined) {
    const lastClientTs = lastClientTimestampByItem.get(watermarkKey);
    if (event === "timeupdate" && lastClientTs !== undefined && clientTimestampMs < lastClientTs) {
      const existingPos = existing?.positionTicks ?? 0;
      const existingDur = existing?.durationTicks ?? 0;
      const existingPlayed = Boolean(existing?.played);
      const metrics = computeProgressMetrics(existingPlayed, existingPos, existingDur);
      return NextResponse.json(
        {
          ok: true,
          ignored: "stale",
          played: existingPlayed,
          positionTicks: existingPos,
          durationTicks: existingDur,
          ...metrics,
        },
        { headers: NO_STORE },
      );
    }
    recordClientWatermark(watermarkKey, clientTimestampMs);
  }

  const incomingDurationTicks = Math.round(durationSeconds * PLAYBACK_TICKS_PER_SECOND);
  // Never clobber known durationTicks with 0 on aborted launches / early tab closes
  const effectiveDurationTicks =
    incomingDurationTicks > 0 ? incomingDurationTicks : (existing?.durationTicks ?? 0);
  const effectiveDurationSeconds = effectiveDurationTicks / PLAYBACK_TICKS_PER_SECOND;

  // Clamp reported positionSeconds to effectiveDurationSeconds when duration is known
  const normalizedPositionSeconds =
    effectiveDurationSeconds > 0 ? Math.min(positionSeconds, effectiveDurationSeconds) : positionSeconds;
  const incomingPositionTicks = Math.round(normalizedPositionSeconds * PLAYBACK_TICKS_PER_SECOND);
  const reachedEnd =
    event === "ended" || hasReachedWatchedThreshold(normalizedPositionSeconds, effectiveDurationSeconds);

  const isRewatchActiveEvent = event === "timeupdate" || event === "pause" || event === "seek";
  const isMeaningfulRewatch =
    Boolean(existing?.played) &&
    parsed.data.played === undefined &&
    isRewatchActiveEvent &&
    !reachedEnd &&
    normalizedPositionSeconds >= PLAYBACK_RESUME_MIN_SECONDS;

  // Sticky `played`: protect startup noise (< PLAYBACK_RESUME_MIN_SECONDS) and non-active
  // close events, while letting an active rewatch at a meaningful position resume tracking.
  const played =
    parsed.data.played !== undefined
      ? parsed.data.played
      : isMeaningfulRewatch
        ? false
        : Boolean(existing?.played || reachedEnd);

  const floorSeconds = computeResumeFloorSeconds(effectiveDurationSeconds);
  const existingPosTicks = existing?.positionTicks ?? 0;
  let storedPositionTicks: number;

  if (played) {
    storedPositionTicks = 0;
  } else if (isMeaningfulRewatch) {
    storedPositionTicks = incomingPositionTicks;
  } else if (
    parsed.data.played === undefined &&
    event !== "seek" &&
    normalizedPositionSeconds < floorSeconds &&
    existingPosTicks > incomingPositionTicks
  ) {
    // Protect an existing meaningful resume point from startup `positionSeconds: 0` or sub-floor
    // `timeupdate` / `pause` / `close` events before initial resume seek settles.
    storedPositionTicks = existingPosTicks;
  } else if (normalizedPositionSeconds < floorSeconds && parsed.data.played === undefined) {
    // Do not pollute Continue Watching with accidental <15s opens or explicit seek-to-0 restarts
    storedPositionTicks = 0;
  } else {
    storedPositionTicks = incomingPositionTicks;
  }

  const nextPlayCount =
    played && !existing?.played ? (existing?.playCount ?? 0) + 1 : (existing?.playCount ?? (played ? 1 : 0));
  const nowIso = new Date().toISOString();

  if (signal?.aborted) {
    return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
  }
  await repo.upsertPlaybackProgress({
    accountId,
    tmdbId,
    mediaType,
    seasonNumber: normSeason,
    episodeNumber: normEpisode,
    positionTicks: storedPositionTicks,
    durationTicks: effectiveDurationTicks,
    played,
    playCount: nextPlayCount,
    lastPlayedAt: nowIso,
  });

  const metrics = computeProgressMetrics(played, storedPositionTicks, effectiveDurationTicks);

  return NextResponse.json(
    {
      ok: true,
      played,
      positionTicks: storedPositionTicks,
      durationTicks: effectiveDurationTicks,
      ...metrics,
    },
    { headers: NO_STORE },
  );
}
