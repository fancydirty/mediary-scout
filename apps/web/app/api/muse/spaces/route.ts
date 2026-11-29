import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  parseSpaceRecipe,
  slugifySpaceTitle,
  tuneSpaceRecipeFromInstruction,
  type SpaceRecipe,
} from "../../../../lib/spaces/recipe";
import {
  ensureDemoSeeded,
  getCurrentAccountId,
  getWorkflowRepository,
} from "../../../../lib/workflow-runtime";

export async function GET() {
  await connection();
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();
  const spaces =
    accountId && accountId !== "acct_unauthenticated" && repo.listMuseSpaces
      ? await repo.listMuseSpaces(accountId)
      : [];
  return NextResponse.json({ spaces });
}

/**
 * Tune an existing Space (e.g., `tonight` or custom) or create a new custom Space
 * from a single plain-Chinese sentence ("一句话改写这个空间").
 */
export async function POST(request: NextRequest) {
  await connection();
  const body = (await request.json().catch(() => ({}))) as {
    slug?: string;
    title?: string;
    instruction?: string;
  };
  const instruction = (body.instruction ?? "").trim();
  if (!instruction) {
    return NextResponse.json({ error: "请输入调整说明" }, { status: 400 });
  }

  const repo = getWorkflowRepository();
  const accountId = await getCurrentAccountId();
  const slug = body.slug?.trim() || slugifySpaceTitle(body.title?.trim() || instruction.slice(0, 12));
  const title = body.title?.trim() || (slug === "tonight" ? "今晚片单" : instruction.slice(0, 14));

  const existingList =
    accountId && accountId !== "acct_unauthenticated" && repo.listMuseSpaces
      ? await repo.listMuseSpaces(accountId)
      : [];
  const existing = existingList.find((s) => s.slug === slug);
  const baseRecipe: SpaceRecipe = parseSpaceRecipe(existing?.specJson, title);
  const nextRecipe = tuneSpaceRecipeFromInstruction(baseRecipe, instruction);

  if (!isDemoMode() && accountId && accountId !== "acct_unauthenticated" && repo.upsertMuseSpace) {
    await repo.upsertMuseSpace({
      id: existing?.id ?? `space_${slug}_${accountId}`,
      accountId,
      slug,
      title: existing?.title ?? title,
      kind: slug === "tonight" ? "tonight" : "custom",
      specJson: JSON.stringify(nextRecipe),
      pinned: existing?.pinned ?? true,
      status: "active",
      updatedAt: new Date().toISOString(),
    });
  }

  return NextResponse.json({ ok: true, slug, recipe: nextRecipe });
}

export async function DELETE(request: NextRequest) {
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403 });
  }
  const slug = (request.nextUrl.searchParams.get("slug") ?? "").trim();
  if (!slug || slug === "tonight" || slug === "schedule" || slug === "health") {
    return NextResponse.json({ error: "内置空间不可删除" }, { status: 400 });
  }
  const repo = getWorkflowRepository();
  const accountId = await getCurrentAccountId();
  if (accountId && accountId !== "acct_unauthenticated" && repo.deleteMuseSpace) {
    await repo.deleteMuseSpace(accountId, slug);
  }
  return NextResponse.json({ ok: true });
}
