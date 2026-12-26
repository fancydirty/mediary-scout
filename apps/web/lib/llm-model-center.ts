import { randomUUID } from "node:crypto";
import { z } from "zod";
import { fetchDistilledModelCatalog, sanitizeLlmApiKey, validateEndpointUrlStatic } from "@media-track/workflow";
import {
  FREE_LLM_PRESET, evaluateModelCapability, isAnthropicBaseUrl, isFreeLlmPreset,
  isKimiCodingBaseUrl, isModelGateBlocked, normalizeKiloModelId, type ModelGateVerdict,
} from "@media-track/workflow/model-gate-shared";
import { maskLlmApiKey, resolveAndValidateLlmEndpoint, sameLlmOrigin } from "./llm-endpoint-guard";
import {
  LLM_PROVIDER_PRESETS, MAX_MODELS, canServeAsFallback, canonicalLlmEndpoint, containsApiKey, detectLlmProviderPreset,
  getKeylessKiloModelError, isMobileLlmCredential, routedModels, sameLlmEndpoint, type LlmConnectionDraft, type LlmProtocol,
  type ModelCenterChange, type ModelCenterView, type ModelChoice, type ModelProbe, type ModelRef, type ModelRouting,
  type ProviderConnection,
} from "./llm-providers";
import {
  CENTER_SETTING, LEGACY_BACKUP, SECRET_PREFIX, ModelCenterError, commitModelSettings, conflict, hasModelKeyStore,
  keyDigest, readCredential, unavailable, withModelKey, type ModelRepository, type PendingCredential, type StoredConnection,
} from "./llm-vault";
import { isDemoMode } from "./demo-mode";
import { managedFor, wakeProgressSync } from "./sync/v2-access";
import { seal, unseal } from "./sync/v2-protection";

export const LLM_BASE_URL_SETTING_KEY = "llm_base_url";
export const LLM_API_KEY_SETTING_KEY = "llm_api_key";
export const LLM_MODEL_ID_SETTING_KEY = "llm_model_id";
export const LLM_KILO_KEY_BINDING_SETTING_KEY = "llm_kilo_key_binding";
export const kiloKeyBinding = (apiKey: string) => keyDigest(sanitizeLlmApiKey(apiKey));
export const protocolFor = (base: string) => isAnthropicBaseUrl(base) ? "anthropic" as const : "openai-compatible" as const;
export { MAX_MODELS };
const MAX_INDEX_BYTES = 256 * 1024;
const revision = z.number().int().nonnegative();
const id = z.uuid();
const text = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\x00-\x1f\x7f]+$/);
const protocol = z.enum(["openai-compatible", "anthropic"]);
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
const common = { presetId: text(64), displayName: text(64), shareWithMobile: z.boolean() };
const stored = z.object({
  ...common, connectionId: id, baseURL: text(2048), protocol, secretRef: id.nullable(), credentialRev: revision,
  hasApiKey: z.boolean(), apiKeyMask: text(24).nullable(), updatedAt: revision, legacy: z.literal(true).optional(),
  mobileKeyIncompatible: z.literal(true).optional(),
  models: z.array(choice.extend({ probe: probe.optional() }).strict()).max(MAX_MODELS),
}).strict();
const index = z.object({
  v: z.literal(1), revision, connections: z.array(stored).max(40), routing, needsConfirmation: z.literal(true).optional(), legacyBackupRef: id.optional(),
}).strict();
export const draftSchema = z.object({
  expectedRevision: revision, connectionId: id.optional(), presetId: text(64).optional(), baseURL: z.string().max(2048), protocol,
  credential: z.enum(["keep", "replace", "clear"]), apiKey: z.string().max(8192).optional(),
  keylessKilo: z.boolean().optional(),
});
const changeSchema = z.discriminatedUnion("op", [
  draftSchema.extend({ ...common, op: z.literal("save"),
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

function checkIndex(state: ModelIndex) {
  if (!index.safeParse(state).success || new Set(state.connections.map(c => c.connectionId)).size !== state.connections.length) {
    throw new ModelCenterError("模型配置无效或超出容量限制。");
  }
  for (const c of state.connections) {
    if (c.hasApiKey !== !!c.secretRef || canonicalLlmEndpoint(c.baseURL) !== c.baseURL ||
        new Set(c.models.map(m => m.modelId)).size !== c.models.length ||
        (c.presetId === "kilo-free" && (c.hasApiKey || c.baseURL !== FREE_LLM_PRESET.baseURL || c.protocol !== "openai-compatible"))) {
      throw new ModelCenterError("请检查连接地址、协议和模型列表。");
    }
  }
  for (const ref of routedModels(state.routing)) getEnabledConnection(state, ref);
  const standby = state.routing.fallbackRef;
  if (standby) {
    const c = getEnabledConnection(state, standby);
    if (!c.models.some(m => m.modelId === standby.modelId && canServeAsFallback(c, m))) {
      throw new ModelCenterError("请选择已实测通过的回退模型。");
    }
  }
}

function parseIndex(raw: string): ModelIndex {
  try {
    if (Buffer.byteLength(raw) > MAX_INDEX_BYTES) throw new Error();
    const state = index.parse(JSON.parse(raw)) as ModelIndex;
    checkIndex(state);
    // The old migrator and slot writer inferred sharing from the URL. Only
    // an explicit editor save clears the legacy marker and records consent.
    for (const c of state.connections) if (c.legacy) c.shareWithMobile = false;
    return state;
  } catch { throw new ModelCenterError("本机模型配置损坏，请恢复备份。"); }
}

/** Construct the RSC / JSON projection explicitly. Never spread the vault row. */
export function modelCenterView(state: ModelIndex): ModelCenterView {
  return {
    revision: state.revision, routing: state.routing,
    connections: state.connections.map((c): ProviderConnection => ({
      connectionId: c.connectionId, presetId: c.presetId, displayName: c.displayName,
      baseURL: c.baseURL, protocol: c.protocol, hasApiKey: c.hasApiKey, apiKeyMask: c.apiKeyMask,
      ...(c.legacy && c.hasApiKey ? { mobileReviewRequired: true } : {}),
      ...(c.mobileKeyIncompatible && c.hasApiKey ? { mobileKeyIncompatible: true } : {}),
      shareWithMobile: c.shareWithMobile, models: c.models, updatedAt: c.updatedAt, credentialRev: c.credentialRev,
    })),
    ...(state.needsConfirmation ? { needsConfirmation: true } : {}),
  };
}

/** Annotate saved connections whose persisted key is incompatible with mobile
 * Cue without exposing the secret or mutating the index on read. */
export async function loadModelCenterView(
  repo: ModelRepository,
  accountId: string,
  state: ModelIndex,
): Promise<ModelCenterView> {
  const view = modelCenterView(state);
  if (!hasModelKeyStore()) return view;
  await Promise.all(state.connections.map(async (c, i) => {
    if (!c.hasApiKey || c.mobileKeyIncompatible) return;
    try {
      const secret = await readCredential(repo, accountId, c);
      if (!isMobileLlmCredential(secret)) {
        view.connections[i] = { ...view.connections[i]!, mobileKeyIncompatible: true };
      }
    } catch {
      // Leave unknown if the vault cannot be read here; save/sync still gate strictly.
    }
  }));
  return view;
}

function newConnection(baseURL: string, model: string, apiKey: string, legacy = false,
  requestedProtocol?: LlmProtocol): StoredConnection {
  const detected = detectLlmProviderPreset(baseURL);
  const preset = detected.noApiKey && !isFreeLlmPreset({ baseURL, modelId: model, apiKey })
    ? detectLlmProviderPreset("") : detected;
  const resolvedProtocol = preset.noApiKey ? "openai-compatible" : (requestedProtocol ?? protocolFor(baseURL));
  return {
    connectionId: randomUUID(), presetId: preset.id, displayName: preset.label, baseURL, protocol: resolvedProtocol,
    credentialRev: 1, secretRef: apiKey ? randomUUID() : null, hasApiKey: !!apiKey, apiKeyMask: maskLlmApiKey(apiKey),
    ...(apiKey && !isMobileLlmCredential(apiKey) ? { mobileKeyIncompatible: true } : {}),
    shareWithMobile: false, updatedAt: Date.now(), ...(legacy ? { legacy: true } : {}),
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
  const baseURL = canonicalLlmEndpoint(base ?? "");
  const normalized = normalizeKiloModelId(baseURL ?? "", model ?? "");
  const bound = !!key && binding === kiloKeyBinding(key);
  const apiKey = baseURL && bound === sameLlmOrigin(baseURL, FREE_LLM_PRESET.baseURL) ? key?.trim() ?? "" : "";
  if (!baseURL || !validateEndpointUrlStatic(baseURL).ok || !modelIdSchema.safeParse(normalized).success ||
      (apiKey && (baseURL.includes(apiKey) || normalized.includes(apiKey)) && apiKey.length > 6) ||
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

export function checkCodingPlan(baseURL: string, protocol: LlmProtocol, presetId?: string) {
  const url = new URL(baseURL);
  const coding = isKimiCodingBaseUrl(baseURL);
  if ((presetId === "kimi-coding" || url.hostname === "api.kimi.com" && /^\/coding(?:\/|$)/i.test(url.pathname)) &&
      (!coding || protocol !== "anthropic")) {
    throw new ModelCenterError("Kimi Coding Plan 仅支持官方订阅地址和 Anthropic Messages 协议。", "llm.baseURL");
  }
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
  const protocol = keyless ? "openai-compatible" : draft.protocol;
  if (!keyless) checkCodingPlan(baseURL, protocol, previous?.presetId ?? draft.presetId);
  const same = !!previous && sameLlmEndpoint(baseURL, previous.baseURL, protocol, previous.protocol);
  let apiKey = "";
  if (!keyless) {
    if (draft.credential === "replace") {
      apiKey = sanitizeLlmApiKey(draft.apiKey ?? "");
      if (!apiKey || !/^[\x21-\x7e]+$/.test(apiKey) || apiKey.includes("***")) throw new ModelCenterError("请填入完整的新 API Key。", "llm.apiKey");
    } else if (draft.credential === "keep" && previous?.hasApiKey) {
      if (!same) throw new ModelCenterError("地址或协议已改变，请重新填写 API Key 或明确清除。", "llm.apiKey");
      apiKey = await readCredential(repo, accountId, previous);
    }
  }
  return { baseURL, protocol, apiKey, previous, same };
}

type ResolvedDraft = Awaited<ReturnType<typeof resolveConnectionDraft>>;
function probeBinding(draft: LlmConnectionDraft, resolved: ResolvedDraft, model: string) {
  return ["probe", draft.expectedRevision, draft.connectionId ?? null, resolved.baseURL, resolved.protocol,
    model, keyDigest(resolved.apiKey)];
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

export async function updateModelCenter(repo: ModelRepository, accountId: string, input: ModelCenterChange) {
  const parsed = changeSchema.safeParse(input);
  if (!parsed.success) throw new ModelCenterError("请检查连接名称、模型列表和配置版本。");
  const command = parsed.data as ModelCenterChange;
  const snapshot = await readModelCenter(repo, accountId);
  const { state } = snapshot;
  checkRevision(state, command.expectedRevision);
  let pending: PendingCredential | undefined;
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
      const { baseURL, protocol, apiKey, previous, same } = draft;
      if (previous && previous.presetId !== preset.id) {
        throw new ModelCenterError("请新增服务商连接，或直接切换已启用的模型。");
      }
      if (previous?.models.length && !command.models.length) throw new ModelCenterError("请至少保留一个模型，或单独移除连接。");
      if (state.connections.some(c => c.connectionId !== command.connectionId && c.displayName === command.displayName)) {
        throw new ModelCenterError("这个连接名称已使用，请换一个。");
      }
      if (apiKey && [command.displayName, baseURL, ...command.models.map(m => m.modelId)].some(s => containsApiKey(s, apiKey))) {
        throw new ModelCenterError("请勿把密钥放进名称、地址或模型 ID。");
      }
      const checked = await resolveAndValidateLlmEndpoint(baseURL);
      if (!checked.ok && checked.reason !== "dns_failed") throw new ModelCenterError(checked.error, "llm.baseURL");
      const keep = same && (command.credential === "keep" && !command.keylessKilo || !previous?.hasApiKey && !apiKey);
      // Load the vault key once for the entire batch of probe receipts.
      const verifiedProofs = new Map<number, ModelProbe>();
      if (command.models.some(item => item.proof)) {
        await withModelKey(repo, accountId, false, (key, purpose) => {
          for (let i = 0; i < command.models.length; i++) {
            const item = command.models[i]!;
            if (!item.proof) continue;
            const model = normalizeKiloModelId(baseURL, item.modelId);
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
        const model = normalizeKiloModelId(baseURL, item.modelId);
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
        models.push({ modelId: model, enabled: item.enabled, source: existing ? existing.source :
          item.source === "legacy" ? "manual" : item.source, ...(evidence ? { probe: evidence } : {}) });
      }
      const c: StoredConnection = {
        connectionId: previous?.connectionId ?? randomUUID(), presetId: preset.id, displayName: command.displayName,
        baseURL, protocol, hasApiKey: !!apiKey, apiKeyMask: maskLlmApiKey(apiKey), models,
        ...(apiKey && !isMobileLlmCredential(apiKey) ? { mobileKeyIncompatible: true } : {}),
        credentialRev: (previous?.credentialRev ?? 0) + (keep ? 0 : 1),
        secretRef: keep && previous ? previous.secretRef : apiKey ? randomUUID() : null,
        shareWithMobile: command.shareWithMobile && !command.keylessKilo && (!previous || keep), updatedAt: Date.now(),
      };
      if (previous) state.connections[state.connections.indexOf(previous)] = c;
      else state.connections.push(c);
      if (!keep && apiKey) pending = { connection: c, apiKey };
      break;
    }
  }
  await persist(repo, accountId, snapshot, pending, undefined, command.op !== "delete");
  return modelCenterView(state);
}

/** The old API can update its own legacy connection or point to an
 * existing model. It cannot replace the key on a model-center connection. */
export async function commitLegacyRoute(repo: ModelRepository, accountId: string, snapshot: CenterSnapshot,
  action: "free" | "inherit" | { baseURL: string; modelId: string; apiKey: string; keep: boolean; keyless: boolean; protocol?: LlmProtocol }) {
  const { state } = snapshot;
  if (typeof action === "string") {
    if (action === "free") chooseFree(state);
    else state.routing.defaultRef = null;
    await persist(repo, accountId, snapshot, undefined, undefined, true);
    return;
  }
  const { baseURL, modelId: model, apiKey } = action;
  const ref = state.routing.defaultRef;
  const existing = ref && getEnabledConnection(state, ref);
  const requestedProtocol = action.keyless
    ? "openai-compatible"
    : action.protocol ?? (existing && sameLlmEndpoint(baseURL, existing.baseURL) ? existing.protocol : protocolFor(baseURL));
  const same = existing && sameLlmEndpoint(baseURL, existing.baseURL, requestedProtocol, existing.protocol);
  const keep = same && action.keep;
  if (!action.keyless) checkCodingPlan(baseURL, requestedProtocol);
  const isUnchangedKimiCoding =
    !!keep &&
    !!existing &&
    existing.protocol === "anthropic" &&
    existing.hasApiKey &&
    existing.models.some(m => m.modelId === model && m.enabled);
  if (isKimiCodingBaseUrl(baseURL) && !isUnchangedKimiCoding) {
    throw new ModelCenterError(
      "Kimi Coding Plan 需在「设置 → 影伴与模型 → 模型中心」填写密钥并完成工具实测后再保存启用。",
      "llm.baseURL",
    );
  }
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
    if (keep && existing.hasApiKey) throw new ModelCenterError("请先在模型中心启用该模型，或为新连接填写密钥。");
    target = newConnection(baseURL, model, apiKey, true, requestedProtocol);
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
  state.routing.defaultRef = { connectionId: target.connectionId, modelId: model };
  await persist(repo, accountId, snapshot, pending, undefined, true);
}
