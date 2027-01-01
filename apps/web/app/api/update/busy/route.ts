import { connection } from "next/server";
import { hasActiveWorkflowRuns, inHoldGrace } from "../../../../lib/has-active-workflow-runs";
import { inFlightCount, updateHoldStartedAt } from "../../../../lib/update-hold";
import { isUpdaterToken } from "../../../../lib/updater-client";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

const lastLog = new Map<string, number>();

function busyResponse(reason: "inFlight" | "activeRun" | "holdGrace" | "probeFailed") {
  const now = Date.now();
  if (now - (lastLog.get(reason) ?? -Infinity) >= 30_000) {
    lastLog.set(reason, now);
    console.info(`[update] busy: ${reason}`);
  }
  // A failed read is inconclusive. Even clients that ignore the status must not swap.
  return Response.json({ busy: true }, { status: reason === "probeFailed" ? 503 : 200 });
}

/** Asked by the updater before it swaps: is any account's run still queued or running?
 *  While the update hold is on, only running runs count (see hasActiveWorkflowRuns). */
export async function GET(request: Request) {
  await connection();
  if (!(await isUpdaterToken(request.headers.get("authorization")))) {
    return new Response(null, { status: 401 });
  }
  const now = Date.now();
  // A worker tick or patrol still running in this process may be between its hold check
  // and the write it guards: wait for it.
  if (inFlightCount() > 0) return busyResponse("inFlight");
  const hold = { holdStartedAt: updateHoldStartedAt(now), now };
  try {
    if (await hasActiveWorkflowRuns(getWorkflowRepository(), hold)) {
      return busyResponse(inHoldGrace(hold) ? "holdGrace" : "activeRun");
    }
  } catch (error) {
    // A locked/changing Sync partition cannot admit work. All local executions
    // (including ones started before the lock) remain counted until they settle.
    // Next may load CinemaError from a different bundle than the worker.
    const unavailable = error instanceof Error && error.name === "CinemaError" && "code" in error &&
      (error.code === "recheck" || error.code === "partition_changed");
    if (!unavailable || process.env.MEDIA_TRACK_INPROCESS_WORKER === "0") return busyResponse("probeFailed");
  }
  return inFlightCount() > 0 ? busyResponse("inFlight") : Response.json({ busy: false });
}
