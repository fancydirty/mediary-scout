import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getCinemaLibraryData } from "../../../../lib/cinema-library";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  CollectionItemV3Schema,
  VALID_COLLECTION_SLUG_RE,
  deleteCollection,
  listCollections,
  resolveCollectionLiveStatus,
  upsertCollection,
} from "../../../../lib/feed/collections";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  ensureDemoSeeded,
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getWorkflowRepository,
} from "../../../../lib/workflow-runtime";

const UpsertCollectionRequestSchema = z.object({
  slug: z.string().trim().max(64).optional(),
  title: z.string().trim().min(1, "请填写片单标题").max(60, "片单标题最多 60 字"),
  description: z.string().trim().max(300, "片单导语最多 300 字").optional(),
  items: z
    .array(CollectionItemV3Schema)
    .min(1, "片单至少需要 1 部影视作品")
    .max(24, "单张片单最多支持 24 部作品"),
  pinned: z.boolean().optional(),
  storageId: z.string().trim().max(120).optional(),
});

function mediaNamespaceKey(mediaType: string, tmdbId: number): string {
  return `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

async function buildActiveRunKeySet(
  accountId: string,
  storageId: string | undefined,
  inProgress: ReadonlyArray<{ type: string; tmdbId: number }>,
): Promise<Set<string>> {
  const repo = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  const runs = await repo.listActiveWorkflowRuns(scope).catch(() => []);
  const keys = new Set<string>();
  for (const r of runs) {
    keys.add(mediaNamespaceKey(r.title.type, r.title.tmdbId));
  }
  for (const ip of inProgress) {
    keys.add(mediaNamespaceKey(ip.type, ip.tmdbId));
  }
  return keys;
}

export async function GET(request: NextRequest) {
  await connection();
  const demo = isDemoMode();
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();

  if (!demo && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ ok: false, error: "请先登录" }, { status: 401 });
  }

  const storageId = request.nextUrl.searchParams.get("w")?.trim() || undefined;
  const [stored, lib] = await Promise.all([
    listCollections(repo, accountId),
    getCinemaLibraryData(storageId),
  ]);
  const activeKeys = await buildActiveRunKeySet(accountId, storageId, lib.inProgress);
  const collections = resolveCollectionLiveStatus(stored, lib.posterEntries, activeKeys);

  return NextResponse.json(
    { ok: true, collections },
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
  const parsed = UpsertCollectionRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message ?? "片单参数校验未通过";
    return NextResponse.json({ ok: false, error: firstIssue }, { status: 400 });
  }

  if (parsed.data.slug && !VALID_COLLECTION_SLUG_RE.test(parsed.data.slug)) {
    return NextResponse.json({ ok: false, error: "片单标识格式无效" }, { status: 400 });
  }

  const repo = getWorkflowRepository();
  try {
    const saved = await upsertCollection(repo, accountId, {
      slug: parsed.data.slug,
      title: parsed.data.title,
      description: parsed.data.description,
      items: parsed.data.items,
      pinned: parsed.data.pinned,
    });
    const lib = await getCinemaLibraryData(parsed.data.storageId);
    const activeKeys = await buildActiveRunKeySet(accountId, parsed.data.storageId, lib.inProgress);
    const [collection] = resolveCollectionLiveStatus([saved], lib.posterEntries, activeKeys);
    return NextResponse.json(
      { ok: true, collection },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "保存片单失败";
    return NextResponse.json({ ok: false, error: message }, { status: 400 });
  }
}

export async function DELETE(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ ok: false, error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  if (isDemoMode()) {
    return NextResponse.json({ ok: false, error: "演示站只读" }, { status: 403 });
  }

  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ ok: false, error: "请先登录" }, { status: 401 });
  }

  const slug = (request.nextUrl.searchParams.get("slug") ?? "").trim();
  if (!slug || !VALID_COLLECTION_SLUG_RE.test(slug)) {
    return NextResponse.json({ ok: false, error: "缺少有效的片单标识" }, { status: 400 });
  }

  const repo = getWorkflowRepository();
  const deleted = await deleteCollection(repo, accountId, slug);
  if (!deleted) {
    return NextResponse.json({ ok: false, error: "未找到该活体片单" }, { status: 404 });
  }

  return NextResponse.json(
    { ok: true, slug },
    { headers: { "Cache-Control": "no-store" } },
  );
}
