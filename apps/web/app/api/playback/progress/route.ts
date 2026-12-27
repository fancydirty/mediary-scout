import { managedFor, mediaDenial, wakeProgressSync } from "../../../../lib/sync/v2-access";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  DEFAULT_ACCOUNT_ID,
  hasPlaybackResume,
  PLAYBACK_TICKS_PER_SECOND,
  withPlaybackTitle,
  writePlaybackReport,
} from "@media-track/workflow";
import { z } from "zod";
import { verifyAgentApiToken } from "../../../../lib/agent-api/auth";
import { getVirtualEmbyCatalogCache } from "../../../../lib/virtual-emby-proxy";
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
  viewScope: z.string().min(1).max(64).optional(),
});

function computeProgressMetrics(played: boolean, positionTicks: number, durationTicks: number, playCount: number): {
  progressPercent: number;
  remainingMinutes: number;
} {
  const hasResume = hasPlaybackResume({ played, positionTicks, durationTicks, playCount });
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
  const managed = managedFor(repo);
  const signal = managed?.signal;
  const changed = () => NextResponse.json({ error: "partition_changed" }, {
    status: 403, headers: { "Cache-Control": "private, no-store" },
  });
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: "播放进度数据格式无效" }, { status: 400, headers: NO_STORE });
  }
  if (signal?.aborted) return changed();

  const parsed = PlaybackProgressInputSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ error: "播放进度参数无效" }, { status: 400, headers: NO_STORE });
  }
  if (parsed.data.viewScope && parsed.data.viewScope !== managed?.mediaScope) return changed();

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
  // Updates every episode row consistently and retires writers in ONE atomic transaction so
  // concurrent playback reports can never overwrite progress between update and invalidation.
  if (applyToTitle && mediaType !== "movie" && parsed.data.played !== undefined) {
    const targetPlayed = parsed.data.played;
    return withPlaybackTitle(signal ?? repo, { accountId, tmdbId, mediaType }, async () => {
      if (signal?.aborted) return changed();
      const nowIso = new Date().toISOString();
      let targets: Array<{ seasonNumber: number; episodeNumber: number }> = [];
      if (targetPlayed) {
        const states = await repo.listTrackedSeasonStates({ accountId, connectedStorageId: null });
        const matchingStates = states.filter((s) => s.title.tmdbId === tmdbId && s.title.type !== "movie");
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
          targets = [{ seasonNumber: 1, episodeNumber: 1 }];
        }
      }
      if (signal?.aborted) return changed();

      let changedRows = false;
      if (repo.markTitlePlaybackProgress) {
        const marked = await repo.markTitlePlaybackProgress({
          accountId,
          mediaType,
          tmdbId,
          played: targetPlayed,
          ...(targetPlayed ? { targets } : {}),
          now: nowIso,
        });
        changedRows = marked.changed;
      } else {
        const existingRows = repo.listPlaybackProgress
          ? (await repo.listPlaybackProgress(accountId, { tmdbId })).filter((r) => r.mediaType !== "movie")
          : [];
        if (!targetPlayed) {
          for (const row of existingRows) {
            if (signal?.aborted) return changed();
            if (!row.played && row.positionTicks === 0 && !row.lastPlayedAt) continue;
            changedRows = true;
            await repo.upsertPlaybackProgress!({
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
          const existingMap = new Map(existingRows.map((r) => [`${r.seasonNumber}:${r.episodeNumber}`, r]));
          for (const t of targets) {
            if (signal?.aborted) return changed();
            const prev = existingMap.get(`${t.seasonNumber}:${t.episodeNumber}`);
            changedRows = true;
            await repo.upsertPlaybackProgress!({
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
        if (signal?.aborted) return changed();
        await repo.invalidatePlaybackWriters?.({ accountId, mediaType, tmdbId, now: nowIso });
      }
      if (signal?.aborted) return changed();
      if (changedRows) {
        getVirtualEmbyCatalogCache().invalidate(accountId);
        wakeProgressSync(repo, accountId);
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
    });
  }

  const item = {
    accountId, tmdbId, mediaType,
    seasonNumber: mediaType === "movie" ? 1 : seasonNumber,
    episodeNumber: mediaType === "movie" ? 1 : episodeNumber,
  };
  // Legacy clients omitting clientSessionId stay unsessioned (`undefined`); never
  // synthesize a shared User-Agent/"default" session id that would permanently retire peers.
  const session = parsed.data.clientSessionId?.trim() || request.headers.get("x-mediary-session")?.trim().slice(0, 64) || undefined;
  // Legacy watched toggles omit the event or send pause at zero. A player's
  // ordinary `played: false` sample is not an explicit request to clear history.
  const mark = parsed.data.played !== undefined && positionSeconds === 0 && (!event || event === "pause");
  const result = await writePlaybackReport(repo, {
    item, source: "web", session, order: clientTimestampMs, signal, positionSeconds, durationSeconds,
    event: mark ? "mark" : event ?? "timeupdate",
    played: mark || parsed.data.played === true ? parsed.data.played : undefined,
  }).catch((error: unknown) => {
    if (signal?.aborted) return null;
    throw error;
  });
  if (!result || signal?.aborted) return changed();
  const { row, ignored, wake } = result;
  if (!ignored) {
    getVirtualEmbyCatalogCache().invalidate(accountId);
    if (wake) wakeProgressSync(repo, accountId);
  }
  const { played = false, positionTicks = 0, durationTicks = 0, playCount = 0, lastPlayedAt = null } = row ?? {};
  return NextResponse.json({
    ok: true,
    ...(ignored ? { ignored } : {}),
    tmdbId, mediaType, seasonNumber: item.seasonNumber, episodeNumber: item.episodeNumber,
    clientSessionId: parsed.data.clientSessionId, clientTimestampMs,
    played, playCount, lastPlayedAt, positionTicks, durationTicks,
    ...computeProgressMetrics(played, positionTicks, durationTicks, playCount),
  }, { headers: NO_STORE });
}
