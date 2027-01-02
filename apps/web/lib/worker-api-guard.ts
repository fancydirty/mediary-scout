import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "./demo-mode";
import { isSameOriginMutation } from "./request-origin";

function secretsMatch(provided: string | null, expected: string): boolean {
  if (!provided) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export function workerApiGuard(request: NextRequest): NextResponse | null {
  if (isDemoMode()) {
    return NextResponse.json({ error: "demo mode is read-only" }, { status: 403 });
  }

  const secret = process.env.MEDIA_TRACK_WORKER_SECRET?.trim();
  if (!secret || !secretsMatch(request.headers.get("x-media-track-worker-secret"), secret)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // CLI cron has no browser metadata. Reject foreign browser requests even on GET.
  if (["origin", "referer", "sec-fetch-site"].some(key => request.headers.has(key)) && !isSameOriginMutation(request)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  return null;
}
