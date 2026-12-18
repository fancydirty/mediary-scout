import {
  normalizeDiscoveryBaseUrl,
  normalizeSelectionPreference,
  SELECTION_PREFERENCE_MAX_LENGTH,
} from "@media-track/workflow";
import {
  getWorkflowRepository,
  getAccountScopedSettings,
  getLlmConfig,
  resolveAgentModelConfig,
  getQualityPreference,
  getSelectionPreference,
  getPreferredLanguage,
  getDailySweepTimes,
  getProwlarrConfig,
  LLM_BASE_URL_SETTING_KEY,
  LLM_API_KEY_SETTING_KEY,
  LLM_MODEL_ID_SETTING_KEY,
  QUALITY_PREFERENCE_SETTING_KEY,
  SELECTION_PREFERENCE_SETTING_KEY,
  PREFERRED_LANGUAGE_SETTING_KEY,
  DAILY_SWEEP_TIMES_SETTING_KEY,
  DEFAULT_DAILY_SWEEP_TIME,
  writeAccountProwlarrConfig,
  TMDB_API_KEY_SETTING_KEY,
} from "../workflow-runtime";

import { listConnectorsForUi, type StoredConnectorItem } from "../connector-registry";
import { canManageCinema, getCinemaAccess, CINEMA_MANAGED_MESSAGE } from "../sync/access";

const PUSH_CHANNEL_KEYS = ["bark", "serverchan", "wecom", "webhook"] as const;
const PERSONAL_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  "qualityPreference", "selectionPreference", "preferredLanguage",
]);
type PushChannelKey = (typeof PUSH_CHANNEL_KEYS)[number];

export interface AgentConfigView {
  llm: { baseURL: string | null; modelId: string | null; apiKey: string | null };
  qualityPreference: string | undefined;
  selectionPreference: string | undefined;
  preferredLanguage: string | undefined;
  dailySweepTime: string;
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
  const repository = getWorkflowRepository();
  const settings = getAccountScopedSettings(accountId, repository);
  const { role, sharedTimes } = await getCinemaAccess(accountId, repository);
  const followsHost = role === "viewer" || role === "standby";
  const [llm, quality, selectionPreference, language, sweepTimes, prowlarr, storageRows, connectors] = await Promise.all([
    followsHost ? resolveAgentModelConfig(settings) : getLlmConfig(settings),
    getQualityPreference(settings),
    getSelectionPreference(settings),
    getPreferredLanguage(settings),
    sharedTimes ?? getDailySweepTimes(repository),
    getProwlarrConfig(settings),
    repository.listConnectedStorages(accountId),
    listConnectorsForUi(repository, accountId),
  ]);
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
    dailySweepTime: sweepTimes[0] ?? DEFAULT_DAILY_SWEEP_TIME,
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
  prowlarr?: { baseURL?: string; apiKey?: string };
  tmdbApiKey?: string;
  push?: Partial<Record<PushChannelKey, string>>;
}

export type AgentConfigWriteResult =
  | { ok: true; updated: string[] }
  | { ok: false; field: string; message: string; status?: 403 };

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
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, field: "", message: "请求体必须是 JSON 对象" };
  }
  const restrictedField = Object.keys(input).find((key) => !PERSONAL_CONFIG_FIELDS.has(key));
  if (restrictedField !== undefined && !(await canManageCinema(accountId, repository))) {
    return { ok: false, field: restrictedField, message: CINEMA_MANAGED_MESSAGE, status: 403 };
  }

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

  let nextSweepTimes: string[] | undefined;
  if (input.dailySweepTime !== undefined) {
    const time = input.dailySweepTime;
    if (typeof time !== "string" || !/^\d{2}:\d{2}$/.test(time)) {
      return { ok: false, field: "dailySweepTime", message: "时间格式应为 HH:MM" };
    }
    const [hours, minutes] = time.split(":").map(Number);
    if (hours! > 23 || minutes! > 59) {
      return { ok: false, field: "dailySweepTime", message: "时间超出范围" };
    }
    // The legacy field edits the slot that GET exposes. Keep every other active slot.
    const [, ...otherTimes] = await getDailySweepTimes(repository);
    if (otherTimes.includes(time)) {
      return { ok: false, field: "dailySweepTime", message: "该时间已用于另一个巡检时段" };
    }
    nextSweepTimes = [time, ...otherTimes].sort();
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

  if (nextSweepTimes) {
    await repository.setSetting(DAILY_SWEEP_TIMES_SETTING_KEY, JSON.stringify(nextSweepTimes));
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

  if (input.prowlarr && (input.prowlarr.baseURL !== undefined || input.prowlarr.apiKey !== undefined)) {
    const { validateLlmEndpointUrl } = await import("../llm-endpoint-guard");
    let baseURL = input.prowlarr.baseURL?.trim();
    if (baseURL) {
      const checked = validateLlmEndpointUrl(baseURL);
      if (!checked.ok) return { ok: false, field: "prowlarr.baseURL", message: checked.error };
      try { baseURL = normalizeDiscoveryBaseUrl(baseURL); } catch {
        return { ok: false, field: "prowlarr.baseURL", message: "请输入不带查询参数或片段的 Prowlarr 地址。" };
      }
    }
    try {
      const { endpointChanged } = await writeAccountProwlarrConfig(repository, accountId, {
        ...(baseURL !== undefined ? { baseURL } : {}),
        ...(input.prowlarr.apiKey !== undefined ? { apiKey: baseURL === "" ? "" : input.prowlarr.apiKey.trim() } : {}),
      });
      if (baseURL !== undefined) updated.push("prowlarr.baseURL");
      if (input.prowlarr.apiKey !== undefined || endpointChanged) updated.push("prowlarr.apiKey");
    } catch {
      return { ok: false, field: "prowlarr.baseURL", message: "无法保存 Prowlarr 配置，请检查地址后重试。" };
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
