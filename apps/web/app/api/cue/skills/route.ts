import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  CueSkillSlugSchema,
  MAX_CUE_SKILL_CHARS,
  isCueSkillSlug,
  loadCueSkills,
  resetCueSkill,
  saveCueSkillFromUser,
  setCueSkillLock,
} from "../../../../lib/cue/cue-skills";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  UnauthenticatedAccountError,
  ensureDemoSeeded,
  getCurrentAccountId,
  getWorkflowRepository,
  requireAuthenticatedAccountId,
} from "../../../../lib/workflow-runtime";

const NO_STORE = { "Cache-Control": "no-store" } as const;

const UpdateSkillSchema = z
  .object({
    slug: CueSkillSlugSchema,
    content: z.string().max(MAX_CUE_SKILL_CHARS).optional(),
    locked: z.boolean().optional(),
  })
  .refine((data) => data.content !== undefined || data.locked !== undefined, {
    message: "请提供需要更新的手艺书内容或锁定状态",
  });

async function requireRequestAccountId(): Promise<string | NextResponse> {
  try {
    const accountId = await requireAuthenticatedAccountId();
    if (!accountId || accountId === "acct_unauthenticated") {
      return NextResponse.json({ error: "请先登录" }, { status: 401, headers: NO_STORE });
    }
    return accountId;
  } catch (err) {
    if (err instanceof UnauthenticatedAccountError) {
      return NextResponse.json({ error: "请先登录" }, { status: 401, headers: NO_STORE });
    }
    const fallback = await getCurrentAccountId();
    if (!fallback || fallback === "acct_unauthenticated") {
      return NextResponse.json({ error: "请先登录" }, { status: 401, headers: NO_STORE });
    }
    return fallback;
  }
}

export async function GET() {
  await connection();
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  if (isDemoMode()) {
    const skills = await loadCueSkills(repo, "acct_unauthenticated");
    return NextResponse.json({ skills }, { headers: NO_STORE });
  }
  const auth = await requireRequestAccountId();
  if (auth instanceof NextResponse) return auth;
  const skills = await loadCueSkills(repo, auth);
  return NextResponse.json({ skills }, { headers: NO_STORE });
}

export async function PUT(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403, headers: NO_STORE });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "请求必须使用 JSON 格式" }, { status: 415, headers: NO_STORE });
  }
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403, headers: NO_STORE });
  }
  const auth = await requireRequestAccountId();
  if (auth instanceof NextResponse) return auth;

  const raw = await request.json().catch(() => null);
  const parsed = UpdateSkillSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: `手艺书参数无效（最多 ${MAX_CUE_SKILL_CHARS} 字）` },
      { status: 400, headers: NO_STORE },
    );
  }

  const repo = getWorkflowRepository();
  const { slug, content, locked } = parsed.data;

  // Handle unlock-then-edit or edit-then-lock cleanly:
  // If unlocking (`locked === false`) alongside content, unlock first; if locking (`locked === true`) alongside content, save content first then lock.
  if (locked === false) {
    const unlocked = await setCueSkillLock(repo, auth, slug, false);
    if (content === undefined) {
      return NextResponse.json({ ok: true, skill: unlocked }, { headers: NO_STORE });
    }
  }

  if (content !== undefined) {
    const saved = await saveCueSkillFromUser(repo, auth, slug, content);
    if (!saved.ok) {
      return NextResponse.json({ error: saved.error }, { status: saved.status, headers: NO_STORE });
    }
    if (locked === true) {
      const lockedSkill = await setCueSkillLock(repo, auth, slug, true);
      return NextResponse.json({ ok: true, skill: lockedSkill }, { headers: NO_STORE });
    }
    return NextResponse.json({ ok: true, skill: saved.skill }, { headers: NO_STORE });
  }

  const skill = await setCueSkillLock(repo, auth, slug, Boolean(locked));
  return NextResponse.json({ ok: true, skill }, { headers: NO_STORE });
}

export async function DELETE(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403, headers: NO_STORE });
  }
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403, headers: NO_STORE });
  }
  const auth = await requireRequestAccountId();
  if (auth instanceof NextResponse) return auth;

  const slug = (request.nextUrl.searchParams.get("slug") ?? "").trim();
  if (!isCueSkillSlug(slug)) {
    return NextResponse.json({ error: "缺少有效的手艺书标识" }, { status: 400, headers: NO_STORE });
  }
  const repo = getWorkflowRepository();
  const res = await resetCueSkill(repo, auth, slug);
  if (!res.ok) {
    return NextResponse.json({ error: res.error }, { status: res.status, headers: NO_STORE });
  }
  return NextResponse.json({ ok: true, skill: res.skill }, { headers: NO_STORE });
}
