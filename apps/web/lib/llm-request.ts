import { z } from "zod";
import { NextResponse, type NextRequest } from "next/server";
import { FREE_LLM_PRESET } from "@media-track/workflow/model-gate-shared";
import { isDemoMode } from "./demo-mode";
import { isSameOriginMutation } from "./subtitle-api-auth";
import { canManageCinema, CINEMA_MANAGED_MESSAGE } from "./sync/access";
import { getAccountScopedSettings, getCurrentAccountId, getWorkflowRepository, resolveAgentModelConfig,
  resolveLlmProbeApiKey } from "./workflow-runtime";
import { draftSchema, getConnection, modelIdSchema, readModelCenter, resolveConnectionDraft } from "./llm-model-center";
import { canonicalLlmEndpoint, sameLlmEndpoint, type LlmConnectionDraft } from "./llm-providers";
import { resolveAndValidateLlmEndpoint } from "./llm-endpoint-guard";
import { conflict, ModelCenterError } from "./llm-vault";

const requestSchema = draftSchema.partial().extend({
  modelId: modelIdSchema.optional(), clearApiKey: z.boolean().optional(),
}).strict();

export function llmRequestError(error: unknown) {
  if (!(error instanceof ModelCenterError)) {
    return NextResponse.json({ error: "暂时无法读取模型配置，请稍后重试。" }, { status: 503 });
  }
  return NextResponse.json({ error: error.message }, { status: error.message === conflict ? 409 : 400 });
}

/** Both endpoints require a deliberate, authenticated gesture, including
 * requests from old clients that omit all fields to test the current route. */
export async function prepareLlmRequest(request: NextRequest) {
  const deny = (error: string, status: number) => NextResponse.json({ error }, { status });
  if (!isSameOriginMutation(request)) return deny("跨站请求已被拦截", 403);
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return deny("请求必须使用 JSON 格式", 415);
  }
  if (isDemoMode()) return deny("演示站只读", 403);
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") return deny("请先登录", 401);
  const repo = getWorkflowRepository();
  if (!await canManageCinema(accountId, repo)) return deny(CINEMA_MANAGED_MESSAGE, 403);
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return deny("请检查连接和模型参数。", 400);
  const body = parsed.data;
  let keylessKilo = !!body.keylessKilo;
  try {
    if (body.presetId !== undefined || body.connectionId !== undefined || body.expectedRevision !== undefined ||
        body.credential !== undefined || body.customHeadersIntent !== undefined || body.customHeaders !== undefined) {
      if (body.expectedRevision === undefined) return deny("缺少模型配置版本，请刷新后重试。", 409);
      const snapshot = await readModelCenter(repo, accountId);
      const saved = body.connectionId ? getConnection(snapshot.state, body.connectionId) : undefined;
      keylessKilo ||= saved?.presetId === "kilo-free";
      const baseURL = body.baseURL ?? (saved ? saved.baseURL : "");
      const inferredIntent = body.apiKey?.trim() ? "replace" : "keep";
      const draft: LlmConnectionDraft = {
        expectedRevision: body.expectedRevision, baseURL, keylessKilo,
        ...(body.presetId ? { presetId: body.presetId } : {}),
        credential: body.clearApiKey ? "clear" : body.credential ?? inferredIntent,
        ...(body.connectionId ? { connectionId: body.connectionId } : {}),
        ...(body.apiKey ? { apiKey: body.apiKey } : {}),
        ...(body.customHeadersIntent ? { customHeadersIntent: body.customHeadersIntent } : {}),
        ...(body.customHeaders !== undefined ? { customHeaders: body.customHeaders } : {}),
      };
      const resolved = await resolveConnectionDraft(repo, accountId, draft, snapshot);
      const checked = await resolveAndValidateLlmEndpoint(resolved.baseURL);
      if (!checked.ok) return deny(checked.error, 400);
      return { accountId, repo, checked, apiKey: resolved.apiKey, customHeaders: resolved.customHeaders,
        keylessKilo, modelId: body.modelId, isDraft: true, evidence: { draft, resolved } };
    }

    const settings = getAccountScopedSettings(accountId, repo);
    const resolved = await resolveAgentModelConfig(settings, "default", process.env, false);
    const baseURL = keylessKilo ? FREE_LLM_PRESET.baseURL : canonicalLlmEndpoint(body.baseURL ?? resolved.baseURL);
    if (!baseURL) return deny("请先填写有效的接口地址（Base URL）", 400);
    const checked = await resolveAndValidateLlmEndpoint(baseURL);
    if (!checked.ok) return deny(checked.error, 400);
    const isDraft = keylessKilo || body.baseURL !== undefined || body.modelId !== undefined;
    const apiKey = await resolveLlmProbeApiKey(settings, resolved, baseURL, {
      keylessKilo, ...(body.baseURL !== undefined ? { baseURL: body.baseURL } : {}),
      ...(body.apiKey ? { apiKey: body.apiKey } : {}), ...(body.clearApiKey ? { clearApiKey: true } : {}),
    });
    const reuseSavedHeaders =
      !keylessKilo &&
      !body.clearApiKey &&
      sameLlmEndpoint(baseURL, resolved.baseURL) &&
      (body.baseURL === undefined || resolved.source === "db");
    const customHeaders = reuseSavedHeaders && resolved.customHeaders ? resolved.customHeaders : {};
    return { accountId, repo, checked, apiKey, customHeaders, keylessKilo, isDraft,
      modelId: isDraft ? body.modelId : resolved.modelId };
  } catch (error) { return llmRequestError(error); }
}
