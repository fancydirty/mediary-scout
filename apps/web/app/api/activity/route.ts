import { connection, NextResponse, type NextRequest } from "next/server";
import { isRemoteRequest } from "../../../lib/request-boundary";
import { allowsTailnetMedia } from "../../../lib/tailnet-media";
import { shellSummary } from "../../../lib/sync/shell-summary";
import { CinemaError, managedFor } from "../../../lib/sync/v2-access";
import { mergeViewerActivity, readViewerActivity } from "../../../lib/sync/viewer-activity";
import { getActivityView } from "../../../lib/activity-view";
import { getVirtualEmbyCatalogCache } from "../../../lib/virtual-emby-proxy";
import { ensureDemoSeeded, getWorkflowRepository, resolveGlobalWorkspace } from "../../../lib/workflow-runtime";

/**
 * Live activity feed for the /activity page: the queue+running set + recent
 * completed runs, optionally scoped to the selected drive via `?w`.
 */
export async function GET(request: NextRequest) {
  // Request-time only: keep this out of build-time prerender (it reads the DB).
  await connection();
  const repository = getWorkflowRepository();
  await ensureDemoSeeded(repository);
  const requested = request.nextUrl.searchParams.get("w") || undefined;
  const base = await resolveGlobalWorkspace(undefined);
  try {
    const cinemaDevices = await shellSummary(repository, base.accountId);
    const reply = (view: { active: unknown[]; recentCompleted: unknown[]; catalogRevision?: number }) => NextResponse.json({ ...view, cinemaDevices },
      { headers: { "Cache-Control": "private, no-store" } });
    if (cinemaDevices?.access.view === "locked") return reply({ active: [], recentCompleted: [] });
    if ((await managedFor(repository)?.decision())?.access.view === "locked") {
      return reply({ active: [], recentCompleted: [] });
    }
    const { accountId, connectedStorageId } = requested ? await resolveGlobalWorkspace(requested) : base;
    if (requested && requested !== connectedStorageId) return reply({ active: [], recentCompleted: [] });
    const allowProxyStreams = !isRemoteRequest(request.headers) || allowsTailnetMedia(request.headers);
    const [local, viewer] = await Promise.all([
      getActivityView({ repository, accountId, connectedStorageId, allowProxyStreams }),
      readViewerActivity(repository, accountId, connectedStorageId, false, allowProxyStreams),
    ]);
    const catalogRevision = getVirtualEmbyCatalogCache().currentVersion(accountId);
    return reply({ ...mergeViewerActivity(local, viewer), catalogRevision });
  } catch (error) {
    if (error instanceof CinemaError) {
      return NextResponse.json(
        { active: [], recentCompleted: [], cinemaDevices: null, error: error.code },
        { status: error.status, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    throw error;
  }
}
