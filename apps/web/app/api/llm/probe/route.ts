import { connection, NextResponse, type NextRequest } from "next/server";
import {
  evaluateModelCapability,
  fetchDistilledModelCatalog,
  probeModelToolCapability,
} from "@media-track/workflow";
import { FREE_LLM_PRESET, normalizeKiloModelId } from "@media-track/workflow/model-gate-shared";
import { canManageCinema, CINEMA_MANAGED_MESSAGE } from "../../../../lib/sync/access";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  getLlmPinnedFetchForTests,
  resolveAndValidateLlmEndpoint,
} from "../../../../lib/llm-endpoint-guard";
import { getKeylessKiloModelError } from "../../../../lib/llm-providers";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  getAccountScopedSettings,
  getCurrentAccountId,
  getWorkflowRepository,
  resolveAgentModelConfig,
  resolveLlmProbeApiKey,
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
  if (!await canManageCinema(accountId, getWorkflowRepository())) return NextResponse.json({ error: CINEMA_MANAGED_MESSAGE }, { status: 403 });

  const body = (await request.json().catch(() => ({}))) as {
    baseURL?: string;
    modelId?: string;
    apiKey?: string;
    clearApiKey?: boolean;
    keylessKilo?: boolean;
  };

  const settings = getAccountScopedSettings(accountId);
  const resolved = await resolveAgentModelConfig(settings);
  const keylessKilo = body.keylessKilo === true;
  const draftBaseURL = body.baseURL?.trim();
  const rawBaseURL = keylessKilo ? FREE_LLM_PRESET.baseURL : (draftBaseURL ?? resolved.baseURL);
  const isDraft = keylessKilo || draftBaseURL !== undefined || body.modelId !== undefined;
  const requestedModelId = isDraft ? body.modelId?.trim() : resolved.modelId;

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

  const modelId = normalizeKiloModelId(urlCheck.url, requestedModelId);
  const apiKey = await resolveLlmProbeApiKey(settings, resolved, urlCheck.url, { ...body, keylessKilo });
  const kiloError = getKeylessKiloModelError(urlCheck.url, modelId, apiKey);
  if (kiloError && isDraft) {
    return NextResponse.json({ error: kiloError }, { status: 400 });
  }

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
