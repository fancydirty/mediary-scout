import { headers } from "next/headers";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  PLAYBACK_TICKS_PER_SECOND,
  createVirtualEmbyPlaybackToken,
  ensureVirtualEmbyToken,
  isMeaningfulResumePosition,
  isVirtualEmbyEnabled,
  normalizeSubtitleScopeKey,
  parseSubtitleDefaultsMap,
  subtitleDefaultsSettingKey,
  type LocalSubtitle,
  type MediaType,
} from "@media-track/workflow";
import { isDemoMode } from "../../../../lib/demo-mode";
import { getDetailView, type DetailView } from "../../../../lib/library-catalog";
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

export interface MediaSheetSubtitle {
  id: string;
  displayTitle: string;
  language: string;
  ext: string;
  seasonNumber: number;
  episodeCode: string;
  isDefault: boolean;
}

export interface MediaSheetResponse {
  view: DetailView;
  playbackTokens: Record<string, string>;
  subtitleCount: number;
  subtitles: MediaSheetSubtitle[];
  progressByEpisode: Record<string, EpisodePlaybackInfo>;
  isDemo: boolean;
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ tmdbId: string }> },
) {
  await connection();
  const demo = isDemoMode();
  const accountId = await getCurrentAccountId();
  if (!demo && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }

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
    const posSec = row.positionTicks / PLAYBACK_TICKS_PER_SECOND;
    const durSec = row.durationTicks / PLAYBACK_TICKS_PER_SECOND;
    const hasResume = !row.played && isMeaningfulResumePosition(posSec, durSec);
    let percent = 0;
    if (row.played) {
      percent = 100;
    } else if (hasResume && row.durationTicks > 0) {
      percent = Math.min(99, Math.max(1, Math.round((row.positionTicks / row.durationTicks) * 100)));
    }
    const remainingMinutes =
      hasResume && row.durationTicks > row.positionTicks
        ? Math.max(1, Math.round((row.durationTicks - row.positionTicks) / (PLAYBACK_TICKS_PER_SECOND * 60)))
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

  const savedDefaults =
    accountId && accountId !== "acct_unauthenticated" && typeof repo.getAccountSetting === "function"
      ? parseSubtitleDefaultsMap(
          await repo.getAccountSetting(accountId, subtitleDefaultsSettingKey(mediaType, tmdbId)),
        )
      : {};

  const formattedSubtitles = formatSheetSubtitles(subtitles, savedDefaults);

  return NextResponse.json<MediaSheetResponse>(
    {
      view,
      playbackTokens,
      subtitleCount: formattedSubtitles.length,
      subtitles: formattedSubtitles,
      progressByEpisode,
      isDemo: demo,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

function formatSheetSubtitles(
  subtitles: readonly LocalSubtitle[],
  savedDefaults: Record<string, string> = {},
): MediaSheetSubtitle[] {
  // Compute deduplicated `#1/#2` labels and `isDefault` strictly PER EPISODE scope
  // (`seasonNumber:normalizedEpisodeCode`) so E01 / S01E01 share one scope and never drift!
  const totalsByScope = new Map<string, Map<string, number>>();
  const defaultIdByScope = new Map<string, string>();
  const idsByScope = new Map<string, Set<string>>();
  const textByScope = new Map<string, LocalSubtitle[]>();

  const baseLabels = subtitles.map((sub) => {
    const extUpper = sub.ext.toUpperCase();
    const forcedSuffix = sub.isForced ? " · 强制" : "";
    const title = sub.title?.trim() || sub.fileName || "外挂字幕";
    return `${title}${forcedSuffix} (${extUpper})`;
  });

  subtitles.forEach((sub, idx) => {
    const scopeKey = normalizeSubtitleScopeKey(sub.seasonNumber, sub.episodeCode);
    const baseLabel = baseLabels[idx]!;
    let map = totalsByScope.get(scopeKey);
    if (!map) {
      map = new Map<string, number>();
      totalsByScope.set(scopeKey, map);
    }
    map.set(baseLabel, (map.get(baseLabel) ?? 0) + 1);
    let scopeIds = idsByScope.get(scopeKey);
    if (!scopeIds) {
      scopeIds = new Set<string>();
      idsByScope.set(scopeKey, scopeIds);
    }
    scopeIds.add(sub.id);
    if (sub.ext !== "sup") {
      const list = textByScope.get(scopeKey) ?? [];
      list.push(sub);
      textByScope.set(scopeKey, list);
    }
  });

  for (const [scopeKey, scopeIds] of idsByScope) {
    const savedId = savedDefaults[scopeKey];
    if (savedId && scopeIds.has(savedId)) {
      defaultIdByScope.set(scopeKey, savedId);
      continue;
    }
    const textList = textByScope.get(scopeKey) ?? [];
    const pick =
      textList.find((s) => s.language === "chi" || s.language === "zho" || s.language === "zh") ??
      (textList.length === 1 ? textList[0] : undefined);
    if (pick) defaultIdByScope.set(scopeKey, pick.id);
  }

  const seenByScope = new Map<string, Map<string, number>>();
  return subtitles.map((sub, idx) => {
    const scopeKey = normalizeSubtitleScopeKey(sub.seasonNumber, sub.episodeCode);
    const baseLabel = baseLabels[idx]!;
    let seen = seenByScope.get(scopeKey);
    if (!seen) {
      seen = new Map<string, number>();
      seenByScope.set(scopeKey, seen);
    }
    const count = (seen.get(baseLabel) ?? 0) + 1;
    seen.set(baseLabel, count);
    const total = totalsByScope.get(scopeKey)?.get(baseLabel) ?? 1;
    const displayTitle = total > 1 ? `${baseLabel} #${count}` : baseLabel;
    return {
      id: sub.id,
      displayTitle,
      language: sub.language,
      ext: sub.ext,
      seasonNumber: sub.seasonNumber,
      episodeCode: sub.episodeCode,
      isDefault: defaultIdByScope.get(scopeKey) === sub.id,
    };
  });
}
