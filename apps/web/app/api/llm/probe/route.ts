import { connection, NextResponse, type NextRequest } from "next/server";
import {
  evaluateModelCapability, isModelGateBlocked,
  fetchDistilledModelCatalog,
  probeModelToolCapability,
} from "@media-track/workflow";
import { normalizeKiloModelId, sanitizeCustomHeaders } from "@media-track/workflow/model-gate-shared";
import { getLlmPinnedFetchForTests } from "../../../../lib/llm-endpoint-guard";
import { getKeylessKiloModelError } from "../../../../lib/llm-providers";
import { withModelKey } from "../../../../lib/llm-vault";
import { issueProbeProof } from "../../../../lib/llm-model-center";
import { llmRequestError, prepareLlmRequest } from "../../../../lib/llm-request";

export async function POST(request: NextRequest) {
  await connection();
  const prepared = await prepareLlmRequest(request);
  if (prepared instanceof Response) return prepared;
  const { checked: urlCheck, apiKey, customHeaders, isDraft } = prepared;
  if (!prepared.modelId) return NextResponse.json({ error: "请先填写接口地址与模型名称" }, { status: 400 });
  const modelId = normalizeKiloModelId(urlCheck.url, prepared.modelId);
  const kiloError = getKeylessKiloModelError(urlCheck.url, modelId, apiKey);
  if (kiloError && isDraft) {
    return NextResponse.json({ error: kiloError }, { status: 400 });
  }

  const catalog = await fetchDistilledModelCatalog();
  const verdict = evaluateModelCapability({ baseURL: urlCheck.url, modelId, catalog });
  if (prepared.evidence) {
    if (isModelGateBlocked(verdict)) return NextResponse.json({ error: verdict.summary, verdict }, { status: 400 });
    // Do not spend quota if the receipt cannot be protected on this host.
    try { await withModelKey(prepared.repo, prepared.accountId, true, () => undefined); }
    catch (error) { return llmRequestError(error); }
  }
  const safeCustomHeaders = sanitizeCustomHeaders(customHeaders);
  const testFetch = getLlmPinnedFetchForTests();
  const probe = await probeModelToolCapability({
    baseURL: urlCheck.url,
    modelId,
    apiKey,
    ...(Object.keys(safeCustomHeaders).length ? { customHeaders: safeCustomHeaders } : {}),
    pinnedAddress: urlCheck.pinned,
    ...(testFetch ? { fetchImpl: testFetch } : {}),
    timeoutMs: 30_000,
  });

  let proof: string | undefined;
  if (prepared.evidence) {
    const { draft, resolved } = prepared.evidence;
    const meta = "model" in verdict ? verdict.model : undefined;
    try {
      proof = await issueProbeProof(prepared.repo, prepared.accountId, draft, resolved, modelId, {
        ok: probe.ok, at: Date.now(), latencyMs: probe.latencyMs,
        ...(probe.reason ? { error: probe.reason } : {}),
        ...(meta?.context ? { context: meta.context } : {}),
        ...(meta?.vision !== undefined ? { vision: meta.vision } : {}),
      });
    } catch (error) { return llmRequestError(error); }
  }
  return NextResponse.json({ verdict, probe, ...(proof ? { proof } : {}) }, { headers: { "Cache-Control": "no-store" } });
}
