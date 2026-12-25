import { canEditCueMemory, CUE_READ_ONLY } from "../../../../lib/cue/memory-scope";
import { loadCueWorkspace, legacyMemoryRecords } from "../../../../lib/cue/cue-workspace";
import { curationNotes } from "../../../../lib/cue/workspace-memory";
import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  BrainDocMutationError,
  CueBrainDocIdSchema,
  isCueBrainDocId,
  legacyBrainDocs,
  resetCueBrainDoc,
  saveCueBrainDoc,
} from "../../../../lib/cue/brain-files";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  ensureDemoSeeded,
  getCurrentAccountId,
  getWorkflowRepository,
} from "../../../../lib/workflow-runtime";

const SaveBrainDocSchema = z.object({
  docId: CueBrainDocIdSchema,
  content: z.string().max(6000),
});

export async function GET() {
  await connection();
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();
  if (!isDemoMode() && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }
  const files = await loadCueWorkspace(repo, accountId);
  const docs = legacyBrainDocs(files);
  const memories = legacyMemoryRecords(files, accountId);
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
  if (!parsed.success || parsed.data.docId === "tools") {
    return NextResponse.json({ error: "档案内容无效（最多 4000 字）" }, { status: 400 });
  }
  const maxAllowed = parsed.data.docId === "soul" ? 4000 : 6000;
  if (parsed.data.content.length > maxAllowed) {
    return NextResponse.json({ error: `档案内容无效（最多 ${maxAllowed} 字）` }, { status: 400 });
  }
  const repo = getWorkflowRepository();
  if (!await canEditCueMemory(repo, accountId)) return NextResponse.json({ error: CUE_READ_ONLY }, { status: 403 });
  try {
    const doc = await saveCueBrainDoc(repo, accountId, parsed.data.docId, parsed.data.content);
    return NextResponse.json({ ok: true, doc, ...(doc.id === "proactive" ? { notes: curationNotes(doc.content) } : {}) }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof BrainDocMutationError) {
      const status = err.reason === "stale_token" || err.reason === "locked" ? 409 : 400;
      return NextResponse.json({ error: err.reason }, { status });
    }
    throw err;
  }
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
  if (!isCueBrainDocId(docId) || docId === "tools") {
    return NextResponse.json({ error: "缺少有效的档案标识" }, { status: 400 });
  }
  const repo = getWorkflowRepository();
  if (!await canEditCueMemory(repo, accountId)) return NextResponse.json({ error: CUE_READ_ONLY }, { status: 403 });
  try {
    const doc = await resetCueBrainDoc(repo, accountId, docId);
    return NextResponse.json({ ok: true, doc, ...(doc.id === "proactive" ? { notes: curationNotes(doc.content) } : {}) }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof BrainDocMutationError) {
      const status = err.reason === "stale_token" || err.reason === "locked" ? 409 : 400;
      return NextResponse.json({ error: err.reason }, { status });
    }
    throw err;
  }
}
