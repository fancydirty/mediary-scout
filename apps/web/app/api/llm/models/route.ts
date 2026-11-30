import { connection, NextResponse } from "next/server";
import {
  evaluateModelCapability,
  fetchDistilledModelCatalogFull,
} from "@media-track/workflow";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  getAccountScopedSettings,
  getCurrentAccountId,
  resolveAgentModelConfig,
} from "../../../../lib/workflow-runtime";

export async function GET() {
  await connection();
  const accountId = await getCurrentAccountId();
  if (!isDemoMode() && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }

  const full = await fetchDistilledModelCatalogFull();
  let currentVerdict = null;
  if (!isDemoMode() && accountId && accountId !== "acct_unauthenticated") {
    const resolved = await resolveAgentModelConfig(getAccountScopedSettings(accountId));
    if (resolved.modelId) {
      currentVerdict = evaluateModelCapability({
        baseURL: resolved.baseURL ?? null,
        modelId: resolved.modelId,
        catalog: full.models,
      });
    }
  }

  return NextResponse.json(
    {
      catalog: full.models,
      providerModels: full.providerModels,
      updatedAt: full.updatedAt,
      source: full.source,
      currentVerdict,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
