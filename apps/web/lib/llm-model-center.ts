import { randomUUID } from "node:crypto";
import { z } from "zod";
import { fetchDistilledModelCatalog, sanitizeLlmApiKey, validateEndpointUrlStatic } from "@media-track/workflow";
import {
  FREE_LLM_PRESET, MAX_CUSTOM_HEADERS, MAX_CUSTOM_HEADER_NAME_LENGTH, MAX_CUSTOM_HEADER_VALUE_LENGTH,
  canonicalCustomHeadersEntries, evaluateModelCapability, isFreeLlmPreset, isModelGateBlocked,
  normalizeCustomHeaders, normalizeKiloModelId, type ModelGateVerdict,
} from "@media-track/workflow/model-gate-shared";
import { cueEndpointScope, maskLlmApiKey, resolveAndValidateLlmEndpoint, sameLlmOrigin } from "./llm-endpoint-guard";
import {
  LLM_PROVIDER_PRESETS, MAX_MODELS, MINIMAX_CHAT_BASE_URL, canServeAsFallback, canonicalLlmEndpoint, containsApiKey, detectLlmProviderPreset,
  activeModelRef, echoesCredential, echoesHeader, readModelStatus, sensitiveModelId, getKeylessKiloModelError, isMobileLlmCredential, routedModels, sameLlmEndpoint,
  type CustomHeadersIntent, type LlmConnectionDraft, type ModelCenterChange, type ModelCenterView,
  type ModelChoice, type ModelProbe, type ModelRef, type ModelRouting, type ProviderConnection,
} from "./llm-providers";
import {
  CENTER_SETTING, LEGACY_BACKUP, SECRET_PREFIX, ModelCenterError, commitModelSettings, conflict, hasModelKeyStore,
  keyDigest, readCredentialPayload, unavailable, withModelKey, type ModelRepository, type PendingCredential, type StoredConnection,
} from "./llm-vault";
import { isDemoMode } from "./demo-mode";
import { managedFor, wakeProgressSync } from "./sync/v2-access";
import { seal, unseal } from "./sync/v2-protection";

export const LLM_BASE_URL_SETTING_KEY = "llm_base_url";
export const LLM_API_KEY_SETTING_KEY = "llm_api_key";
export const LLM_MODEL_ID_SETTING_KEY = "llm_model_id";
export const LLM_KILO_KEY_BINDING_SETTING_KEY = "llm_kilo_key_binding";
export const LEGACY_MINIMAX_ANTHROPIC_BASE_URL = "https://api.minimax.cn/anthropic/v1";
export const kiloKeyBinding = (apiKey: string) => keyDigest(sanitizeLlmApiKey(apiKey));
export { MAX_MODELS, MINIMAX_CHAT_BASE_URL };
const MAX_INDEX_BYTES = 256 * 1024;
const revision = z.number().int().nonnegative();
const id = z.uuid();
const text = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\x00-\x1f\x7f]+$/);
const storedProtocol = z.enum(["openai-compatible", "anthropic"]);
const headerNames = z.array(text(MAX_CUSTOM_HEADER_NAME_LENGTH)).max(MAX_CUSTOM_HEADERS);
export const modelIdSchema = text(256);
const modelRef = z.object({ connectionId: id, modelId: modelIdSchema }).strict();
const routing = z.object({
  defaultRef: modelRef.nullable(), enabled: z.boolean(), fallbackRef: modelRef.nullable(),
  overrides: z.object({ cue: modelRef.optional(), acquire: modelRef.optional(), fast: modelRef.optional() }).strict(),
}).strict();
const choice = z.object({ modelId: modelIdSchema, enabled: z.boolean(), source: z.enum(["manual", "discovered", "preset", "legacy"]) });
const probe = z.object({
  ok: z.boolean(), latencyMs: revision, at: revision, error: text(64).optional(),
  context: revision.optional(), vision: z.boolean().optional(),
}).strict();
const common = { presetId: text(64), displayName: text(64) };
const stored = z.object({
  ...common, connectionId: id, baseURL: text(2048), protocol: storedProtocol, secretRef: id.nullable(), credentialRev: revision,
  hasApiKey: z.boolean(), apiKeyMask: text(24).nullable(), updatedAt: revision, legacy: z.literal(true).optional(),
  legacyProtocol: z.literal("anthropic").optional(),
  legacyBaseURL: text(2048).optional(),
  customHeaderNames: headerNames.optional(),
  shareWithMobile: z.boolean().optional(),
  mobileKeyIncompatible: z.literal(true).optional(),
  models: z.array(choice.extend({ probe: probe.optional() }).strict()).max(MAX_MODELS),
}).strict();
const index = z.object({
  v: z.literal(1), revision, connections: z.array(stored).max(40), routing, needsConfirmation: z.literal(true).optional(), legacyBackupRef: id.optional(),
}).strict();
const customHeadersSchema = z.record(z.string().max(MAX_CUSTOM_HEADER_NAME_LENGTH), z.string().max(MAX_CUSTOM_HEADER_VALUE_LENGTH));
export const draftSchema = z.object({
  expectedRevision: revision, connectionId: id.optional(), presetId: text(64).optional(), baseURL: z.string().max(2048),
  protocol: z.literal("openai-compatible").optional(),
  credential: z.enum(["keep", "replace", "clear"]), apiKey: z.string().max(8192).optional(),
  customHeadersIntent: z.enum(["keep", "replace", "clear"]).optional(),
  customHeaders: customHeadersSchema.optional(),
  keylessKilo: z.boolean().optional(),
});
const changeSchema = z.discriminatedUnion("op", [
  draftSchema.extend({ ...common, op: z.literal("save"), activate: z.boolean().optional(), activateModelId: modelIdSchema.optional(),
    models: z.array(choice.extend({ proof: z.string().max(2048).optional() }).strict()).max(MAX_MODELS) }).strict(),
  z.object({ op: z.literal("route"), expectedRevision: revision, routing }).strict(),
  z.object({ op: z.literal("delete"), expectedRevision: revision, connectionId: id }).strict(),
  z.object({ op: z.literal("free"), expectedRevision: revision }).strict(),
]);

interface ModelIndex {
  v: 1;
  revision: number;
  connections: StoredConnection[];
  routing: ModelRouting;
  needsConfirmation?: true;
  legacyBackupRef?: string;
}
export interface CenterSnapshot { raw: string | null; state: ModelIndex }
const emptyIndex = (): ModelIndex => ({ v: 1, revision: 0, connections: [],
  routing: { enabled: false, overrides: {}, defaultRef: null, fallbackRef: null } });

export function getConnection(state: ModelIndex, connectionId: string) {
  const connection = state.connections.find(c => c.connectionId === connectionId);
  if (!connection) throw new ModelCenterError("找不到这条服务商连接，请刷新后重试。");
  return connection;
}

export function getEnabledConnection(state: ModelIndex, ref: ModelRef) {
  const c = getConnection(state, ref.connectionId);
  if (!c.models.some(m => m.modelId === ref.modelId && m.enabled)) {
    throw new ModelCenterError("正在使用的模型必须保持启用，请先切换相关路由。");
  }
  return c;
}

function hasSecret(c: Pick<StoredConnection, "hasApiKey" | "customHeaderNames">) {
  return c.hasApiKey || (c.customHeaderNames?.length ?? 0) > 0;
}

function uniqueDisplayName(desired: string, used: Set<string>) {
  let candidate = desired;
  for (let i = 2; used.has(candidate); i++) candidate = `${desired} ${i}`;
  used.add(candidate);
  return candidate;
}

function normalizeLegacyConnection(
  raw: z.infer<typeof stored>,
  usedNames: Set<string>,
): { connection: StoredConnection; migrated: boolean } {
  const {
    shareWithMobile: _retiredShare,
    legacyProtocol: rawLegacyProtocol,
    legacyBaseURL: rawLegacyBaseURL,
    customHeaderNames: rawCustomHeaderNames,
    ...rest
  } = raw;
  let presetId = rest.presetId;
  let displayName = rest.displayName;
  let baseURL = rest.baseURL;
  let legacyProtocol = rawLegacyProtocol;
  let legacyBaseURL = rawLegacyBaseURL;
  const migratedFromAnthropicProtocol = rest.protocol === "anthropic";
  if (migratedFromAnthropicProtocol) {
    legacyProtocol = "anthropic";
  }
  if (presetId === "kimi-coding") {
    presetId = "custom";
    if (displayName === "Kimi Coding Plan") {
      displayName = uniqueDisplayName("我的 Kimi", usedNames);
    } else {
      usedNames.add(displayName);
    }
  } else {
    usedNames.add(displayName);
  }
  const migratedMinimaxUrl =
    migratedFromAnthropicProtocol &&
    presetId === "minimax" &&
    canonicalLlmEndpoint(baseURL) === LEGACY_MINIMAX_ANTHROPIC_BASE_URL;
  if (migratedMinimaxUrl) {
    if (!legacyBaseURL) legacyBaseURL = baseURL;
    baseURL = MINIMAX_CHAT_BASE_URL;
  }
  const migrated = migratedFromAnthropicProtocol || migratedMinimaxUrl;
  const models = migrated
    ? rest.models.map(({ probe: _staleProbe, ...m }) => m)
    : rest.models;
  const connection: StoredConnection = {
    ...rest,
    presetId,
    displayName,
    baseURL,
    protocol: "openai-compatible",
    models,
    ...(rawCustomHeaderNames?.length ? { customHeaderNames: rawCustomHeaderNames } : {}),
    ...(legacyProtocol ? { legacyProtocol } : {}),
    ...(legacyBaseURL ? { legacyBaseURL } : {}),
  } as StoredConnection;
  return { connection, migrated };
}

function checkIndex(state: ModelIndex) {
  if (!index.safeParse(state).success || new Set(state.connections.map(c => c.connectionId)).size !== state.connections.length) {
    throw new ModelCenterError("模型配置无效或超出容量限制。");
  }
  for (const c of state.connections) {
    const names = c.customHeaderNames ?? [];
    if (names.length > MAX_CUSTOM_HEADERS ||
        !normalizeCustomHeaders(Object.fromEntries(names.map(name => [name, "x"]))).ok ||
        hasSecret(c) !== !!c.secretRef || canonicalLlmEndpoint(c.baseURL) !== c.baseURL ||
        new Set(c.models.map(m => m.modelId)).size !== c.models.length ||
        (c.presetId === "kilo-free" && (hasSecret(c) || c.baseURL !== FREE_LLM_PRESET.baseURL || c.protocol !== "openai-compatible"))) {
      throw new ModelCenterError("请检查连接地址和模型列表。");
    }
  }
  for (const ref of routedModels(state.routing)) getEnabledConnection(state, ref);
  const standby = state.routing.fallbackRef;
  if (standby) {
    const c = getEnabledConnection(state, standby);
    if (!c.models.some(m => m.modelId === standby.modelId && canServeAsFallback(c, m))) {
      throw new ModelCenterError("请选择已实测通过的备用模型。");
    }
  }
}

function parseIndex(raw: string): ModelIndex {
  try {
    if (Buffer.byteLength(raw) > MAX_INDEX_BYTES) throw new Error();
    const parsed = index.parse(JSON.parse(raw));
    const usedNames = new Set(parsed.connections
      .filter(c => !(c.presetId === "kimi-coding" && c.displayName === "Kimi Coding Plan"))
      .map(c => c.displayName));
    const migratedIds = new Set<string>();
    const connections = parsed.connections.map(c => {
      const result = normalizeLegacyConnection(c, usedNames);
      if (result.migrated) migratedIds.add(result.connection.connectionId);
      return result.connection;
    });
    const routingState = { ...parsed.routing };
    if (routingState.fallbackRef && migratedIds.has(routingState.fallbackRef.connectionId)) {
      const fallbackConn = connections.find(c => c.connectionId === routingState.fallbackRef!.connectionId);
      const fallbackModel = fallbackConn?.models.find(m => m.modelId === routingState.fallbackRef!.modelId);
      if (!fallbackConn || !fallbackModel || !canServeAsFallback(fallbackConn, fallbackModel)) {
        routingState.fallbackRef = null;
      }
    }
    const state: ModelIndex = {
      ...parsed,
      connections,
      routing: routingState,
    } as ModelIndex;
    checkIndex(state);
    return state;
  } catch { throw new ModelCenterError("本机模型配置损坏，请恢复备份。"); }
}

/** Construct the RSC / JSON projection explicitly. Never spread the vault row. */
export function modelCenterView(state: ModelIndex): ModelCenterView {
  return {
    revision: state.revision, routing: state.routing,
    connections: state.connections.map((c): ProviderConnection => ({
      connectionId: c.connectionId, presetId: c.presetId, displayName: c.displayName,
      baseURL: c.baseURL, protocol: "openai-compatible", hasApiKey: c.hasApiKey, apiKeyMask: c.apiKeyMask,
      ...(c.customHeaderNames?.length ? { customHeaderNames: [...c.customHeaderNames] } : {}),
      ...(c.mobileKeyIncompatible && c.hasApiKey ? { mobileKeyIncompatible: true } : {}),
      models: c.models, updatedAt: c.updatedAt, credentialRev: c.credentialRev,
    })),
    ...(state.needsConfirmation ? { needsConfirmation: true } : {}),
  };
}

type CheckedConnection = {
  connection: StoredConnection;
  endpoint: Awaited<ReturnType<typeof resolveAndValidateLlmEndpoint>>;
};

/** Display-only classification. Reuse validation for this exact save.
 * Sync rechecks independently at publication. */
async function withCueEndpointScope(view: ModelCenterView, checked?: CheckedConnection) {
  const cue = activeModelRef(view.routing, "cue");
  const provider = view.connections.find(c => c.connectionId === cue?.connectionId);
  if (provider && provider.presetId !== "kilo-free") {
    const scope = await cueEndpointScope(provider.baseURL, checked?.connection.baseURL === provider.baseURL ? checked.endpoint : undefined);
    if (scope !== "public") view.cueEndpointScope = scope;
  }
  return view;
}

/** Older vaults may contain IDs that echo a credential. Never serialize
 * those IDs, including via routing. Keep the stored configuration intact. */
async function inspectModelCenter(repo: ModelRepository, accountId: string, state: ModelIndex): Promise<ModelCenterView> {
  const view = modelCenterView(state);
  await Promise.all(state.connections.map(async (c, i) => {
    const display = view.connections[i]!;
    try {
      const { apiKey, customHeaders } = await readCredentialPayload(repo, accountId, c);
      if (apiKey && !isMobileLlmCredential(apiKey)) display.mobileKeyIncompatible = true;
      if (echoesCredential(c.displayName, apiKey) || echoesHeader(c.displayName, customHeaders)) {
        display.displayName = "模型连接";
        view.incomplete = true;
      }
      display.models = c.models.filter(m => !sensitiveModelId(m.modelId, c.baseURL, apiKey, customHeaders));
    } catch {
      display.displayName = "模型连接";
      display.models = [];
      display.modelsUnavailable = true;
    }
    if (display.models.length !== c.models.length || display.modelsUnavailable) {
      display.modelsUnavailable = true;
      view.incomplete = true;
    }
  }));
  if (view.incomplete) {
    // Revisions accepted by the write API are nonnegative. A restored
    // credential need not bump the index, so a partial read must never
    // hand out the revision that could later authorize replacing the list.
    view.revision = -1;
    view.needsConfirmation = true;
    const visible = (ref: ModelRef | null) => ref && view.connections.some(c =>
      c.connectionId === ref.connectionId && c.models.some(m => m.modelId === ref.modelId));
    const { defaultRef, overrides, fallbackRef, enabled } = state.routing;
    view.routing = { enabled, defaultRef: visible(defaultRef) ? defaultRef : null,
      fallbackRef: visible(fallbackRef) ? fallbackRef : null,
      overrides: Object.fromEntries(Object.entries(overrides).filter(([, ref]) => visible(ref))) };
    if (defaultRef && !view.routing.defaultRef) view.inheritedUnavailable = true;
    const storedCue = activeModelRef(state.routing, "cue");
    if (storedCue && !visible(storedCue)) return { ...view, cueEndpointScope: "unavailable" };
  }
  return view;
}

export async function loadModelCenterView(repo: ModelRepository, accountId: string, state: ModelIndex) {
  const view = await inspectModelCenter(repo, accountId, state);
  return view.cueEndpointScope === "unavailable" ? view : withCueEndpointScope(view);
}

function newConnection(baseURL: string, model: string, apiKey: string, legacy = false): StoredConnection {
  const normalizedBaseURL = canonicalLlmEndpoint(baseURL) ?? baseURL;
  const detected = detectLlmProviderPreset(normalizedBaseURL);
  const preset = detected.noApiKey && !isFreeLlmPreset({ baseURL: normalizedBaseURL, modelId: model, apiKey })
    ? detectLlmProviderPreset("") : detected;
  return {
    connectionId: randomUUID(), presetId: preset.id, baseURL: normalizedBaseURL, protocol: "openai-compatible",
    displayName: echoesCredential(preset.label, apiKey) ? "模型连接" : preset.label,
    credentialRev: 1, secretRef: apiKey ? randomUUID() : null, hasApiKey: !!apiKey, apiKeyMask: maskLlmApiKey(apiKey),
    ...(apiKey && !isMobileLlmCredential(apiKey) ? { mobileKeyIncompatible: true } : {}),
    updatedAt: Date.now(), ...(legacy ? { legacy: true } : {}),
    models: model ? [{ modelId: model, enabled: true, source: legacy ? "legacy" : "preset" }] : [],
  };
}

function addConnection(state: ModelIndex, c: StoredConnection) {
  const label = c.displayName;
  for (let i = 2; state.connections.some(other => other.displayName === c.displayName); i++) c.displayName = label + " " + i;
  state.connections.push(c);
}

function chooseFree(state: ModelIndex) {
  const { baseURL, modelId } = FREE_LLM_PRESET;
  let c = state.connections.find(row => row.presetId === "kilo-free" && row.models.some(m => m.modelId === modelId && m.enabled));
  if (!c) {
    c = newConnection(baseURL, modelId, "");
    addConnection(state, c);
  }
  state.routing.defaultRef = { connectionId: c.connectionId, modelId };
}

async function persist(repo: ModelRepository, accountId: string, snapshot: CenterSnapshot,
  pending?: PendingCredential, backup?: string, clearConfirmation = false) {
  const { state, raw } = snapshot;
  state.revision++;
  const retireBackup = state.legacyBackupRef && !state.connections.some(c => c.secretRef === state.legacyBackupRef);
  if (retireBackup) delete state.legacyBackupRef;
  if (!raw && state.needsConfirmation && !backup) {
    // A partial old slot cannot be activated. Preserve it encrypted before
    // clearing the compatibility aliases, even if the first edit selects Kilo.
    const legacy = await Promise.all([LLM_BASE_URL_SETTING_KEY, LLM_MODEL_ID_SETTING_KEY, LLM_API_KEY_SETTING_KEY,
      LLM_KILO_KEY_BINDING_SETTING_KEY].map(name => repo.getAccountSetting(accountId, name)));
    backup = await withModelKey(repo, accountId, true, (key, purpose) => seal(key, purpose(["incomplete"]), legacy));
  }
  if (clearConfirmation) delete state.needsConfirmation;
  checkIndex(state);
  const value = JSON.stringify(state);
  if (Buffer.byteLength(value) > MAX_INDEX_BYTES) throw new ModelCenterError("模型配置过大，请减少候选模型。");
  const ref = state.routing.defaultRef;
  const current = ref && getEnabledConnection(state, ref);
  // Only non-secret display aliases survive for 1.x readers (including /model).
  const entries = [
    { key: CENTER_SETTING, value },
    { key: LLM_BASE_URL_SETTING_KEY, value: current?.baseURL ?? "" },
    { key: LLM_MODEL_ID_SETTING_KEY, value: ref?.modelId ?? "" },
    { key: LLM_API_KEY_SETTING_KEY, value: "" }, { key: LLM_KILO_KEY_BINDING_SETTING_KEY, value: "" },
  ];
  if (backup || retireBackup) entries.push({ key: LEGACY_BACKUP, value: backup ?? "" });
  if (raw) {
    for (const old of parseIndex(raw).connections) {
      if (old.secretRef && !state.connections.some(c => c.secretRef === old.secretRef)) {
        entries.push({ key: SECRET_PREFIX + old.secretRef, value: "" });
      }
    }
  }
  await commitModelSettings(repo, accountId, raw, entries, pending);
  wakeProgressSync(repo, accountId);
  return { raw: value, state };
}

/** Both editors must see the same revision as their first write. Keyless
 * legacy rows can migrate even if no credential store is mounted. */
export async function readEditorModelCenter(repo: ModelRepository, accountId: string) {
  const migrate = hasModelKeyStore() || !await repo.getAccountSetting(accountId, LLM_API_KEY_SETTING_KEY);
  return readModelCenter(repo, accountId, migrate);
}

export async function readModelCenter(repo: ModelRepository, accountId: string, migrate = true): Promise<CenterSnapshot> {
  const read = (name: string) => repo.getAccountSetting(accountId, name);
  const raw = await read(CENTER_SETTING);
  if (raw !== null) return { raw, state: parseIndex(raw) };
  const state = emptyIndex();
  const service = managedFor(repo);
  if (!migrate || isDemoMode() || service?.attached && service.role !== "host" || !repo.compareAndSetAccountSettingsBatch) {
    return { raw, state };
  }
  const [base, model, key, binding] = await Promise.all([
    read(LLM_BASE_URL_SETTING_KEY), read(LLM_MODEL_ID_SETTING_KEY), read(LLM_API_KEY_SETTING_KEY), read(LLM_KILO_KEY_BINDING_SETTING_KEY),
  ]);
  // Never migrate global/environment credentials to a personal profile.
  if (![base, model, key, binding].some(v => v?.trim())) return { raw, state };
  const rawBaseURL = canonicalLlmEndpoint(base ?? "");
  const baseURL = rawBaseURL === LEGACY_MINIMAX_ANTHROPIC_BASE_URL ? MINIMAX_CHAT_BASE_URL : rawBaseURL;
  const normalized = normalizeKiloModelId(baseURL ?? "", model ?? "");
  const bound = !!key && binding === kiloKeyBinding(key);
  const apiKey = baseURL && bound === sameLlmOrigin(baseURL, FREE_LLM_PRESET.baseURL) ? key?.trim() ?? "" : "";
  if (!baseURL || !validateEndpointUrlStatic(baseURL).ok || !modelIdSchema.safeParse(normalized).success ||
      sensitiveModelId(normalized, baseURL, key?.trim() ?? "") ||
      (apiKey.length > 6 && (baseURL.includes(apiKey) || rawBaseURL?.includes(apiKey))) ||
      getKeylessKiloModelError(baseURL, normalized, apiKey)) {
    state.needsConfirmation = true;
    return { raw, state };
  }
  if (!hasModelKeyStore() && key) throw new ModelCenterError(unavailable);
  const c = newConnection(baseURL, normalized, apiKey, true);
  addConnection(state, c);
  state.routing.defaultRef = { connectionId: c.connectionId, modelId: normalized };
  if (key?.trim() && !apiKey) state.needsConfirmation = true;
  if (c.secretRef) state.legacyBackupRef = c.secretRef;
  const backup = key ? await withModelKey(repo, accountId, true, (k, purpose) =>
    seal(k, purpose(["legacy", c.connectionId]), { base, model, key, binding })) : undefined;
  try {
    return await persist(repo, accountId, { raw, state }, { connection: c, apiKey }, backup);
  } catch (error) {
    if (!(error instanceof ModelCenterError) || error.message !== conflict) throw error;
    return readModelCenter(repo, accountId, false);
  }
}

export function checkRevision(state: ModelIndex, expected: number) {
  if (state.revision !== expected) throw new ModelCenterError(conflict);
}

/** Shared by save, discovery and the synthetic tool probe. No account/global
 * fallback when the caller is creating a new connection. */
export async function resolveConnectionDraft(repo: ModelRepository, accountId: string, draft: LlmConnectionDraft,
  snapshot?: CenterSnapshot) {
  const { state } = snapshot ?? await readModelCenter(repo, accountId);
  checkRevision(state, draft.expectedRevision);
  const previous = draft.connectionId ? getConnection(state, draft.connectionId) : undefined;
  const keyless = draft.keylessKilo || previous?.presetId === "kilo-free";
  const baseURL = keyless ? FREE_LLM_PRESET.baseURL : canonicalLlmEndpoint(draft.baseURL);
  if (!baseURL || !validateEndpointUrlStatic(baseURL).ok) throw new ModelCenterError("请填写安全、完整的接口地址，不能包含凭据或查询参数。", "llm.baseURL");
  const same = !!previous && sameLlmEndpoint(baseURL, previous.baseURL);
  const headerIntent: CustomHeadersIntent = keyless
    ? "clear"
    : draft.customHeadersIntent ?? (draft.customHeaders !== undefined ? "replace" : "keep");
  const needSavedKey = !keyless && draft.credential === "keep" && !!previous?.hasApiKey;
  const needSavedHeaders = !keyless && headerIntent === "keep" && !!previous?.customHeaderNames?.length;
  if ((needSavedKey || needSavedHeaders) && !same) {
    throw new ModelCenterError("服务地址已改变，请重新填写密钥或请求头，或明确清除。", needSavedKey ? "llm.apiKey" : "llm.customHeaders");
  }
  const savedPayload = (needSavedKey || needSavedHeaders) && previous?.secretRef
    ? await readCredentialPayload(repo, accountId, previous)
    : undefined;
  let apiKey = "";
  if (!keyless) {
    if (draft.credential === "replace") {
      apiKey = sanitizeLlmApiKey(draft.apiKey ?? "");
      if (!apiKey || !/^[\x21-\x7e]+$/.test(apiKey) || apiKey.includes("***")) throw new ModelCenterError("请填入完整的新 API Key。", "llm.apiKey");
    } else if (needSavedKey) {
      apiKey = savedPayload?.apiKey ?? "";
    }
  }
  let customHeaders: Record<string, string> = {};
  if (!keyless) {
    if (headerIntent === "replace") {
      const checkedHeaders = normalizeCustomHeaders(draft.customHeaders ?? {});
      if (!checkedHeaders.ok) throw new ModelCenterError(checkedHeaders.error, "llm.customHeaders");
      customHeaders = checkedHeaders.headers;
    } else if (needSavedHeaders) {
      customHeaders = savedPayload?.customHeaders ?? {};
    }
  }
  return { baseURL, protocol: "openai-compatible" as const, apiKey, customHeaders, headerIntent, previous, same };
}

type ResolvedDraft = Awaited<ReturnType<typeof resolveConnectionDraft>>;
function probeBinding(draft: LlmConnectionDraft, resolved: ResolvedDraft, model: string) {
  const headersDigest = keyDigest(JSON.stringify(canonicalCustomHeadersEntries(resolved.customHeaders)));
  return ["probe", draft.expectedRevision, draft.connectionId ?? null, resolved.baseURL, "openai-compatible",
    model, keyDigest(resolved.apiKey), headersDigest];
}

/** A short-lived, opaque receipt prevents client-supplied 'ok' flags, swapped
 * keys, or a stale discovery response from enabling an untested model. */
export async function issueProbeProof(repo: ModelRepository, accountId: string, draft: LlmConnectionDraft,
  resolved: ResolvedDraft, model: string, result: ModelProbe) {
  return withModelKey(repo, accountId, true, (key, purpose) =>
    seal(key, purpose(probeBinding(draft, resolved, model)), result));
}

export function assertCapable(verdict: ModelGateVerdict) {
  if (isModelGateBlocked(verdict)) throw new ModelCenterError("该模型未通过能力门禁，无法启用。" + verdict.summary, "llm.modelId");
}

async function ensureCompleteView(repo: ModelRepository, accountId: string, state: ModelIndex) {
  const view = await inspectModelCenter(repo, accountId, state);
  if (view.incomplete) throw new ModelCenterError("模型配置无法完整读取，请检查本机密钥和配置。");
  return view;
}

export async function updateModelCenter(repo: ModelRepository, accountId: string, input: ModelCenterChange) {
  const parsed = changeSchema.safeParse(input);
  if (!parsed.success) throw new ModelCenterError("请检查连接名称、模型列表和配置版本。");
  const command = parsed.data as ModelCenterChange;
  const snapshot = await readModelCenter(repo, accountId);
  const { state } = snapshot;
  checkRevision(state, command.expectedRevision);
  let pending: PendingCredential | undefined;
  // A stale form or agent cannot write a partial projection over an intact
  // routing table. Check before mutating the snapshot, including route edits.
  const before = await ensureCompleteView(repo, accountId, state);
  let validated: CheckedConnection | undefined;
  switch (command.op) {
    case "route":
      state.routing = command.routing;
      break;
    case "free":
      chooseFree(state);
      break;
    case "delete":
      getConnection(state, command.connectionId);
      if (routedModels(state.routing).some(r => r.connectionId === command.connectionId)) {
        throw new ModelCenterError("连接仍在通用模型或用途分配中使用，请先切换相关路由。");
      }
      state.connections = state.connections.filter(c => c.connectionId !== command.connectionId);
      break;
    case "save": {
      const preset = LLM_PROVIDER_PRESETS.find(p => p.id === command.presetId);
      if (!preset || !!preset.noApiKey !== !!command.keylessKilo) throw new ModelCenterError("请检查服务商预设。");
      const draft = await resolveConnectionDraft(repo, accountId, command, snapshot);
      const { baseURL, apiKey, customHeaders, headerIntent, previous, same } = draft;
      if (previous && previous.presetId !== preset.id) {
        throw new ModelCenterError("请新增服务商连接，或直接切换已启用的模型。");
      }
      if (previous?.models.length && !command.models.length) throw new ModelCenterError("请至少保留一个模型，或单独移除连接。");
      if (state.connections.some(c => c.connectionId !== command.connectionId && c.displayName === command.displayName)) {
        throw new ModelCenterError("这个连接名称已使用，请换一个。");
      }
      const headerNamesList = Object.keys(customHeaders).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
      const headerValues = Object.values(customHeaders);
      // Check the public form of every ID, including disabled legacy aliases.
      const ids = command.models.map(m => normalizeKiloModelId(baseURL, m.modelId));
      const publicFields = [baseURL, ...headerNamesList];
      if (apiKey && (publicFields.some(s => containsApiKey(s, apiKey)) ||
          echoesCredential(command.displayName, apiKey) || ids.some(id => echoesCredential(id, apiKey)))) {
        throw new ModelCenterError("请勿把密钥放进名称、地址、模型 ID 或请求头名称。");
      }
      if (headerValues.some(val => val.length > 6 && [baseURL, ...headerNamesList].some(s => s.includes(val))) ||
          echoesHeader(command.displayName, customHeaders) || ids.some(id => echoesHeader(id, customHeaders))) {
        throw new ModelCenterError("请勿把请求头敏感值放进名称、地址、模型 ID 或请求头名称。");
      }
      if (ids.some(id => sensitiveModelId(id, baseURL, apiKey, customHeaders))) {
        throw new ModelCenterError("请检查模型 ID，不能包含地址或凭据。", "llm.modelId");
      }
      // resolveConnectionDraft already enforces static validity. Timeout is
      // an unverified DNS result; publication still requires its own lookup.
      const checked = await readModelStatus(resolveAndValidateLlmEndpoint(baseURL)) ??
        { ok: false, reason: "dns_failed", error: "暂时无法验证模型地址。" } as const;
      if (!checked.ok && checked.reason !== "dns_failed") throw new ModelCenterError(checked.error, "llm.baseURL");
      const keepKey = same && (command.credential === "keep" && !command.keylessKilo || !previous?.hasApiKey && !apiKey);
      const keepHeaders = same && (headerIntent === "keep" && !command.keylessKilo || !(previous?.customHeaderNames?.length) && headerNamesList.length === 0);
      const keep = keepKey && keepHeaders;
      // Load the vault key once for the entire batch of probe receipts.
      const verifiedProofs = new Map<number, ModelProbe>();
      if (command.models.some(item => item.proof)) {
        await withModelKey(repo, accountId, false, (key, purpose) => {
          for (let i = 0; i < command.models.length; i++) {
            const item = command.models[i]!;
            if (!item.proof) continue;
            const model = ids[i]!;
            try {
              const result = probe.parse(unseal(key, purpose(probeBinding(command, draft, model)), item.proof)) as ModelProbe;
              if (result.at > Date.now() || Date.now() - result.at > 30 * 60_000) throw new Error();
              verifiedProofs.set(i, result);
            } catch { throw new ModelCenterError("实测结果已失效，请用本次配置重新实测。"); }
          }
        });
      }
      let catalog: Awaited<ReturnType<typeof fetchDistilledModelCatalog>> | undefined;
      const models: ModelChoice[] = [];
      for (let i = 0; i < command.models.length; i++) {
        const item = command.models[i]!;
        const model = ids[i]!;
        const existing = keep && previous?.models.find(m => m.modelId === model);
        const evidence = item.proof ? verifiedProofs.get(i)
          : existing ? existing.probe : undefined;
        if (item.enabled) {
          const error = getKeylessKiloModelError(baseURL, model, apiKey);
          if (error) throw new ModelCenterError(error, "llm.modelId");
          const builtIn = isFreeLlmPreset({ baseURL, modelId: model, apiKey }) && model === FREE_LLM_PRESET.modelId;
          if (!existing || !existing.enabled || item.proof) {
            catalog ??= await fetchDistilledModelCatalog({ timeoutMs: 2500 });
            assertCapable(evaluateModelCapability({ baseURL, modelId: model, catalog }));
            if (!builtIn && (!item.proof || !evidence?.ok || !checked.ok)) throw new ModelCenterError("请先实测连通与工具能力，通过后再启用。");
          }
        }
        let source: ModelChoice["source"];
        if (existing) source = existing.source;
        else if (item.source === "legacy") source = "manual";
        else source = item.source;
        models.push({ modelId: model, enabled: item.enabled, source, ...(evidence ? { probe: evidence } : {}) });
      }
      const needsVaultSecret = !!apiKey || headerNamesList.length > 0;
      let secretRef: string | null = null;
      if (keep && previous) secretRef = previous.secretRef;
      else if (needsVaultSecret) secretRef = randomUUID();
      const c: StoredConnection = {
        connectionId: previous?.connectionId ?? randomUUID(), presetId: preset.id, displayName: command.displayName,
        baseURL, protocol: "openai-compatible", hasApiKey: !!apiKey, apiKeyMask: maskLlmApiKey(apiKey), models,
        ...(headerNamesList.length ? { customHeaderNames: headerNamesList } : {}),
        ...(apiKey && !isMobileLlmCredential(apiKey) ? { mobileKeyIncompatible: true } : {}),
        ...(keep && previous?.legacyProtocol ? { legacyProtocol: previous.legacyProtocol } : {}),
        ...(keep && previous?.legacyBaseURL ? { legacyBaseURL: previous.legacyBaseURL } : {}),
        credentialRev: (previous?.credentialRev ?? 0) + (keep ? 0 : 1),
        secretRef,
        updatedAt: Date.now(),
      };
      validated = { connection: c, endpoint: checked };
      if (previous) state.connections[state.connections.indexOf(previous)] = c;
      else state.connections.push(c);
      if (command.activate) {
        let activeModel: ModelChoice | undefined;
        if (command.activateModelId !== undefined) {
          const targetId = normalizeKiloModelId(baseURL, command.activateModelId);
          activeModel = models.find(m => m.modelId === targetId && m.enabled);
          if (!activeModel) throw new ModelCenterError("指定激活的模型不存在或未启用。", "llm.modelId");
          const targetIdx = models.indexOf(activeModel);
          const targetItem = command.models[targetIdx];
          const existingEnabled = keep && previous?.models.some(m => m.modelId === targetId && m.enabled);
          const builtIn = isFreeLlmPreset({ baseURL, modelId: targetId, apiKey }) && targetId === FREE_LLM_PRESET.modelId;
          const freshPassed = Boolean(targetItem?.proof && activeModel.probe?.ok);
          const keptHealthy = existingEnabled && activeModel.probe?.ok !== false;
          if (!builtIn && !freshPassed && !keptHealthy) {
            throw new ModelCenterError("请先实测指定激活的模型并通过。", "llm.modelId");
          }
        } else {
          const provedIdx = command.models.findIndex((item, idx) => item.enabled && item.proof && models[idx]?.probe?.ok);
          activeModel = provedIdx >= 0 ? models[provedIdx] : models.find(m => m.enabled);
        }
        if (!activeModel) throw new ModelCenterError("请先选择并测试一个可用模型。");
        const nextDefault: ModelRef = { connectionId: c.connectionId, modelId: activeModel.modelId };
        state.routing.defaultRef = nextDefault;
        const standby = state.routing.fallbackRef;
        if (standby && standby.connectionId === nextDefault.connectionId && standby.modelId === nextDefault.modelId) {
          const hasOtherOverride = state.routing.enabled && (["cue", "acquire", "fast"] as const).some(role => {
            const ov = state.routing.overrides[role];
            return !!ov && (ov.connectionId !== standby.connectionId || ov.modelId !== standby.modelId);
          });
          if (!hasOtherOverride) state.routing.fallbackRef = null;
        }
      }
      if (!keep && needsVaultSecret) {
        pending = { connection: c, apiKey, ...(headerNamesList.length ? { customHeaders } : {}) };
      }
      break;
    }
  }
  await persist(repo, accountId, snapshot, pending, undefined, command.op !== "delete");
  const view = modelCenterView(state);
  for (const c of view.connections) {
    if (c.connectionId !== validated?.connection.connectionId &&
        before.connections.some(old => old.connectionId === c.connectionId && old.mobileKeyIncompatible)) {
      c.mobileKeyIncompatible = true;
    }
  }
  return withCueEndpointScope(view, validated);
}

/** The old API can update its own legacy connection or point to an
 * existing model. It cannot replace the key on a model-center connection. */
export async function commitLegacyRoute(repo: ModelRepository, accountId: string, snapshot: CenterSnapshot,
  action: "free" | "inherit" | { baseURL: string; modelId: string; apiKey: string; keep: boolean; keyless: boolean }) {
  const { state } = snapshot;
  await ensureCompleteView(repo, accountId, state);
  if (typeof action === "string") {
    if (action === "free") chooseFree(state);
    else state.routing.defaultRef = null;
    await persist(repo, accountId, snapshot, undefined, undefined, true);
    return;
  }
  const { baseURL, modelId: model, apiKey } = action;
  if (sensitiveModelId(model, baseURL, apiKey)) throw new ModelCenterError("请勿把地址或密钥放进模型 ID。", "llm.modelId");
  const ref = state.routing.defaultRef;
  const existing = ref && getEnabledConnection(state, ref);
  const same = existing && sameLlmEndpoint(baseURL, existing.baseURL);
  const keep = same && action.keep;
  let pending: PendingCredential | undefined;
  let target: StoredConnection;
  const matchedKeyless = (action.keyless || (!apiKey && isFreeLlmPreset({ baseURL, modelId: model, apiKey })))
    ? state.connections.find(c => c.presetId === "kilo-free" && !c.hasApiKey &&
        c.models.some(m => m.modelId === model && m.enabled))
    : undefined;
  if (matchedKeyless) {
    target = matchedKeyless;
  } else if (keep && existing.models.some(m => m.modelId === model && m.enabled)) {
    target = existing;
  } else if (keep && existing.legacy) {
    // The old form can add a model to its own saved provider without a re-key.
    target = existing;
    const previous = target.models.find(m => m.modelId === model);
    if (previous) previous.enabled = true;
    else target.models.push({ modelId: model, enabled: true, source: "legacy" });
    target.updatedAt = Date.now();
  } else {
    if (keep && hasSecret(existing)) throw new ModelCenterError("请先在模型中心启用该模型，或为新连接填写密钥。");
    target = newConnection(baseURL, model, apiKey, true);
    if (same && existing.legacy && !action.keyless && !isFreeLlmPreset({ baseURL, modelId: model, apiKey }) &&
        !routedModels({ ...state.routing, defaultRef: null }).some(ref => ref.connectionId === existing.connectionId)) {
      target.connectionId = existing.connectionId;
      target.credentialRev = existing.credentialRev + 1;
      target.displayName = existing.displayName;
      target.models.push(...existing.models.filter(m => m.modelId !== model)
        .map(({ modelId, source }) => ({ modelId, source, enabled: false })));
      state.connections[state.connections.indexOf(existing)] = target;
    } else addConnection(state, target);
    if (apiKey) pending = { connection: target, apiKey };
  }
  // Rotation can retain the old display name and disabled choices. Check
  // the complete replacement before advancing the revision or sealing a key.
  if (apiKey && (echoesCredential(target.displayName, apiKey) ||
      target.models.some(m => echoesCredential(m.modelId, apiKey)))) {
    throw new ModelCenterError("服务商名称或模型 ID 中含有密钥，请先修改。");
  }
  state.routing.defaultRef = { connectionId: target.connectionId, modelId: model };
  await persist(repo, accountId, snapshot, pending, undefined, true);
}
