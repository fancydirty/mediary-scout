import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getCinemaLibraryData } from "../../../../lib/cinema-library";
import { isDemoMode } from "../../../../lib/demo-mode";
import { readCueAutoRecommendations } from "../../../../lib/feed/cue-auto-recommendations";
import {
  CUE_FEED_EDITION_SETTING_KEY,
  isEditionRefreshExhausted,
  loadOrGenerateCueEdition,
  parseStoredCueEdition,
  recordCueEditionFeedback,
  resolveEditionLiveStatus,
} from "../../../../lib/feed/edition";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  ensureDemoSeeded,
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getWorkflowRepository,
} from "../../../../lib/workflow-runtime";

const EditionPostRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("refresh"),
    storageId: z.string().trim().max(120).optional(),
    currentKeys: z.array(z.string().trim().max(64)).max(32).optional(),
  }),
  z.object({
    action: z.literal("feedback"),
    tmdbId: z.number().int().positive(),
    mediaType: z.enum(["movie", "tv", "anime"]),
    title: z.string().trim().min(1).max(160),
    sentiment: z.enum(["like", "dislike"]),
  }),
]);

function mediaNamespaceKey(mediaType: string, tmdbId: number): string {
  return `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

function editionSnapshot(lib: Awaited<ReturnType<typeof getCinemaLibraryData>>) {
  return { trackedStates: lib.rawTrackedStates, progressRows: lib.rawProgressRows, libraryEntries: lib.posterEntries };
}

/** 设置 → 自动选片推荐 is off: no library read, no model call, nothing to show. */
const switchedOff = () =>
  NextResponse.json({ ok: true, enabled: false, edition: null }, { headers: { "Cache-Control": "no-store" } });

export async function GET(request: NextRequest) {
  await connection();
  const demo = isDemoMode();
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();

  if (!demo && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ ok: false, error: "请先登录" }, { status: 401 });
  }
  // Switched off in 设置: never read the library or call a model.
  if (!demo && !(await readCueAutoRecommendations(repo, accountId))) return switchedOff();

  const storageId = request.nextUrl.searchParams.get("w")?.trim() || undefined;
  const scope = await getActiveWorkspaceScope(storageId);
  const [initial, activeRuns] = await Promise.all([
    getCinemaLibraryData(storageId),
    accountId && accountId !== "acct_unauthenticated"
      ? repo.listActiveWorkflowRuns(scope).catch(() => [])
      : Promise.resolve([]),
  ]);

  let lib = initial;
  const activeRunKeys = new Set<string>();
  for (const r of activeRuns) {
    activeRunKeys.add(mediaNamespaceKey(r.title.type, r.title.tmdbId));
  }
  for (const ip of lib.inProgress) {
    activeRunKeys.add(mediaNamespaceKey(ip.type, ip.tmdbId));
  }

  const stored = await loadOrGenerateCueEdition({
    repo,
    accountId,
    ...editionSnapshot(lib),
    reloadFreshSnapshot: async () => {
      lib = await getCinemaLibraryData(storageId);
      return editionSnapshot(lib);
    },
    notifications: lib.rawNotifications,
    forceRefresh: false,
  });
  // Switched off while this request was generating: show nothing.
  if (!demo && !(await readCueAutoRecommendations(repo, accountId))) return switchedOff();

  const edition = resolveEditionLiveStatus(stored, lib.posterEntries, activeRunKeys);
  return NextResponse.json(
    { ok: true, edition, source: edition.source ?? "llm" },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ ok: false, error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ ok: false, error: "请求必须使用 JSON 格式" }, { status: 415 });
  }
  if (isDemoMode()) {
    return NextResponse.json({ ok: false, error: "演示站只读" }, { status: 403 });
  }

  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ ok: false, error: "请先登录" }, { status: 401 });
  }

  const rawBody = await request.json().catch(() => null);
  const parsed = EditionPostRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "请求参数校验未通过" }, { status: 400 });
  }

  const repo = getWorkflowRepository();
  // Picks feedback and 「换一期」 both belong to the switched-off picks.
  if (!(await readCueAutoRecommendations(repo, accountId))) return switchedOff();

  if (parsed.data.action === "feedback") {
    const feedback = await recordCueEditionFeedback({
      repo,
      accountId,
      tmdbId: parsed.data.tmdbId,
      mediaType: parsed.data.mediaType,
      title: parsed.data.title,
      sentiment: parsed.data.sentiment,
    });
    return NextResponse.json(
      { ok: true, ...feedback },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  const storageId = parsed.data.storageId;
  const scope = await getActiveWorkspaceScope(storageId);
  const [initial, activeRuns, rawPriorCached] = await Promise.all([
    getCinemaLibraryData(storageId),
    repo.listActiveWorkflowRuns(scope).catch(() => []),
    repo.getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY).catch(() => null),
  ]);
  const priorCached = parseStoredCueEdition(rawPriorCached);

  let lib = initial;
  const activeRunKeys = new Set<string>();
  for (const r of activeRuns) {
    activeRunKeys.add(mediaNamespaceKey(r.title.type, r.title.tmdbId));
  }
  for (const ip of lib.inProgress) {
    activeRunKeys.add(mediaNamespaceKey(ip.type, ip.tmdbId));
  }

  const refreshed = await loadOrGenerateCueEdition({
    repo,
    accountId,
    ...editionSnapshot(lib),
    reloadFreshSnapshot: async () => {
      lib = await getCinemaLibraryData(storageId);
      return editionSnapshot(lib);
    },
    notifications: lib.rawNotifications,
    forceRefresh: true,
    currentKeys: parsed.data.currentKeys,
  });
  if (!(await readCueAutoRecommendations(repo, accountId))) return switchedOff();

  const exhausted = isEditionRefreshExhausted({
    nextUnits: refreshed.units,
    priorUnits: priorCached?.units,
    currentKeys: parsed.data.currentKeys,
  });

  const edition = resolveEditionLiveStatus(refreshed, lib.posterEntries, activeRunKeys);
  const source = edition.source ?? "llm";
  return NextResponse.json(
    { ok: true, edition, exhausted, source },
    { headers: { "Cache-Control": "no-store" } },
  );
}
