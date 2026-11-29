import { headers } from "next/headers";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  createVirtualEmbyPlaybackToken,
  ensureVirtualEmbyToken,
  isVirtualEmbyEnabled,
  type MediaType,
} from "@media-track/workflow";
import { isDemoMode } from "../../../../lib/demo-mode";
import { getDetailView, type DetailView } from "../../../../lib/title-hub";
import {
  getCurrentAccountId,
  getWorkflowRepository,
  isRemoteRequest,
  resolveGlobalWorkspace,
} from "../../../../lib/workflow-runtime";

export interface EpisodePlaybackInfo {
  seasonNumber: number;
  episodeNumber: number;
  positionTicks: number;
  durationTicks: number;
  played: boolean;
  progressPercent: number;
  remainingMinutes: number;
}

export interface MediaSheetResponse {
  view: DetailView;
  playbackTokens: Record<string, string>;
  subtitleCount: number;
  progressByEpisode: Record<string, EpisodePlaybackInfo>;
  isDemo: boolean;
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ tmdbId: string }> },
) {
  await connection();
  const { tmdbId: rawId } = await context.params;
  const tmdbId = Number(rawId);
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    return NextResponse.json({ error: "invalid tmdbId" }, { status: 400 });
  }

  const w = request.nextUrl.searchParams.get("w") ?? undefined;
  const tRaw = request.nextUrl.searchParams.get("t");
  const typeHint: MediaType | undefined =
    tRaw === "movie" || tRaw === "tv" || tRaw === "anime" ? tRaw : undefined;

  const workspace = await resolveGlobalWorkspace(w);
  const allowProxyStreams = !isRemoteRequest(await headers());
  const view = await getDetailView(tmdbId, workspace.connectedStorageId ?? undefined, typeHint, {
    allowProxyStreams,
  });

  if (!view) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const repo = getWorkflowRepository();
  const demo = isDemoMode();
  const accountId = await getCurrentAccountId();
  const playbackTokens: Record<string, string> = {};

  if (!demo && accountId && accountId !== "acct_unauthenticated" && (await isVirtualEmbyEnabled(repo))) {
    const masterToken = await ensureVirtualEmbyToken(repo, accountId);
    const mint = (itemId?: string) => {
      if (!itemId || playbackTokens[itemId]) return;
      playbackTokens[itemId] = createVirtualEmbyPlaybackToken({ masterToken, accountId, itemId });
    };
    if (view.kind === "movie") {
      mint(view.embyItemId);
    } else {
      for (const s of view.seasons) {
        for (const ep of s.episodes) {
          mint(ep.embyItemId);
        }
      }
    }
  }

  const mediaType: MediaType = view.kind === "movie" ? "movie" : (view.mediaType ?? "tv");
  const progressRows =
    accountId && accountId !== "acct_unauthenticated" && repo.listPlaybackProgress
      ? await repo.listPlaybackProgress(accountId, { tmdbId, mediaType })
      : [];

  const progressByEpisode: Record<string, EpisodePlaybackInfo> = {};
  for (const row of progressRows) {
    const percent =
      row.played
        ? 100
        : row.durationTicks > 0
          ? Math.min(99, Math.max(0, Math.round((row.positionTicks / row.durationTicks) * 100)))
          : 0;
    const remainingMinutes =
      !row.played && row.durationTicks > row.positionTicks
        ? Math.max(1, Math.round((row.durationTicks - row.positionTicks) / 600_000_000))
        : 0;
    progressByEpisode[`${row.seasonNumber}:${row.episodeNumber}`] = {
      seasonNumber: row.seasonNumber,
      episodeNumber: row.episodeNumber,
      positionTicks: row.positionTicks,
      durationTicks: row.durationTicks,
      played: row.played,
      progressPercent: percent,
      remainingMinutes,
    };
  }

  const subtitles =
    accountId && accountId !== "acct_unauthenticated" && repo.listLocalSubtitles
      ? await repo.listLocalSubtitles({ accountId, tmdbId, mediaType })
      : [];

  return NextResponse.json<MediaSheetResponse>({
    view,
    playbackTokens,
    subtitleCount: subtitles.length,
    progressByEpisode,
    isDemo: demo,
  });
}
