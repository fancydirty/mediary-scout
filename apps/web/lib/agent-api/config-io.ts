import {
  isRetiredPanSouBaseUrl,
  normalizeSelectionPreference,
  SELECTION_PREFERENCE_MAX_LENGTH,
} from "@media-track/workflow";
import {
  getWorkflowRepository,
  getAccountScopedSettings,
  getLlmConfig,
  getQualityPreference,
  getSelectionPreference,
  getPreferredLanguage,
  getDailySweepTime,
  getProwlarrConfig,
  LLM_BASE_URL_SETTING_KEY,
  LLM_API_KEY_SETTING_KEY,
  LLM_MODEL_ID_SETTING_KEY,
  QUALITY_PREFERENCE_SETTING_KEY,
  SELECTION_PREFERENCE_SETTING_KEY,
  PREFERRED_LANGUAGE_SETTING_KEY,
  DAILY_SWEEP_TIME_SETTING_KEY,
  PANSOU_BASE_URL_SETTING_KEY,
  PANSOU_HEALTH_SETTING_KEY,
  PROWLARR_BASE_URL_SETTING_KEY,
  PROWLARR_API_KEY_SETTING_KEY,
  TMDB_API_KEY_SETTING_KEY,
} from "../workflow-runtime";

import { listConnectorsForUi, type StoredConnectorItem } from "../connector-registry";

const PUSH_CHANNEL_KEYS = ["bark", "serverchan", "wecom", "webhook"] as const;
type PushChannelKey = (typeof PUSH_CHANNEL_KEYS)[number];

export interface AgentConfigView {
  llm: { baseURL: string | null; modelId: string | null; apiKey: string | null };
  qualityPreference: string | undefined;
  selectionPreference: string | undefined;
  preferredLanguage: string | undefined;
  dailySweepTime: string;
  pansouBaseUrl: string | null;
  prowlarr: { baseURL: string; apiKey: string | null } | null;
  connectors: StoredConnectorItem[];
  tmdbApiKey: string | null;
  push: Partial<Record<PushChannelKey, string>>;
  storages: Array<{ id: string; brand: string; name: string | null }>;
}

/** Mask a secret: keep last 4 chars if long enough, else full mask. */
export function maskSecret(value: string | null | undefined): string | null {
  const v = value?.trim();
  if (!v) {
    return null;
  }
  return v.length > 8 ? `***${v.slice(-4)}` : "***";
}

/** True when a write value looks like a masked placeholder being echoed back. */
export function isMaskedPlaceholder(value: string): boolean {
  return value.includes("***");
}

export async function readAgentConfig(accountId: string): Promise<AgentConfigView> {
  const settings = getAccountScopedSettings(accountId);
  const repository = getWorkflowRepository();
  const [llm, quality, selectionPreference, language, sweepTime, prowlarr, storageRows, connectors] = await Promise.all([
    getLlmConfig(settings),
    getQualityPreference(settings),
    getSelectionPreference(settings),
    getPreferredLanguage(settings),
    getDailySweepTime(repository),
    getProwlarrConfig(settings),
    repository.listConnectedStorages(accountId),
    listConnectorsForUi(repository, accountId),
  ]);
  const pansou = (await settings.getSetting(PANSOU_BASE_URL_SETTING_KEY))?.trim() || null;
  const tmdbKey = (await settings.getSetting(TMDB_API_KEY_SETTING_KEY))?.trim() || null;

  const push: Partial<Record<PushChannelKey, string>> = {};
  for (const key of PUSH_CHANNEL_KEYS) {
    const value = (await settings.getSetting(`push_${key}`))?.trim();
    if (value) {
      const masked = maskSecret(value);
      if (masked) {
        push[key] = masked;
      }
    }
  }

  return {
    llm: {
      baseURL: llm.baseURL ?? null,
      modelId: llm.modelId ?? null,
      apiKey: maskSecret(llm.apiKey),
    },
    qualityPreference: quality,
    selectionPreference,
    preferredLanguage: language,
    dailySweepTime: sweepTime,
    pansouBaseUrl: pansou && !isRetiredPanSouBaseUrl(pansou) ? pansou : null,
    prowlarr: prowlarr.baseURL
      ? { baseURL: prowlarr.baseURL, apiKey: maskSecret(prowlarr.apiKey) }
      : null,
    connectors,
    tmdbApiKey: maskSecret(tmdbKey),
    push,
    storages: storageRows.map((row) => ({
      id: row.id,
      brand: row.provider,
      name: row.label,
    })),
  };
}

export interface AgentConfigWriteInput {
  llm?: { baseURL?: string; modelId?: string; apiKey?: string };
  qualityPreference?: string;
  selectionPreference?: string;
  preferredLanguage?: string;
  dailySweepTime?: string;
  pansouBaseUrl?: string;
  prowlarr?: { baseURL?: string; apiKey?: string };
  tmdbApiKey?: string;
  push?: Partial<Record<PushChannelKey, string>>;
}

export type AgentConfigWriteResult =
  | { ok: true; updated: string[] }
  | { ok: false; field: string; message: string };

const QUALITY_VALUES = ["high", "medium"];

/**
 * Partial update: only provided fields are written. Secret fields reject
 * masked placeholders ("***…") so an agent echoing back a read value can
 * never destroy the real secret.
 */
export async function writeAgentConfig(
  accountId: string,
  input: AgentConfigWriteInput,
): Promise<AgentConfigWriteResult> {
  const repository = getWorkflowRepository();
  const updated: string[] = [];

  const setAccount = (key: string, value: string) =>
    repository.setAccountSetting(accountId, key, value);

  const secretFields: Array<[string | undefined, string]> = [
    [input.llm?.apiKey, "llm.apiKey"],
    [input.prowlarr?.apiKey, "prowlarr.apiKey"],
    [input.tmdbApiKey, "tmdbApiKey"],
    ...Object.entries(input.push ?? {}).map(
      ([key, value]) => [value, `push.${key}`] as [string | undefined, string],
    ),
  ];
  for (const [value, field] of secretFields) {
    if (value !== undefined && isMaskedPlaceholder(value)) {
      return {
        ok: false,
        field,
        message: `拒绝写入脱敏占位值（含 ***）。请提供完整的新值，或不传该字段保持不变。`,
      };
    }
  }

  if (input.qualityPreference !== undefined) {
    if (!QUALITY_VALUES.includes(input.qualityPreference)) {
      return {
        ok: false,
        field: "qualityPreference",
        message: `无效画质偏好，可选：${QUALITY_VALUES.join(" / ")}`,
      };
    }
    await setAccount(QUALITY_PREFERENCE_SETTING_KEY, input.qualityPreference);
    updated.push("qualityPreference");
  }

  if (input.selectionPreference !== undefined) {
    const normalized = normalizeSelectionPreference(input.selectionPreference);
    if (normalized.length > SELECTION_PREFERENCE_MAX_LENGTH) {
      return {
        ok: false,
        field: "selectionPreference",
        message: `选源要求最多 ${SELECTION_PREFERENCE_MAX_LENGTH} 字`,
      };
    }
    await setAccount(SELECTION_PREFERENCE_SETTING_KEY, normalized);
    updated.push("selectionPreference");
  }

  if (input.preferredLanguage !== undefined) {
    await setAccount(PREFERRED_LANGUAGE_SETTING_KEY, input.preferredLanguage.trim());
    updated.push("preferredLanguage");
  }

  if (input.dailySweepTime !== undefined) {
    if (!/^\d{2}:\d{2}$/.test(input.dailySweepTime)) {
      return { ok: false, field: "dailySweepTime", message: "时间格式应为 HH:MM" };
    }
    const [hours, minutes] = input.dailySweepTime.split(":").map(Number);
    if (hours! > 23 || minutes! > 59) {
      return { ok: false, field: "dailySweepTime", message: "时间超出范围" };
    }
    await repository.setSetting(DAILY_SWEEP_TIME_SETTING_KEY, input.dailySweepTime);
    updated.push("dailySweepTime");
  }

  if (input.llm) {
    const {
      BUILTIN_FALLBACK_CATALOG,
      FREE_LLM_PRESET,
      evaluateModelCapability,
      fetchDistilledModelCatalog,
      isFreeLlmPreset,
      isModelGateBlocked,
      normalizeLlmBaseUrl,
      sanitizeLlmApiKey,
    } = await import("@media-track/workflow");
    const { resolveAndValidateLlmEndpoint, sameLlmOrigin } = await import("../llm-endpoint-guard");
    const isOwner = true;

    const [prevRawBaseUrl, prevRawModelId] = await Promise.all([
      repository.getAccountSetting(accountId, LLM_BASE_URL_SETTING_KEY),
      repository.getAccountSetting(accountId, LLM_MODEL_ID_SETTING_KEY),
    ]);
    const previousBaseURL = normalizeLlmBaseUrl(prevRawBaseUrl ?? "");
    const previousModelId = (prevRawModelId ?? "").trim();

    let nextBaseURL: string | undefined;
    if (input.llm.baseURL !== undefined) {
      const normalized = normalizeLlmBaseUrl(input.llm.baseURL);
      if (normalized) {
        const checked = await resolveAndValidateLlmEndpoint(normalized, {
          blockPrivateAndLoopback: !isOwner,
          requireHttps: !isOwner,
        });
        if (!checked.ok && checked.reason !== "dns_failed") {
          return { ok: false, field: "llm.baseURL", message: checked.error };
        }
        nextBaseURL = checked.ok ? checked.url : normalized;
      } else {
        nextBaseURL = "";
      }
    }

    const nextModelId = input.llm.modelId !== undefined ? input.llm.modelId.trim() : undefined;
    const effectiveBaseURL = nextBaseURL !== undefined ? nextBaseURL : previousBaseURL;
    const effectiveModelId = nextModelId !== undefined ? nextModelId : previousModelId;

    const shouldCheckModelGate = Boolean(
      (nextModelId !== undefined && nextModelId) ||
        (nextBaseURL !== undefined && nextBaseURL && effectiveModelId),
    );
    if (shouldCheckModelGate) {
      const catalog = await fetchDistilledModelCatalog({ timeoutMs: 2_500 }).catch(
        () => BUILTIN_FALLBACK_CATALOG,
      );
      const verdict = evaluateModelCapability({
        baseURL: effectiveBaseURL,
        modelId: effectiveModelId,
        catalog,
      });
      if (verdict.status !== "free_fallback" && isModelGateBlocked(verdict)) {
        return {
          ok: false,
          field: "llm.modelId",
          message: `该模型未通过能力门禁，无法保存：${verdict.summary}`,
        };
      }
    }

    const previousWasFreeOrigin = Boolean(
      previousBaseURL && sameLlmOrigin(previousBaseURL, FREE_LLM_PRESET.baseURL),
    );
    const targetIsFreeOrigin = Boolean(
      effectiveBaseURL && sameLlmOrigin(effectiveBaseURL, FREE_LLM_PRESET.baseURL),
    );
    const clearedBaseUrl = Boolean(nextBaseURL !== undefined && !nextBaseURL && previousBaseURL);
    const originChanged = Boolean(
      clearedBaseUrl ||
        (nextBaseURL !== undefined &&
          nextBaseURL &&
          (!previousBaseURL ||
            previousWasFreeOrigin ||
            targetIsFreeOrigin ||
            !sameLlmOrigin(nextBaseURL, previousBaseURL))) ||
        (nextModelId !== undefined &&
          previousWasFreeOrigin &&
          !isFreeLlmPreset({ baseURL: effectiveBaseURL, modelId: effectiveModelId })),
    );

    const llmUpdates: Array<{ key: string; value: string; field: string }> = [];
    if (nextBaseURL !== undefined) {
      llmUpdates.push({ key: LLM_BASE_URL_SETTING_KEY, value: nextBaseURL, field: "llm.baseURL" });
    }
    if (nextModelId !== undefined) {
      llmUpdates.push({ key: LLM_MODEL_ID_SETTING_KEY, value: nextModelId, field: "llm.modelId" });
    }
    if (input.llm.apiKey !== undefined) {
      llmUpdates.push({
        key: LLM_API_KEY_SETTING_KEY,
        value: sanitizeLlmApiKey(input.llm.apiKey),
        field: "llm.apiKey",
      });
    } else if (originChanged) {
      // Switching to a DIFFERENT host/provider without supplying a new key MUST clear the old
      // provider's saved API key atomically so it is NEVER leaked to the new endpoint origin!
      llmUpdates.push({ key: LLM_API_KEY_SETTING_KEY, value: "", field: "llm.apiKey" });
    }

    if (llmUpdates.length > 0) {
      if (repository.setAccountSettingsBatch) {
        await repository.setAccountSettingsBatch(
          accountId,
          llmUpdates.map(({ key, value }) => ({ key, value })),
        );
      } else {
        // Sequential fallback: clear any old API key BEFORE writing a new baseURL so a
        // mid-write failure or concurrent read can NEVER pair a new endpoint origin with
        // an old provider's key (even when writing a new non-empty apiKey).
        const isApiKeyClear = (item: { key: string; value: string }) =>
          item.key === LLM_API_KEY_SETTING_KEY && item.value === "";
        const hasNewApiKey = llmUpdates.some(
          (item) => item.key === LLM_API_KEY_SETTING_KEY && item.value !== "",
        );
        if (originChanged && hasNewApiKey) {
          await setAccount(LLM_API_KEY_SETTING_KEY, "");
        }
        const sequentialOrder = [
          ...llmUpdates.filter(isApiKeyClear),
          ...llmUpdates.filter((item) => !isApiKeyClear(item)),
        ];
        for (const item of sequentialOrder) {
          await setAccount(item.key, item.value);
        }
      }
      for (const item of llmUpdates) {
        updated.push(item.field);
      }
    }
  }

  if (input.pansouBaseUrl !== undefined) {
    const trimmed = input.pansouBaseUrl.trim();
    if (trimmed) {
      // 格式校验与设置页共用同一 helper(validatePanSouBaseUrlFormat),免得两条
      // 入口的校验与文案再次漂移(Copilot 评审)。
      const { probePanSou, validatePanSouBaseUrlFormat } = await import("../pansou-probe");
      const format = validatePanSouBaseUrlFormat(trimmed);
      if (!format.ok) {
        return { ok: false, field: "pansouBaseUrl", message: format.message };
      }
      // 与设置页同一条规矩:存之前真打一次,打不通/不是 PanSou 就不存。
      // agent 走这条路径改配置时同样不能把一个坏地址写进去。
      const probe = await probePanSou(trimmed);
      if (!probe.ok) {
        return { ok: false, field: "pansouBaseUrl", message: probe.message };
      }
    }
    await setAccount(PANSOU_BASE_URL_SETTING_KEY, trimmed);
    // 清空时一并清掉探活结论,免得设置页对着不存在的自建源继续告警。
    await setAccount(PANSOU_HEALTH_SETTING_KEY, trimmed ? "ok" : "");
    updated.push("pansouBaseUrl");
  }

  if (input.prowlarr) {
    const { sameLlmOrigin, validateLlmEndpointUrl } = await import("../llm-endpoint-guard");
    const prevBaseURL = ((await repository.getAccountSetting(accountId, PROWLARR_BASE_URL_SETTING_KEY)) ?? "").trim();
    const nextBaseURL = input.prowlarr.baseURL !== undefined ? input.prowlarr.baseURL.trim() : undefined;
    if (nextBaseURL !== undefined && nextBaseURL) {
      const checked = validateLlmEndpointUrl(nextBaseURL);
      if (!checked.ok) {
        return { ok: false, field: "prowlarr.baseURL", message: checked.error };
      }
    }
    const originChanged =
      nextBaseURL !== undefined &&
      Boolean(
        (!nextBaseURL && prevBaseURL) ||
          (nextBaseURL && (!prevBaseURL || !sameLlmOrigin(nextBaseURL, prevBaseURL))),
      );
    if (originChanged) {
      await setAccount(PROWLARR_API_KEY_SETTING_KEY, "");
    }
    if (nextBaseURL !== undefined) {
      await setAccount(PROWLARR_BASE_URL_SETTING_KEY, nextBaseURL);
      updated.push("prowlarr.baseURL");
    }
    if (input.prowlarr.apiKey !== undefined) {
      await setAccount(PROWLARR_API_KEY_SETTING_KEY, input.prowlarr.apiKey.trim());
      updated.push("prowlarr.apiKey");
    } else if (originChanged) {
      updated.push("prowlarr.apiKey");
    }
  }

  if (input.tmdbApiKey !== undefined) {
    await setAccount(TMDB_API_KEY_SETTING_KEY, input.tmdbApiKey.trim());
    updated.push("tmdbApiKey");
  }

  if (input.push) {
    const { validatePushChannelInput } = await import("../llm-endpoint-guard");
    const isOwner = true;
    const validatedPush: Array<{ key: PushChannelKey; value: string }> = [];
    for (const key of PUSH_CHANNEL_KEYS) {
      const value = input.push[key];
      if (value !== undefined) {
        const trimmed = value.trim();
        if (trimmed) {
          const check = await validatePushChannelInput(key, trimmed, { isOwner, strictDns: false });
          if (!check.ok) {
            return { ok: false, field: `push.${key}`, message: check.message };
          }
        }
        validatedPush.push({ key, value: trimmed });
      }
    }
    for (const item of validatedPush) {
      await setAccount(`push_${item.key}`, item.value);
      updated.push(`push.${item.key}`);
    }
  }

  return { ok: true, updated };
}
