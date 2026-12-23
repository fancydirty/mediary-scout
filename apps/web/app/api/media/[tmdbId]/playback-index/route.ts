import { managedFor, mediaDenial } from "../../../../../lib/sync/v2-access";
import { after, connection, NextResponse, type NextRequest } from "next/server";
import { isSameOriginMutation } from "../../../../../lib/subtitle-api-auth";
import { canManageCinema } from "../../../../../lib/sync/access";
import { isDemoMode } from "../../../../../lib/demo-mode";
import { getCurrentAccountId, getWorkflowRepository } from "../../../../../lib/workflow-runtime";
import {
  getVirtualEmbyBackfillStatus,
  startVirtualEmbyBackfill,
} from "../../../../../lib/virtual-emby-backfill-runner";

export async function POST(request: NextRequest, context: { params: Promise<{ tmdbId: string }> }) {
  await connection();
  if (isDemoMode()) {
    return NextResponse.json(
      { error: "演示模式不支持此操作" },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  const repo = getWorkflowRepository();
  const denial = await mediaDenial(repo);
  if (denial) return denial;
  const signal = managedFor(repo)?.signal;
  if (!isSameOriginMutation(request) || !await canManageCinema(accountId)) {
    return NextResponse.json({ error: "请在影院主机上操作。" }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  if (signal?.aborted) {
    return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
  }
  const { tmdbId: raw } = await context.params;
  if (!/^\d+$/.test(raw)) {
    return NextResponse.json({ error: "invalid tmdbId" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const tmdbId = Number(raw);
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) {
    return NextResponse.json({ error: "invalid tmdbId" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const body: unknown = await request.json().catch(() => null);
  const mediaType = body && typeof body === "object" ? (body as { mediaType?: unknown }).mediaType : null;
  if (mediaType !== "movie" && mediaType !== "tv" && mediaType !== "anime") {
    return NextResponse.json(
      { error: "invalid mediaType" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  const current = await getVirtualEmbyBackfillStatus(accountId);
  if (signal?.aborted) {
    return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
  }
  if (current.status === "running") {
    return NextResponse.json(
      { error: "已有校准任务在进行中。", snapshot: current },
      { status: 409, headers: { "Cache-Control": "no-store" } },
    );
  }
  const snapshot = await startVirtualEmbyBackfill(accountId, {
    scope: { tmdbId, mediaType },
    schedule: (task) => {
      try {
        after(() => task);
      } catch {
        void task;
      }
    },
  });
  return NextResponse.json({ snapshot }, { status: 202, headers: { "Cache-Control": "no-store" } });
}

export async function GET(_request: NextRequest) {
  await connection();
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  const repo = getWorkflowRepository();
  const denial = await mediaDenial(repo);
  if (denial) return denial;
  const signal = managedFor(repo)?.signal;
  const snapshot = await getVirtualEmbyBackfillStatus(accountId);
  if (signal?.aborted) {
    return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
  }
  return NextResponse.json({ snapshot }, { headers: { "Cache-Control": "no-store" } });
}
