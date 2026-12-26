import { connection, NextResponse, type NextRequest } from "next/server";
import { evaluateModelCapability, fetchDistilledModelCatalogFull, isFreeLlmPreset } from "@media-track/workflow";
import { isDemoMode } from "../../../../lib/demo-mode";
import { canManageCinema, CINEMA_MANAGED_MESSAGE } from "../../../../lib/sync/access";
import { getAccountScopedSettings, getCurrentAccountId, getWorkflowRepository, resolveAgentModelConfig } from "../../../../lib/workflow-runtime";
import { getConnection, loadModelCenterView, readModelCenter } from "../../../../lib/llm-model-center";
import { detectLlmProviderPreset } from "../../../../lib/llm-providers";
import { llmRequestError, prepareLlmRequest } from "../../../../lib/llm-request";

const noStore = { headers: { "Cache-Control": "private, no-store" } };

async function catalog(baseURL?: string, modelId?: string) {
  try {
    const full = await fetchDistilledModelCatalogFull();
    const currentVerdict = modelId ? evaluateModelCapability({
      baseURL: baseURL ?? null, modelId, catalog: full.models,
    }) : null;
    return NextResponse.json({ catalog: full.models, providerModels: full.providerModels,
      updatedAt: full.updatedAt, source: full.source, currentVerdict }, noStore);
  } catch (error) {
    return llmRequestError(error);
  }
}

export async function GET(request: NextRequest) {
  await connection();
  const accountId = await getCurrentAccountId();
  const params = request.nextUrl.searchParams;
  const connectionId = params.get("connectionId");
  const center = params.get("center") === "1";
  if (isDemoMode()) return center || connectionId ? NextResponse.json({ error: "演示站只读" }, { status: 403 }) : await catalog();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }
  const repo = getWorkflowRepository();
  const settings = getAccountScopedSettings(accountId, repo);
  try {
    if (center || connectionId) {
      if (!await canManageCinema(accountId, repo)) return NextResponse.json({ error: CINEMA_MANAGED_MESSAGE }, { status: 403 });
      const { state } = await readModelCenter(repo, accountId);
      if (connectionId) {
        const c = getConnection(state, connectionId);
        return await catalog(c.baseURL, params.get("modelId") ?? c.models.find(m => m.enabled)?.modelId);
      }
      // The model center opens without calling a provider or the live catalog.
      const view = await loadModelCenterView(repo, accountId, state);
      const inherited = await resolveAgentModelConfig({
        getSetting: settings.getGlobalSetting, ...(settings.getCinemaModel ? { getCinemaModel: settings.getCinemaModel } : {}),
      });
      if (inherited.modelId) {
        const preset = detectLlmProviderPreset(inherited.baseURL ?? "");
        const freePreset = preset.noApiKey && isFreeLlmPreset({
          ...(inherited.baseURL !== undefined ? { baseURL: inherited.baseURL } : {}),
          modelId: inherited.modelId,
          ...(inherited.apiKey !== undefined ? { apiKey: inherited.apiKey } : {}),
        });
        view.inherited = { modelId: inherited.modelId, source: inherited.source,
          presetId: preset.noApiKey && !freePreset ? "custom" : preset.id };
      }
      return NextResponse.json(view, noStore);
    }
    const resolved = await resolveAgentModelConfig(settings, "default", process.env, false);
    return await catalog(resolved.baseURL, resolved.modelId);
  } catch (error) { return llmRequestError(error); }
}

export async function POST(request: NextRequest) {
  await connection();
  const prepared = await prepareLlmRequest(request);
  if (prepared instanceof Response) return prepared;
  return await catalog(prepared.checked.url, prepared.modelId);
}
