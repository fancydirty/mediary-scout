import { connection, NextResponse, type NextRequest } from "next/server";
import { mergeViewerActivity, readViewerActivity } from "../../../lib/sync/viewer-activity";
import { getActivityView } from "../../../lib/activity-view";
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
  const { accountId, connectedStorageId } = await resolveGlobalWorkspace(requested);
  if (requested && requested !== connectedStorageId) return NextResponse.json({ active: [], recentCompleted: [] });
  const [local, viewer] = await Promise.all([
    getActivityView({ repository, accountId, connectedStorageId }),
    readViewerActivity(repository, accountId, connectedStorageId),
  ]);
  return NextResponse.json(mergeViewerActivity(local, viewer));
}
