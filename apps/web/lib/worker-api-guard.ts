import { NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "./demo-mode";
import { isSameOriginMutation } from "./request-origin";

export function workerApiGuard(request: NextRequest): NextResponse | null {
  if (isDemoMode()) {
    return NextResponse.json({ error: "demo mode is read-only" }, { status: 403 });
  }

  const secret = process.env.MEDIA_TRACK_WORKER_SECRET?.trim();
  if (!secret || request.headers.get("x-media-track-worker-secret") !== secret) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // CLI cron has no browser metadata. Reject foreign browser requests even on GET.
  if (["origin", "referer", "sec-fetch-site"].some(key => request.headers.has(key)) && !isSameOriginMutation(request)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  return null;
}
