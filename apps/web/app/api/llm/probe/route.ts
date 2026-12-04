import { connection, NextResponse, type NextRequest } from "next/server";
import {
  evaluateModelCapability,
  fetchDistilledModelCatalog,
  probeModelToolCapability,
} from "@media-track/workflow";
import { FREE_LLM_PRESET, LEGACY_FREE_LLM_MODEL_IDS, isFreeLlmPreset } from "@media-track/workflow/model-gate-shared";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  getLlmPinnedFetchForTests,
  resolveAndValidateLlmEndpoint,
  resolveSafeProbeApiKey,
} from "../../../../lib/llm-endpoint-guard";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  getAccountScopedSettings,
  getCurrentAccountId,
  resolveAgentModelConfig,
} from "../../../../lib/workflow-runtime";

export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站请求已被拦截" }, { status: 403 });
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

  const body = (await request.json().catch(() => ({}))) as {
    baseURL?: string;
    modelId?: string;
    apiKey?: string;
    clearApiKey?: boolean;
  };

  const settings = getAccountScopedSettings(accountId);
  const resolved = await resolveAgentModelConfig(settings);
  const rawBaseURL = body.baseURL?.trim() || resolved.baseURL || "";
  const requestedModelId = body.modelId?.trim() || resolved.modelId || "";

  if (!rawBaseURL || !requestedModelId) {
    return NextResponse.json({ error: "请先填写接口地址与模型名称" }, { status: 400 });
  }

  const isOwner = true;
  const urlCheck = await resolveAndValidateLlmEndpoint(rawBaseURL, {
    blockPrivateAndLoopback: !isOwner,
    requireHttps: !isOwner,
  });
  if (!urlCheck.ok) {
    return NextResponse.json({ error: urlCheck.error }, { status: 400 });
  }

  const modelId = isFreeLlmPreset({ baseURL: urlCheck.url, modelId: requestedModelId }) &&
    LEGACY_FREE_LLM_MODEL_IDS.some((legacyId) => legacyId === requestedModelId)
    ? FREE_LLM_PRESET.modelId
    : requestedModelId;

  // Always pair (savedBaseURL, savedKey) strictly from the ownership-isolated resolved config
  // so an account-owned baseURL can NEVER borrow an operator's global/env API key!
  const savedBaseURL = resolved.baseURL ?? "";
  const savedKey = resolved.apiKey ?? "";
  const apiKey = body.clearApiKey
    ? ""
    : resolveSafeProbeApiKey({
        requestedBaseURL: urlCheck.url,
        requestedModelId: modelId,
        submittedApiKey: body.apiKey,
        savedBaseURL,
        savedApiKey: savedKey,
      });

  const catalog = await fetchDistilledModelCatalog();
  const verdict = evaluateModelCapability({ baseURL: urlCheck.url, modelId, catalog });
  const testFetch = getLlmPinnedFetchForTests();
  const probe = await probeModelToolCapability({
    baseURL: urlCheck.url,
    modelId,
    apiKey,
    pinnedAddress: urlCheck.pinned,
    ...(testFetch ? { fetchImpl: testFetch } : {}),
    timeoutMs: 30_000,
  });

  return NextResponse.json({
    verdict,
    probe,
  });
}
