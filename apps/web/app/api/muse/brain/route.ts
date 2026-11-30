import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  MAX_MUSE_BRAIN_DOC_CHARS,
  MuseBrainDocIdSchema,
  isMuseBrainDocId,
  loadMuseBrainDocs,
  resetMuseBrainDoc,
  saveMuseBrainDoc,
} from "../../../../lib/muse/brain-files";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  ensureDemoSeeded,
  getCurrentAccountId,
  getWorkflowRepository,
} from "../../../../lib/workflow-runtime";

const SaveBrainDocSchema = z.object({
  docId: MuseBrainDocIdSchema,
  content: z.string().max(MAX_MUSE_BRAIN_DOC_CHARS),
});

export async function GET() {
  await connection();
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();
  if (!isDemoMode() && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }
  const [docs, memories] = await Promise.all([
    loadMuseBrainDocs(repo, accountId),
    accountId && accountId !== "acct_unauthenticated" && repo.listUserMemories
      ? repo.listUserMemories(accountId)
      : Promise.resolve([]),
  ]);
  return NextResponse.json({ docs, memories }, { headers: { "Cache-Control": "no-store" } });
}

export async function PUT(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "请求必须使用 JSON 格式" }, { status: 415 });
  }
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403 });
  }
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }
  const raw = await request.json().catch(() => null);
  const parsed = SaveBrainDocSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: "档案内容无效（最多 4000 字）" }, { status: 400 });
  }
  const repo = getWorkflowRepository();
  const doc = await saveMuseBrainDoc(repo, accountId, parsed.data.docId, parsed.data.content);
  return NextResponse.json({ ok: true, doc }, { headers: { "Cache-Control": "no-store" } });
}

export async function DELETE(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403 });
  }
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }
  const docId = (request.nextUrl.searchParams.get("doc") ?? "").trim();
  if (!isMuseBrainDocId(docId)) {
    return NextResponse.json({ error: "缺少有效的档案标识" }, { status: 400 });
  }
  const repo = getWorkflowRepository();
  const doc = await resetMuseBrainDoc(repo, accountId, docId);
  return NextResponse.json({ ok: true, doc }, { headers: { "Cache-Control": "no-store" } });
}
