import { evaluateModelCapability, fetchDistilledModelCatalog, sanitizeLlmApiKey, type WorkflowRepository } from "@media-track/workflow";
import { FREE_LLM_PRESET, isKimiCodingBaseUrl, normalizeKiloModelId } from "@media-track/workflow/model-gate-shared";
import { canonicalLlmEndpoint, getKeylessKiloModelError, sameLlmEndpoint } from "./llm-providers";
import { resolveAndValidateLlmEndpoint, sameLlmOrigin } from "./llm-endpoint-guard";
import {
  assertCapable, checkCodingPlan, checkRevision, commitLegacyRoute, getEnabledConnection, kiloKeyBinding,
  modelIdSchema, protocolFor, readModelCenter,
} from "./llm-model-center";
import { hasModelKeyStore, ModelCenterError, readCredential } from "./llm-vault";

export interface LegacyLlmWrite {
  expectedRevision?: number;
  baseURL?: string;
  modelId?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  keylessKilo?: boolean;
}

/** In-memory compatibility for the old, non-persistent repository contract.
 * Never install an unprotected adapter for a SQLite or Postgres profile. */
async function volatileSlot(repo: WorkflowRepository, accountId: string) {
  if (process.env.NODE_ENV !== "test" || hasModelKeyStore()) return;
  if (typeof repo.compareAndSetAccountSetting === "function" &&
      !("accountSettings" in repo && repo.accountSettings instanceof Map)) return;
  const read = (key: string) => repo.getAccountSetting(accountId, key);
  const write = (key: string, value: string) => repo.setAccountSetting(accountId, key, value);
  const baseURL = await read("llm_base_url") ?? "";
  const modelId = await read("llm_model_id") ?? "";
  const previous = await read("llm_api_key") ?? "";
  const bound = await read("llm_kilo_key_binding") === kiloKeyBinding(previous);
  return {
    baseURL, modelId, apiKey: bound === sameLlmOrigin(baseURL, FREE_LLM_PRESET.baseURL) ? previous : "",
    async restore() {
      await write("llm_base_url", FREE_LLM_PRESET.baseURL);
      try { await write("llm_model_id", FREE_LLM_PRESET.modelId); }
      catch (error) { await write("llm_base_url", baseURL); throw error; }
    },
    async save(next: string, id: string, apiKey: string) {
      const entries = [
        { key: "llm_base_url", value: next }, { key: "llm_model_id", value: id },
        { key: "llm_api_key", value: apiKey },
        { key: "llm_kilo_key_binding", value: apiKey && sameLlmOrigin(next, FREE_LLM_PRESET.baseURL) ? kiloKeyBinding(apiKey) : "" },
      ];
      if (repo.setAccountSettingsBatch) return repo.setAccountSettingsBatch(accountId, entries);
      if (!sameLlmEndpoint(next, baseURL) || !apiKey) await write("llm_api_key", "");
      for (const item of entries) if (item.key !== "llm_api_key" || apiKey) await write(item.key, item.value);
    },
  };
}

export async function writeLlmConfig(repo: WorkflowRepository, accountId: string, input: LegacyLlmWrite,
  mode: "form" | "agent" | "free") {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      [input.baseURL, input.apiKey, input.modelId].some(v => v !== undefined && typeof v !== "string") ||
      [input.clearApiKey, input.keylessKilo].some(v => v !== undefined && typeof v !== "boolean") ||
      (input.expectedRevision !== undefined && !Number.isSafeInteger(input.expectedRevision))) {
    throw new ModelCenterError("请检查模型配置格式。");
  }
  if (mode === "agent" && input.baseURL === undefined && input.modelId === undefined &&
      input.apiKey === undefined && !input.clearApiKey && !input.keylessKilo) {
    return { updated: [] };
  }
  const oldSlot = input.expectedRevision === undefined ? await volatileSlot(repo, accountId) : undefined;
  const snapshot = await readModelCenter(repo, accountId, !oldSlot);
  const { state } = snapshot;
  checkRevision(state, input.expectedRevision ?? state.revision);
  const memory = snapshot.raw === null ? oldSlot : undefined;
  const ref = state.routing.defaultRef;
  const current = ref && getEnabledConnection(state, ref);
  const previousBase = current?.baseURL ?? memory?.baseURL;
  const updated: string[] = [];
  if (mode === "free") {
    if (memory) await memory.restore();
    else await commitLegacyRoute(repo, accountId, snapshot, "free");
    return { updated: ["llm.baseURL", "llm.modelId"] };
  }
  const raw = input.keylessKilo ? FREE_LLM_PRESET.baseURL : input.baseURL ?? previousBase ?? "";
  const baseURL = canonicalLlmEndpoint(raw);
  if (input.baseURL !== undefined) updated.push("llm.baseURL");
  if (input.modelId !== undefined) updated.push("llm.modelId");
  if (input.apiKey !== undefined || input.clearApiKey || (input.baseURL !== undefined && previousBase !== baseURL)) updated.push("llm.apiKey");
  if (!raw.trim()) {
    if (input.baseURL === undefined) throw new ModelCenterError("请先指定服务商地址。", "llm.baseURL");
    if (memory) await memory.save("", "", "");
    else await commitLegacyRoute(repo, accountId, snapshot, "inherit");
    return { updated };
  }
  if (!baseURL) throw new ModelCenterError("请填写不含凭据、查询参数和片段的接口地址。", "llm.baseURL");
  const checked = await resolveAndValidateLlmEndpoint(baseURL);
  if (!checked.ok && checked.reason !== "dns_failed") throw new ModelCenterError(checked.error, "llm.baseURL");
  const modelId = normalizeKiloModelId(baseURL, input.modelId ?? ref?.modelId ?? memory?.modelId ?? "");
  if (!modelIdSchema.safeParse(modelId).success) throw new ModelCenterError("请填写有效的模型 ID。", "llm.modelId");
  const clear = input.clearApiKey || input.keylessKilo || mode === "agent" && input.apiKey !== undefined && !input.apiKey.trim();
  const supplied = clear ? "" : sanitizeLlmApiKey(input.apiKey ?? "");
  if (supplied && (supplied.length > 8192 || !/^[\x21-\x7e]+$/.test(supplied) || supplied.includes("***") ||
      (supplied.length > 6 && (baseURL.includes(supplied) || modelId.includes(supplied))))) {
    throw new ModelCenterError("请提供完整的 API Key。", "llm.apiKey");
  }
  const sameEndpoint = sameLlmEndpoint(baseURL, previousBase);
  const nextProtocol = !input.keylessKilo && sameEndpoint && current ? current.protocol : protocolFor(baseURL);
  checkCodingPlan(baseURL, nextProtocol);
  const keep = !clear && !supplied && sameEndpoint && (!current || nextProtocol === current.protocol);
  const isUnchangedKimiCoding =
    keep &&
    !!current &&
    current.protocol === "anthropic" &&
    current.hasApiKey &&
    current.models.some(m => m.modelId === modelId && m.enabled);
  if (isKimiCodingBaseUrl(baseURL) && !isUnchangedKimiCoding) {
    throw new ModelCenterError(
      "Kimi Coding Plan 需在「设置 → 影伴与模型 → 模型中心」填写密钥并完成工具实测后再保存启用。",
      "llm.baseURL",
    );
  }
  const apiKey = keep ? current ? await readCredential(repo, accountId, current) : memory?.apiKey ?? "" : supplied;
  const invalid = getKeylessKiloModelError(baseURL, modelId, apiKey);
  if (invalid && !(memory && mode === "agent")) throw new ModelCenterError(invalid, "llm.modelId");
  const catalog = await fetchDistilledModelCatalog({ timeoutMs: 2500 });
  const verdict = evaluateModelCapability({ baseURL, modelId, catalog });
  assertCapable(verdict);
  if (memory) await memory.save(baseURL, modelId, apiKey);
  else await commitLegacyRoute(repo, accountId, snapshot, { baseURL, modelId, apiKey, keep, keyless: !!input.keylessKilo, protocol: nextProtocol });
  return { updated, ...(verdict.decision === "warn" ? { message: "已保存（能力提示：" + verdict.summary + "）" } : {}) };
}
