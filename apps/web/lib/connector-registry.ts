import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  COMPAT_SEARCH_DRIVER, CONNECTOR_CHANNELS, ConnectorChannelSchema, ConnectorManifestSchema, ConnectorSearchRequestSchema, ExternalConnectorProvider, JsonSourceDefinitionSchema,
  parseSourcePackage, sourceManifest, SourcePackageError, validateAndResolveDiscoveryEndpoint, type JsonSourceDefinition,
  isRetiredDiscoveryBaseUrl,
  normalizeDiscoveryBaseUrl,
  probeConnectorManifest, probePanSou, PANSOU_MANIFEST,
  type ConnectorChannel, type DiscoveryObservation,
  type PanSouAccount, type ConnectorSearchRequest, type PanSouDiagnostics, type ConnectorManifestProbeResult,
  type ConnectorManifest,
  type DiscoveryEndpointOptions,
  type DiscoveryNetworkClass,
  type WorkflowRepository,
} from "@media-track/workflow";
import type { DiscoveryCheck } from "./discovery-verification";
import type { PulseErrorCode } from "./diagnostics/pulse-schema";
import { classifyDiagnosticErrorCode, recordDiagnosticError } from "./diagnostics/pulse-state";
import { z } from "zod";

export const CONNECTOR_REGISTRY_KEY = "discovery:v1:registry";
const TICKET_SECRET_KEY = "discovery:v1:ticket_hmac_secret";
const MAX_CONNECTORS = 8;
const MAX_CAS_ATTEMPTS = 5;
const PROBE_WINDOW_MS = 60_000;
const PROBE_LIMIT = 5;
const probeHistory = new Map<string, number[]>();
const secretKey = (id: string) => `discovery:v1:secret:${id}`;
const notFound = { ok: false, message: "未找到该资源连接器。" } as const;
const conflict = { ok: false, message: "资源连接器配置已变更，请刷新后重试。" } as const;
const missingSecretMessage = "访问密钥缺失或与当前地址不匹配，请重新填写密钥。";
const rateLimited = { ok: false, message: "探测过于频繁，请稍后重试（每分钟最多 5 次）。" } as const;

type ProbeOptions = Omit<DiscoveryEndpointOptions, "bearerToken">;
type Recheck = () => Promise<boolean>;
type InstallOptions = ProbeOptions & { recheck?: Recheck; test?: ConnectorSearchRequest; replace?: { id: string; rev: number }; scope?: "tested" };
type RegistryReader = Pick<WorkflowRepository, "getAccountSetting">;
type RegistryWriter = RegistryReader & Pick<WorkflowRepository, "compareAndSetAccountSettingsBatch">;
type TicketSettings = Pick<WorkflowRepository, "getSetting" | "setSettingIfAbsent">;
const healthMessage = z.string().transform(message =>
  /pansou|haisou/i.test(message) ? "请检查搜索服务与登录信息。" : message).optional();
const channelHealthSchema = z.object({
  status: z.enum(["ok", "degraded", "fault"]),
  outcome: z.enum(["found", "empty", "partial", "failed"]),
  observedAt: z.string(),
  matched: z.boolean().optional(),
  message: healthMessage,
});
export type ConnectorChannelHealth = z.infer<typeof channelHealthSchema>;
const healthSchema = z.object({
  status: z.enum(["ok", "degraded", "fault"]), observedAt: z.string(), message: healthMessage,
  outcome: z.enum(["found", "empty", "partial", "failed"]).optional(),
  matched: z.array(ConnectorChannelSchema).max(7).optional(),
  channels: z.partialRecord(ConnectorChannelSchema, channelHealthSchema).optional(),
});
export type ConnectorHealth = z.infer<typeof healthSchema>;
export type ConnectorCheck = "lastProbe" | "lastHealth" | "lastSubtitleSearch" | "lastSubtitleFetch";

export interface StoredConnectorItem {
  id: string;
  rev: number;
  baseUrl: string;
  origin: string;
  networkClass?: DiscoveryNetworkClass;
  enabled: boolean;
  manifest: ConnectorManifest;
  /** Explicit installation scope. Keep the full manifest for protocol drift checks. */
  mediaScope?: ConnectorChannel[] | undefined;
  definition?: JsonSourceDefinition | undefined;
  driver?: typeof COMPAT_SEARCH_DRIVER | undefined;
  hasToken: boolean;
  lastHealth?: ConnectorHealth | undefined;
  lastProbe?: ConnectorHealth | undefined;
  lastSubtitleSearch?: ConnectorHealth | undefined;
  lastSubtitleFetch?: ConnectorHealth | undefined;
  createdAt: string;
  updatedAt: string;
}

export interface StoredConnectorRegistry {
  v: 1;
  rev: number;
  items: StoredConnectorItem[];
}

export function installedCapabilities(item: Pick<StoredConnectorItem, "manifest" | "mediaScope">) {
  const capabilities = item.manifest.capabilities;
  return item.mediaScope ? { ...capabilities, media: item.mediaScope } : capabilities;
}

const invalidScope = { ok: false, message: "请核对本次接入的搜索通道，原设置未改变。" } as const;

function installationScope(opts: InstallOptions | undefined, previous?: StoredConnectorItem, test = opts?.test) {
  const requested = test?.channels;
  if (opts?.scope === "tested") {
    if (previous || !requested?.length) return null;
    return [...new Set(requested)];
  }
  const scope = previous?.mediaScope;
  if (scope && requested && (requested.some(c => !scope.includes(c)) || scope.some(c => !requested.includes(c)))) return null;
  return scope;
}

type Failure = { ok: false; message: string; check?: DiscoveryCheck };
const refused = { ok: false, message: "本次授权已失效，未保存更改。" } as const;
export function sourceFailureCode(result: Failure) {
  if (result === refused) return "forbidden";
  if (result === conflict || result === notFound) return "conflict";
  if (result === rateLimited) return "rate_limited";
  return result.check ? "unverified" : "invalid_source";
}
export type ItemResult = { ok: true; item: StoredConnectorItem; check?: DiscoveryCheck } | Failure;

// Accept exactly the previous built-in manifest, then project its current
// public identity in memory. Reading a registry never rewrites it or its key.
function compatibleManifest(manifest: ConnectorManifest) {
  if (isDeepStrictEqual(manifest, PANSOU_MANIFEST)) return true;
  const { id, name } = manifest;
  return id === COMPAT_SEARCH_DRIVER && name.toLowerCase() === id && isDeepStrictEqual(manifest, { ...PANSOU_MANIFEST, id, name });
}

const itemSchema = z.object({
  id: z.uuid(), rev: z.int().positive(), baseUrl: z.string(), origin: z.string(), enabled: z.boolean(),
  driver: z.literal(COMPAT_SEARCH_DRIVER).optional(), manifest: ConnectorManifestSchema, definition: JsonSourceDefinitionSchema.optional(), hasToken: z.boolean(), networkClass: z.enum(["public", "private"]).optional(),
  mediaScope: z.array(ConnectorChannelSchema).min(1).max(7).optional(),
  lastHealth: healthSchema.optional(), lastProbe: healthSchema.optional(),
  lastSubtitleSearch: healthSchema.optional(), lastSubtitleFetch: healthSchema.optional(),
  createdAt: z.string(), updatedAt: z.string(),
}).refine(({ baseUrl, origin, definition, manifest, mediaScope, networkClass, hasToken, driver }) => {
  try {
    if (mediaScope?.some(c => !manifest.capabilities.media.includes(c))) return false;
    if (driver && (!networkClass || definition || !compatibleManifest(manifest))) return false;
    if (definition && (!networkClass || !isDeepStrictEqual(sourceManifest(definition), manifest) ||
      (definition.auth !== "none") !== hasToken)) return false;
    return normalizeDiscoveryBaseUrl(baseUrl) === baseUrl && new URL(baseUrl).origin === origin && !isRetiredDiscoveryBaseUrl(baseUrl);
  } catch {
    return false;
  }
});
const registrySchema = z.object({ v: z.literal(1), rev: z.int().nonnegative(), items: z.array(itemSchema).max(MAX_CONNECTORS) });
const tokenSchema = z.string().max(2048).regex(/^[\x21-\x7e]+$/);
const secretSchema = z.object({ v: z.literal(1), origin: z.string(), token: tokenSchema });

export const panSouAccountSchema = z.strictObject({
  username: z.string().min(1).max(256).refine(v => v.trim() !== "" && !/[\p{Cc}\uD800-\uDFFF]/u.test(v)),
  password: z.string().min(1).max(1024).refine(v => !/[\p{Cc}\uD800-\uDFFF]/u.test(v)),
});
const panSouSecretSchema = z.object({
  v: z.literal(2), baseUrl: z.string(), panSouAccount: panSouAccountSchema.optional(), bearerToken: tokenSchema.optional(),
}).refine(s => Boolean(s.panSouAccount) !== Boolean(s.bearerToken));
type Credentials = { bearerToken?: string; panSouAccount?: PanSouAccount };
export type SourceBinding = { item: StoredConnectorItem } & Credentials;

function parseJson(raw: string | null): unknown {
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

async function readRegistry(repo: RegistryReader, accountId: string) {
  const raw = await repo.getAccountSetting(accountId, CONNECTOR_REGISTRY_KEY);
  if (raw === null) return { raw, registry: { v: 1, rev: 0, items: [] } satisfies StoredConnectorRegistry };
  const parsed = registrySchema.safeParse(parseJson(raw));
  if (!parsed.success) return { raw, registry: null };
  // The schema strips unknown fields, including any mistakenly embedded secret.
  const registry: StoredConnectorRegistry = {
    ...parsed.data,
    items: parsed.data.items.map(({ networkClass, ...item }) => ({
      ...item, ...(networkClass ? { networkClass } : {}),
      ...(item.driver ? { manifest: PANSOU_MANIFEST } : {}),
    })),
  };
  return { raw, registry };
}

export type PublicConnectorItem = Omit<StoredConnectorItem, "driver"> & { compatible?: true };

export function connectorDisplayName(item: StoredConnectorItem) {
  return item.driver || /pansou|haisou/i.test(item.manifest.name) ? PANSOU_MANIFEST.name : item.manifest.name;
}

export function connectorForUi(source: StoredConnectorItem): PublicConnectorItem {
  const { driver, ...item } = source;
  const manifest = { ...source.manifest, name: connectorDisplayName(source) };
  if (manifest.id && /pansou|haisou/i.test(manifest.id)) delete manifest.id;
  return { ...item, manifest, ...(driver ? { compatible: true } : {}) };
}

export function connectorResultForUi(result: ItemResult) {
  return result.ok ? { ...result, item: connectorForUi(result.item) } : result;
}

export async function listConnectorsForUi(repo: RegistryReader, accountId: string): Promise<PublicConnectorItem[]> {
  return (await readRegistry(repo, accountId)).registry?.items.map(connectorForUi) ?? [];
}

async function readSecret(repo: RegistryReader, accountId: string, item: StoredConnectorItem): Promise<string | undefined> {
  if (!item.hasToken) return undefined;
  const parsed = secretSchema.safeParse(parseJson(await repo.getAccountSetting(accountId, secretKey(item.id))));
  return parsed.success && parsed.data.origin === item.origin ? parsed.data.token : undefined;
}

async function sourceCredentials(repo: RegistryReader, accountId: string, item: StoredConnectorItem): Promise<Credentials> {
  if (!item.hasToken) return {};
  if (item.driver === COMPAT_SEARCH_DRIVER) {
    const secret = panSouSecretSchema.safeParse(parseJson(await repo.getAccountSetting(accountId, secretKey(item.id))));
    if (!secret.success || secret.data.baseUrl !== item.baseUrl) return {};
    return secret.data.panSouAccount ? { panSouAccount: secret.data.panSouAccount } : { bearerToken: secret.data.bearerToken! };
  }
  const bearerToken = await readSecret(repo, accountId, item);
  return bearerToken ? { bearerToken } : {};
}

export function missingSourceKey({ item, bearerToken, panSouAccount }: SourceBinding) {
  return item.hasToken && !bearerToken && !(item.driver === COMPAT_SEARCH_DRIVER && panSouAccount);
}

export async function probeSource(baseUrl: string, driver: StoredConnectorItem["driver"], credentials: Credentials, opts?: ProbeOptions):
  Promise<ConnectorManifestProbeResult & { diagnostics?: PanSouDiagnostics }> {
  if (driver) return probePanSou(baseUrl, { ...opts, ...credentials, expectedOrigin: new URL(baseUrl).origin });
  const { bearerToken } = credentials;
  const result = await probeConnectorManifest(baseUrl, { ...opts, ...(bearerToken ? { bearerToken } : {}) }, true);
  if (result.ok && bearerToken) {
    // Unlike a local credential, a remote manifest can be displayed and replicated.
    const { name, version, id } = result.manifest;
    if ([name, version, id].some(v => v === bearerToken || (bearerToken.length >= 5 && v?.includes(bearerToken)))) {
      return { ok: false, reason: "invalid_manifest", message: "服务声明包含访问密钥，已拒绝保存。请更换密钥。" };
    }
  }
  return result;
}

/** A consistent, read-only view. A missing credential is evidence, not permission to search anonymously. */
export async function readConnectorBindings(
  repo: RegistryReader, accountId: string, include: (item: StoredConnectorItem) => boolean = () => true,
): Promise<SourceBinding[]> {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const { registry } = await readRegistry(repo, accountId);
    if (!registry) return [];
    const items = registry.items.filter(include);
    const enabled = await Promise.all(items.map(async (item) => {
      return { item, ...(item.enabled ? await sourceCredentials(repo, accountId, item) : {}) };
    }));
    // A config write during the reads can pair a new secret with an old revision.
    // Health writes don't change the registry's configuration generation.
    if (items.some((item) => item.hasToken) && (await readRegistry(repo, accountId)).registry?.rev !== registry.rev) continue;
    return enabled;
  }
  throw new Error("Connector configuration kept changing while loading credentials");
}

export async function loadEnabledConnectorsWithSecrets(
  repo: RegistryWriter, accountId: string, include: (item: StoredConnectorItem) => boolean = () => true,
): Promise<SourceBinding[]> {
  const enabled = await readConnectorBindings(repo, accountId, item => item.enabled && include(item));
  const usable: typeof enabled = [];
  for (const entry of enabled) {
    if (missingSourceKey(entry)) {
      if (entry.item.lastHealth?.message !== missingSecretMessage) {
        await recordConnectorSearchHealth(repo, accountId, entry.item.id, entry.item.rev, "fault", missingSecretMessage);
      }
    } else {
      usable.push(entry);
    }
  }
  return usable;
}

export function claimProbe(accountId: string): boolean {
  const now = Date.now();
  const cutoff = now - PROBE_WINDOW_MS;
  for (const [id, times] of probeHistory) {
    if (times.at(-1)! <= cutoff) probeHistory.delete(id);
  }
  const recent = (probeHistory.get(accountId) ?? []).filter((time) => time > cutoff);
  if (recent.length >= PROBE_LIMIT) return false;
  recent.push(now);
  probeHistory.set(accountId, recent);
  return true;
}

export function resetConnectorProbeRateLimitForTests(): void {
  probeHistory.clear();
}

type SettingEntry = { key: string; value: string };
async function mutateRegistry<T>(
  repo: RegistryWriter, accountId: string,
  mutate: (registry: StoredConnectorRegistry) => { value: T; registry: StoredConnectorRegistry; extra?: SettingEntry[] } | Failure,
  recoverCorrupt = false, recheck?: Recheck,
): Promise<T | Failure> {
  if (!repo.compareAndSetAccountSettingsBatch) throw new Error("Atomic connector settings writes are not supported");
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const { raw, registry } = await readRegistry(repo, accountId);
    if (!registry && !recoverCorrupt) return { ok: false, message: "资源连接器配置无法读取。" };
    const next = mutate(registry ?? { v: 1, rev: 0, items: [] });
    if ("ok" in next) return next;
    if (recheck && !await recheck()) return refused;
    if (await repo.compareAndSetAccountSettingsBatch(accountId, CONNECTOR_REGISTRY_KEY, raw, [
      { key: CONNECTOR_REGISTRY_KEY, value: JSON.stringify(next.registry) }, ...(next.extra ?? []),
    ])) return next.value;
  }
  return conflict;
}

function probeOk(observedAt: string): NonNullable<StoredConnectorItem["lastHealth"]> {
  return { status: "ok", observedAt };
}

const FIRST_INSTALL_PARTIAL_REASONS = new Set(["truncated", "upstream", "timeout", "rate_limited"]);

function verifiedChannelsOf(item: StoredConnectorItem): ConnectorChannel[] {
  const health = item.lastHealth;
  if (!health) return [];
  const declared = installedCapabilities(item).media;
  if (health.channels) {
    return CONNECTOR_CHANNELS.filter(c => {
      if (!declared.includes(c)) return false;
      const entry = health.channels?.[c];
      return Boolean(entry && (
        (entry.status === "ok" && (entry.matched || entry.outcome === "found")) ||
        (entry.status === "degraded" && entry.outcome === "partial" && entry.matched)
      ));
    });
  }
  if (health.matched?.length) {
    return health.status === "ok" || (health.status === "degraded" && health.outcome === "partial")
      ? health.matched.filter(c => declared.includes(c))
      : [];
  }
  return health.status === "ok" && health.outcome !== "empty" ? [...declared] : [];
}

function canAcceptPartialInstall(
  observation: Pick<DiscoveryObservation, "status" | "count" | "reason"> & { matched?: readonly ConnectorChannel[] },
  requiredChannels: readonly ConnectorChannel[],
  prior: StoredConnectorItem | undefined,
): boolean {
  if (observation.status !== "partial" || observation.count <= 0) return false;
  if (!requiredChannels.length || !requiredChannels.every(channel => observation.matched?.includes(channel))) return false;
  if (!prior) return Boolean(observation.reason && FIRST_INSTALL_PARTIAL_REASONS.has(observation.reason));
  if (observation.reason !== "truncated") return false;
  return verifiedChannelsOf(prior).every(channel => observation.matched?.includes(channel));
}

function summarizeChannelHealth(
  channels: Partial<Record<ConnectorChannel, ConnectorChannelHealth>>,
  fallbackObservedAt = "",
): ConnectorHealth | undefined {
  const entries = CONNECTOR_CHANNELS.flatMap(c => channels[c] ? [[c, channels[c]!] as const] : []);
  if (!entries.length) return undefined;
  const matched = entries.filter(([, h]) => h.matched).map(([c]) => c);
  const observedAt = entries.reduce((max, [, h]) => (h.observedAt > max ? h.observedAt : max), fallbackObservedAt);
  const hasFault = entries.some(([, h]) => h.status === "fault");
  const hasDegraded = entries.some(([, h]) => h.status === "degraded");
  const status: ConnectorHealth["status"] = hasFault ? "fault" : hasDegraded ? "degraded" : "ok";
  const outcome: NonNullable<ConnectorHealth["outcome"]> = hasFault ? "failed" : hasDegraded ? "partial" : matched.length ? "found" : "empty";
  let summaryMessage: string | undefined;
  if (status !== "ok") {
    let latestAt = "";
    for (const [, h] of entries) {
      if (h.status === status && h.message && h.observedAt >= latestAt) {
        latestAt = h.observedAt;
        summaryMessage = h.message;
      }
    }
  }
  return {
    status, outcome, observedAt,
    ...(summaryMessage ? { message: summaryMessage } : {}),
    ...(matched.length ? { matched } : {}),
    channels,
  };
}

function pruneMediaHealth(
  health: ConnectorHealth | undefined,
  previousDeclared: readonly ConnectorChannel[],
  nextDeclared: readonly ConnectorChannel[],
): ConnectorHealth | undefined {
  if (!health) return undefined;
  const declaredSet = new Set(nextDeclared);
  if (health.channels) {
    const kept: Partial<Record<ConnectorChannel, ConnectorChannelHealth>> = {};
    let removed = false;
    for (const c of CONNECTOR_CHANNELS) {
      const entry = health.channels[c];
      if (!entry) continue;
      if (declaredSet.has(c)) kept[c] = entry;
      else removed = true;
    }
    const staleMatched = health.matched?.some(c => !declaredSet.has(c)) ?? false;
    if (!removed && !staleMatched) return health;
    return summarizeChannelHealth(kept);
  }
  const removedDeclared = previousDeclared.some(c => !declaredSet.has(c));
  const staleMatched = health.matched?.some(c => !declaredSet.has(c)) ?? false;
  if (!removedDeclared && !staleMatched) return health;
  if (!nextDeclared.length) return undefined;
  const hasOverlap = previousDeclared.some(c => declaredSet.has(c));
  if (health.matched?.length) {
    const matched = CONNECTOR_CHANNELS.filter(c => declaredSet.has(c) && health.matched!.includes(c));
    if (matched.length) return { ...health, matched };
    if (health.status === "ok" || !hasOverlap) return undefined;
    const { matched: _dropped, ...rest } = health;
    return rest;
  }
  if (health.status === "ok" || !hasOverlap) return undefined;
  return health;
}

function mergeMediaHealth(
  existing: ConnectorHealth | undefined,
  declaredChannels: readonly ConnectorChannel[],
  update: {
    status: ConnectorHealth["status"];
    outcome?: ConnectorHealth["outcome"] | undefined;
    observedAt: string;
    message?: string | undefined;
    matched?: readonly ConnectorChannel[] | undefined;
    channels?: readonly ConnectorChannel[] | undefined;
  },
): ConnectorHealth | null {
  const msg = update.message ? update.message.slice(0, 300) : undefined;
  const rawScope = update.channels?.length
    ? [...new Set([...update.channels, ...(update.matched ?? [])])]
    : undefined;
  const scope = rawScope ?? (
    existing?.channels && existing.observedAt > update.observedAt
      ? [...new Set([...declaredChannels, ...(update.matched ?? [])])]
      : undefined
  );
  if (!scope?.length) {
    if ((existing?.observedAt ?? "") > update.observedAt) return null;
    const matched = update.matched?.length ? CONNECTOR_CHANNELS.filter(c => update.matched!.includes(c)) : undefined;
    return {
      status: update.status, observedAt: update.observedAt,
      ...(update.outcome ? { outcome: update.outcome } : {}),
      ...(matched?.length ? { matched } : {}),
      ...(msg ? { message: msg } : {}),
    };
  }
  const nextChannels: Partial<Record<ConnectorChannel, ConnectorChannelHealth>> = {};
  if (existing?.channels) {
    for (const c of CONNECTOR_CHANNELS) {
      if (existing.channels[c]) nextChannels[c] = existing.channels[c];
    }
  } else if (existing) {
    const prevMatched = new Set(existing.matched ?? []);
    for (const c of CONNECTOR_CHANNELS) {
      if (prevMatched.has(c)) {
        nextChannels[c] = {
          status: existing.status,
          outcome: existing.outcome ?? (existing.status === "ok" ? "found" : existing.status === "degraded" ? "partial" : "failed"),
          observedAt: existing.observedAt, matched: true,
          ...(existing.message ? { message: existing.message } : {}),
        };
      } else if (existing.status !== "ok" && declaredChannels.includes(c)) {
        nextChannels[c] = {
          status: existing.status,
          outcome: existing.outcome ?? (existing.status === "fault" ? "failed" : "partial"),
          observedAt: existing.observedAt,
          ...(existing.message ? { message: existing.message } : {}),
        };
      }
    }
  }
  const matchedSet = new Set(update.matched ?? []);
  let updatedAny = false;
  for (const c of scope) {
    if ((nextChannels[c]?.observedAt ?? "") > update.observedAt) continue;
    updatedAny = true;
    if (update.status === "fault" || update.outcome === "failed") {
      nextChannels[c] = { status: "fault", outcome: "failed", observedAt: update.observedAt, ...(msg ? { message: msg } : {}) };
    } else if (update.status === "degraded" || update.outcome === "partial") {
      nextChannels[c] = {
        status: "degraded", outcome: "partial", observedAt: update.observedAt,
        ...(matchedSet.has(c) ? { matched: true } : {}), ...(msg ? { message: msg } : {}),
      };
    } else {
      nextChannels[c] = matchedSet.has(c)
        ? { status: "ok", outcome: "found", matched: true, observedAt: update.observedAt }
        : { status: "ok", outcome: "empty", observedAt: update.observedAt };
    }
  }
  if (!updatedAny) return null;
  return summarizeChannelHealth(nextChannels, update.observedAt) ?? null;
}

export interface ServiceInput extends Credentials {
  baseUrl: string;
  account?: PanSouAccount;
  driver?: typeof COMPAT_SEARCH_DRIVER | "compat-search" | "connector";
}

export async function addOrUpdateConnector(
  repo: RegistryWriter, accountId: string, input: ServiceInput, opts: InstallOptions = {},
): Promise<ItemResult> {
  let baseUrl: string;
  try {
    baseUrl = normalizeDiscoveryBaseUrl(input.baseUrl.trim());
    if (baseUrl.length > 2048) throw new Error();
  } catch {
    return { ok: false, message: "请输入有效的 HTTP(S) 服务地址，不要附带登录信息、查询参数或片段。" };
  }
  if (isRetiredDiscoveryBaseUrl(baseUrl)) return { ok: false, message: "已退役的旧默认地址不能用作资源连接器。" };
  if (input.driver !== undefined && input.driver !== COMPAT_SEARCH_DRIVER && input.driver !== "compat-search" && input.driver !== "connector") {
    return { ok: false, message: "不支持这种服务。" };
  }
  if (input.bearerToken !== undefined && typeof input.bearerToken !== "string") {
    return { ok: false, message: "访问密钥无效。" };
  }
  const suppliedToken = input.bearerToken?.trim();
  if (suppliedToken && !tokenSchema.safeParse(suppliedToken).success) {
    return { ok: false, message: "访问密钥最多 2048 个字符，且仅允许不含空白的可打印 ASCII 字符。" };
  }
  const explicitCompat = input.driver === COMPAT_SEARCH_DRIVER || input.driver === "compat-search";
  const explicitConnector = input.driver === "connector";
  const login = panSouAccountSchema.optional().safeParse(input.account === undefined ? input.panSouAccount : input.account);
  if (!login.success || (input.panSouAccount !== undefined && (input.account !== undefined || !explicitCompat)) ||
      (explicitConnector && login.data) || (login.data && suppliedToken !== undefined)) {
    return { ok: false, message: "请核对账号和密码，或单独使用访问密钥。" };
  }
  const { registry } = await readRegistry(repo, accountId);
  const keepKey = suppliedToken === undefined && !login.data;
  const limit = { ok: false, message: `每个账号最多添加 ${MAX_CONNECTORS} 个资源连接器。` } as const;
  const replacing = opts.replace && registry?.items.find(item => item.id === opts.replace?.id);
  // Choose the protocol before loading its saved credentials. In particular,
  // never lend an existing account/password or v1 secret to the other driver.
  async function prepare(driver: StoredConnectorItem["driver"], fallbackAt?: DiscoveryNetworkClass) {
    const sameSource = (item: StoredConnectorItem) => !item.definition && item.driver === driver && item.baseUrl === baseUrl;
    const existing = registry?.items.find(sameSource);
    if (opts.test && (!registry || (opts.replace
      ? existing?.id !== opts.replace.id || existing.rev !== opts.replace.rev : existing))) return conflict;
    const mediaScope = installationScope(opts, existing);
    if (mediaScope === null) return invalidScope;
    if (!existing && (registry?.items.length ?? 0) >= MAX_CONNECTORS &&
        (driver || !registry?.items.some(item => item.driver && item.baseUrl === baseUrl))) return limit;
    if (fallbackAt && existing?.networkClass && existing.networkClass !== fallbackAt) return conflict;

    const credentials: Credentials = keepKey && existing ? await sourceCredentials(repo, accountId, existing)
      : login.data ? { panSouAccount: login.data } : suppliedToken ? { bearerToken: suppliedToken } : {};
    const hasToken = !!(credentials.bearerToken || credentials.panSouAccount);
    if (keepKey && existing?.hasToken) {
      if (!hasToken) return { ok: false, message: missingSecretMessage } as const;
      if ((await readRegistry(repo, accountId)).registry?.rev !== registry?.rev) return conflict;
    }
    if (!fallbackAt && !claimProbe(accountId)) return rateLimited;
    const expectedNetworkClass = fallbackAt ?? (driver || opts.test ? existing?.networkClass : undefined);
    const probed = await probeSource(baseUrl, driver, credentials, {
      ...opts, ...(expectedNetworkClass ? { expectedNetworkClass } : {}),
    });
    if (!probed.ok) {
      return { ok: false, message: probed.message, ...(!driver && !existing && probed.unrecognizedAt
        ? { retryAt: probed.unrecognizedAt } : {}) } as const;
    }
    return { ok: true, driver, existing, sameSource, mediaScope, credentials, hasToken, probed } as const;
  }
  let result = await prepare(explicitCompat || login.data || (!explicitConnector && replacing?.driver) ? COMPAT_SEARCH_DRIVER : undefined);
  if (!explicitConnector && "retryAt" in result && result.retryAt) result = await prepare(COMPAT_SEARCH_DRIVER, result.retryAt);
  if (!result.ok) return result;
  const { driver, existing, sameSource, mediaScope, credentials, hasToken, probed } = result;
  if (!existing && (registry?.items.length ?? 0) >= MAX_CONNECTORS) return limit;
  if (mediaScope?.some(c => !probed.manifest.capabilities.media.includes(c))) return invalidScope;
  const now = new Date().toISOString();
  const id = existing?.id ?? randomUUID();
  const item: StoredConnectorItem = {
    id, rev: (existing?.rev ?? 0) + 1, baseUrl, origin: probed.origin, enabled: existing?.enabled ?? true,
    manifest: probed.manifest, networkClass: probed.networkClass, ...(driver ? { driver } : {}),
    ...(mediaScope ? { mediaScope } : {}),
    hasToken, lastProbe: probeOk(now), createdAt: existing?.createdAt ?? now, updatedAt: now,
  };
  let check: DiscoveryCheck | undefined;
  let partial = false;
  if (opts.test) {
    const { checkSourceCapabilities } = await import("./discovery-verification");
    check = { sourceId: id, manifest: { status: "ok" }, ...(probed.diagnostics ? { diagnostics: probed.diagnostics } : {}) };
    const { keyword, mediaContext, episode, channels } = opts.test;
    check = await checkSourceCapabilities({ item: { ...item, enabled: true }, ...credentials }, undefined,
      { keyword, ...(mediaContext ? { mediaContext } : {}), ...(episode ? { episode } : {}) }, check, channels, opts.signal);
    const { media, subtitles } = check;
    partial = media ? canAcceptPartialInstall(media, channels ?? [], existing) : false;
    const mediaPassed = media ? (media.status === "found" || partial) && !!channels?.length &&
      channels.every(channel => media.matched?.includes(channel)) : !channels?.length && !!subtitles;
    if (!mediaPassed || (subtitles && (subtitles.search?.status !== "found" || subtitles.fetch?.status !== "found"))) {
      return { ok: false, message: "实测未通过，原设置未改变。请核对测试片名、网盘和服务状态。", check };
    }
    if (media) {
      const merged = mergeMediaHealth(undefined, installedCapabilities(item).media, {
        status: partial ? "degraded" : "ok",
        outcome: partial ? "partial" : "found",
        observedAt: now,
        ...(partial && media.reason ? { message: media.reason } : {}),
        channels: media.channels ?? channels,
        matched: media.matched,
      });
      if (merged) item.lastHealth = merged;
    }
    for (const [key, result] of [["lastSubtitleSearch", subtitles?.search], ["lastSubtitleFetch", subtitles?.fetch]] as const) {
      if (result && result.status !== "skipped") item[key] = {
        status: result.status === "failed" ? "fault" : result.status === "partial" ? "degraded" : "ok",
        outcome: result.status, observedAt: now,
      };
    }
  }
  const secret = driver ? { v: 2, baseUrl, ...credentials } : { v: 1, origin: item.origin, token: credentials.bearerToken };
  return mutateRegistry<ItemResult>(repo, accountId, current => {
    const latest = current.items.find(sameSource);
    if (latest?.id !== existing?.id || latest?.rev !== existing?.rev) return conflict;
    if (!latest && current.items.length >= MAX_CONNECTORS) return limit;
    if (partial && check?.media && !canAcceptPartialInstall(check.media, opts.test?.channels ?? [], latest)) {
      return { ok: false, message: "实测未通过，原设置未改变。请核对测试片名、网盘和服务状态。", check };
    }
    const nextItem: StoredConnectorItem = { ...item };
    if (latest && !check) {
      const lastHealth = pruneMediaHealth(latest.lastHealth, latest.manifest.capabilities.media, nextItem.manifest.capabilities.media);
      if (lastHealth) nextItem.lastHealth = lastHealth;
      for (const key of ["lastSubtitleSearch", "lastSubtitleFetch"] as const) {
        if (latest[key]) nextItem[key] = latest[key];
      }
    }
    const items = latest ? current.items.map(old => old.id === id ? nextItem : old) : [...current.items, nextItem];
    return { value: { ok: true, item: nextItem, ...(check ? { check } : {}) }, registry: { ...current, rev: current.rev + 1, items },
      ...(!keepKey ? { extra: [{ key: secretKey(id), value: hasToken ? JSON.stringify(secret) : "" }] } : {}) };
  }, registry === null && !opts.test, opts.recheck);
}

export interface JsonSourceInstall {
  baseUrl: string;
  definition: string;
  accessKey?: string;
  test: unknown;
  replace?: { id: string; rev: number };
}

function newerRelease(next: string, prior: string) {
  const parts = prior.split(".").map(Number);
  for (const [i, n] of next.split(".").map(Number).entries()) if (n !== parts[i]) return n > parts[i]!;
  return false;
}

export async function saveJsonSource(
  repo: RegistryWriter, accountId: string, input: JsonSourceInstall, opts?: InstallOptions,
): Promise<ItemResult> {
  let baseUrl: string;
  let definition: JsonSourceDefinition;
  try {
    const parsed = parseSourcePackage(input.definition);
    if (parsed.length !== 1) return { ok: false, message: "请一次选择一个来源。" };
    definition = parsed[0]!;
    baseUrl = normalizeDiscoveryBaseUrl(input.baseUrl.trim());
    if (isRetiredDiscoveryBaseUrl(baseUrl) || baseUrl.length > 2048) throw new Error();
  } catch (err) {
    return { ok: false, message: err instanceof SourcePackageError ? err.message : "请检查服务地址，不要附带密钥、参数或片段。" };
  }
  const test = ConnectorSearchRequestSchema.safeParse(input.test);
  if (!test.success || test.data.mediaContext?.mediaType === "movie" && test.data.mediaContext.season !== undefined) {
    return { ok: false, message: "请填写有效的测试片名和作品信息。" };
  }
  const { registry } = await readRegistry(repo, accountId);
  if (!registry) return conflict;
  const { replace } = input;
  const prior = replace ? registry.items.find(item => item.id === replace.id) : undefined;
  const sameSource = (item: StoredConnectorItem) => item.definition?.id === definition.id && item.baseUrl === baseUrl;
  if (replace && (!prior || !sameSource(prior) || prior.rev !== replace.rev)) return conflict;
  if (!replace && registry.items.some(sameSource)) return { ok: false, message: "已接入该来源，请在原来源中更新。" };
  if (!replace && registry.items.length >= MAX_CONNECTORS) return { ok: false, message: `每个账号最多添加 ${MAX_CONNECTORS} 个来源。` };
  const previous = prior?.definition;
  const mediaScope = installationScope(opts, prior, test.data);
  if (mediaScope === null || mediaScope?.some(c => !definition.channels.includes(c))) return invalidScope;
  const changed = previous && !isDeepStrictEqual(previous, definition);
  if (changed && !newerRelease(definition.version, previous.version)) {
    return { ok: false, message: "新定义的版本必须高于当前版本。" };
  }
  const canReuse = previous && previous.auth === definition.auth &&
    previous.request.path === definition.request.path && previous.request.method === definition.request.method;
  if (input.accessKey !== undefined && typeof input.accessKey !== "string") return { ok: false, message: "访问密钥格式错误。" };
  const supplied = input.accessKey?.trim();
  if (supplied && definition.auth === "none") return { ok: false, message: "该来源不接受访问密钥。" };
  const token = definition.auth === "none" ? undefined : supplied || (prior && canReuse ? await readSecret(repo, accountId, prior) : undefined);
  if (token && !supplied && (await readRegistry(repo, accountId)).registry?.rev !== registry.rev) return conflict;
  if (definition.auth !== "none" && (!token || !tokenSchema.safeParse(token).success)) {
    return { ok: false, message: "请为当前服务和查询路径填写有效的访问密钥。" };
  }
  if (!claimProbe(accountId)) return rateLimited;
  const manifest = sourceManifest(definition);
  const origin = new URL(baseUrl).origin;
  const id = prior?.id ?? randomUUID();
  const revision = (prior?.rev ?? 0) + 1;
  let networkClass: DiscoveryNetworkClass;
  try {
    networkClass = (await validateAndResolveDiscoveryEndpoint(baseUrl, {
      ...opts, signal: AbortSignal.timeout(8000), ...(prior?.networkClass ? { expectedNetworkClass: prior.networkClass } : {}),
    })).networkClass;
  } catch {
    return { ok: false, message: "无法确认服务的网络地址。请检查地址和网络范围。" };
  }
  const channels = test.data.channels ?? mediaScope;
  const provider = new ExternalConnectorProvider({
    ...opts, baseUrl, definition, ...(channels ? { channels } : {}), expectedOrigin: origin, expectedNetworkClass: networkClass,
    connectorId: id, connectorLabel: manifest.name, revision, ...(token ? { bearerToken: token } : {}),
  });
  const { keyword, mediaContext, episode } = test.data;
  const result = await provider.search({ keyword, ...(mediaContext ? { mediaContext } : {}), ...(episode ? { episode } : {}) });
  const observation = result.searches![0]!;
  if (observation.status === "skipped") return { ok: false, message: "测试条件不符合定义，请核对作品类型、编号和季集。" };
  const matched = [...new Set(result.candidates.flatMap(c => c.type === "manual" || c.type === "pikpak" ? [] : [c.type]))];
  const check = { sourceId: id, media: { ...observation, matched } };
  const requiredChannels = channels ?? (opts?.test ? [] : definition.channels);
  const partialAllowed = canAcceptPartialInstall(check.media, requiredChannels, prior);
  if (opts?.test && (!(observation.status === "found" || partialAllowed) || !test.data.channels?.length ||
    test.data.channels.some(channel => !matched.includes(channel)))) {
    return { ok: false, message: "测试没有覆盖指定网盘，原设置未改变。", check };
  }
  if (observation.status === "empty" && (changed || !definition.samples?.some(s => s.expect === "found"))) {
    return { ok: false, message: "已查询但未命中。请用能查到结果的片名验证字段后再保存。" };
  }
  if (observation.status !== "found" && observation.status !== "empty" && !partialAllowed) return { ok: false,
    message: observation.reason === "CONNECTOR_AUTH" ? "服务拒绝了访问密钥，请检查后重试。"
      : observation.reason === "CONNECTOR_INVALID_URL" ? "公网服务使用密钥时必须使用 HTTPS。"
      : "实测未通过。请检查服务、成功条件和结果字段，原设置未改变。" };
  const now = new Date().toISOString();
  const lastHealth = mergeMediaHealth(undefined, mediaScope ?? manifest.capabilities.media, {
    status: partialAllowed ? "degraded" : "ok",
    outcome: observation.status === "partial" ? "partial" : observation.status,
    observedAt: now,
    ...(partialAllowed && observation.reason ? { message: observation.reason } : {}),
    channels: observation.channels ?? requiredChannels,
    matched,
  })!;
  const item: StoredConnectorItem = {
    id, rev: revision, baseUrl, origin, networkClass, manifest, definition, enabled: prior?.enabled ?? true, hasToken: !!token,
    ...(mediaScope ? { mediaScope } : {}),
    createdAt: prior?.createdAt ?? now, updatedAt: now,
    lastHealth,
  };
  return mutateRegistry<ItemResult>(repo, accountId, current => {
    const latest = current.items.find(sameSource);
    if (latest?.id !== prior?.id || latest?.rev !== prior?.rev || (!prior && current.items.length >= MAX_CONNECTORS)) return conflict;
    if (partialAllowed && !canAcceptPartialInstall(check.media, requiredChannels, latest)) {
      return opts?.test
        ? { ok: false, message: "测试没有覆盖指定网盘，原设置未改变。", check }
        : { ok: false, message: "实测未通过。请检查服务、成功条件和结果字段，原设置未改变。", check };
    }
    const items = prior ? current.items.map(i => i.id === id ? item : i) : [...current.items, item];
    return { value: { ok: true, item, check },
      registry: { ...current, rev: current.rev + 1, items }, extra: [{ key: secretKey(id), value: token ? JSON.stringify({ v: 1, origin, token }) : "" }] };
  }, false, opts?.recheck);
}

/** Only a settings check or an authorized repair may publish diagnostics.
 * The host performs the probe itself. An agent cannot submit a health claim. */
export async function recheckConnector(
  repo: RegistryWriter, accountId: string, id: string, rev: number, test: ConnectorSearchRequest,
  opts: { signal?: AbortSignal; recheck?: Recheck } = {},
): Promise<ItemResult> {
  const [binding] = await readConnectorBindings(repo, accountId, item => item.id === id && item.enabled);
  if (!binding || binding.item.rev !== rev) return conflict;
  if (!claimProbe(accountId)) return rateLimited;
  const { verifyDiscoverySource } = await import("./discovery-verification");
  const { keyword, mediaContext, episode, channels } = test;
  const check = await verifyDiscoverySource({ connectors: [binding] }, id, {
    keyword, ...(mediaContext ? { mediaContext } : {}), ...(episode ? { episode } : {}),
  }, channels, opts.signal);
  if (opts.recheck && !await opts.recheck()) return refused;
  if (check.status) return { ok: true, item: binding.item, check };
  const observedAt = new Date().toISOString();
  const changes: Partial<Record<ConnectorCheck, ConnectorHealth>> = {};
  if (check.manifest) {
    const { status, reason } = check.manifest;
    changes.lastProbe = { observedAt, status: status === "ok" ? "ok" : status === "changed" ? "degraded" : "fault",
      ...(reason ? { message: reason } : {}) };
  }
  for (const [key, result] of [["lastHealth", check.media], ["lastSubtitleSearch", check.subtitles?.search],
    ["lastSubtitleFetch", check.subtitles?.fetch]] as const) {
    if (!result || result.status === "skipped") continue;
    const status = result.status === "failed" ? "fault" : result.status === "partial" ? "degraded" : "ok";
    if (key === "lastHealth" && check.media) {
      const merged = mergeMediaHealth(binding.item.lastHealth, installedCapabilities(binding.item).media, {
        status, outcome: result.status, observedAt,
        ...(result.reason ? { message: result.reason } : {}),
        channels: check.media.channels ?? channels ?? installedCapabilities(binding.item).media,
        matched: check.media.matched,
      });
      if (!merged) return conflict;
      changes.lastHealth = merged;
    } else {
      changes[key] = { observedAt, status, outcome: result.status, ...(result.reason ? { message: result.reason } : {}) };
    }
  }
  const saved = await updateItem(repo, accountId, id, current => {
    if (current.rev !== rev || !current.enabled) return null;
    for (const key of Object.keys(changes) as ConnectorCheck[]) {
      if (!isDeepStrictEqual(current[key], binding.item[key])) return null;
    }
    return { ...current, ...changes };
  }, opts.recheck);
  return saved.ok ? { ...saved, check } : saved;
}

export async function reprobeConnector(repo: RegistryWriter, accountId: string, connectorId: string, probeOpts?: ProbeOptions): Promise<ItemResult> {
  const item = (await readRegistry(repo, accountId)).registry?.items.find(entry => entry.id === connectorId);
  if (!item) return notFound;
  if (item.definition) return { ok: false, message: "请导入新版来源定义进行更新。" };
  const credentials = await sourceCredentials(repo, accountId, item);
  if (missingSourceKey({ item, ...credentials })) {
    await recordConnectorSearchHealth(repo, accountId, item.id, item.rev, "fault", missingSecretMessage);
    return { ok: false, message: missingSecretMessage };
  }
  if (!claimProbe(accountId)) return rateLimited;
  const probed = await probeSource(item.baseUrl, item.driver, credentials, {
    ...probeOpts, ...(item.driver && item.networkClass ? { expectedNetworkClass: item.networkClass } : {}),
  });
  if (!probed.ok) {
    await recordConnectorSearchHealth(repo, accountId, item.id, item.rev, "fault", probed.message, "lastProbe");
    return { ok: false, message: probed.message };
  }
  if (item.mediaScope?.some(c => !probed.manifest.capabilities.media.includes(c))) {
    const message = "服务已不再支持原先启用的通道，请检查片源。";
    await recordConnectorSearchHealth(repo, accountId, item.id, item.rev, "degraded", message, "lastProbe");
    return { ok: false, message };
  }
  return updateItem(repo, accountId, connectorId, (current, now) => {
    if (current.rev !== item.rev) return null;
    const changed = current.networkClass !== probed.networkClass || !isDeepStrictEqual(current.manifest, probed.manifest);
    const lastHealth = pruneMediaHealth(current.lastHealth, current.manifest.capabilities.media, probed.manifest.capabilities.media);
    const { lastHealth: _prevHealth, ...rest } = current;
    return {
      ...rest,
      ...(lastHealth ? { lastHealth } : {}),
      manifest: probed.manifest, networkClass: probed.networkClass, lastProbe: probeOk(now),
      ...(changed ? { rev: current.rev + 1, updatedAt: now } : {}),
    };
  });
}

async function updateItem(
  repo: RegistryWriter, accountId: string, connectorId: string,
  update: (item: StoredConnectorItem, now: string) => StoredConnectorItem | null, recheck?: Recheck,
): Promise<ItemResult> {
  return mutateRegistry<ItemResult>(repo, accountId, (registry) => {
    const current = registry.items.find((entry) => entry.id === connectorId);
    if (!current) return notFound;
    const now = new Date().toISOString();
    const item = update(current, now);
    if (!item) return conflict;
    return { value: { ok: true, item }, registry: { ...registry, rev: registry.rev + (item.rev === current.rev ? 0 : 1),
      items: registry.items.map((entry) => entry.id === connectorId ? item : entry),
    } };
  }, false, recheck);
}

export async function setConnectorEnabled(repo: RegistryWriter, accountId: string, connectorId: string, enabled: boolean, expectedRev?: number, recheck?: Recheck): Promise<ItemResult> {
  if (typeof enabled !== "boolean") return { ok: false, message: "无效的资源连接器状态。" };
  return updateItem(repo, accountId, connectorId, (item, now) => {
    if (expectedRev !== undefined && item.rev !== expectedRev) return null;
    return item.enabled === enabled ? item : { ...item, enabled, rev: item.rev + 1, updatedAt: now };
  }, recheck);
}

export async function removeConnector(repo: RegistryWriter, accountId: string, connectorId: string): Promise<{ ok: true } | Failure> {
  return mutateRegistry<{ ok: true }>(repo, accountId, (registry) => {
    const items = registry.items.filter((entry) => entry.id !== connectorId);
    if (items.length === registry.items.length) return notFound;
    return { value: { ok: true }, registry: { ...registry, rev: registry.rev + 1, items },
      extra: [{ key: secretKey(connectorId), value: "" }],
    };
  });
}

export function mapConnectorFaultToDiagnosticCode(
  reasonOrMessage?: string,
): PulseErrorCode {
  const raw = reasonOrMessage?.trim() ?? "";
  if (!raw) return "internal_error";
  if (
    raw === missingSecretMessage ||
    raw === "missing_secret" ||
    raw === "invalid_url" ||
    raw === "CONNECTOR_INVALID_URL" ||
    raw === "unsupported_context" ||
    raw === "no_source" ||
    /访问密钥缺失|密钥缺失|必须使用 HTTPS|网络地址|网络范围/.test(raw)
  ) {
    return "config_invalid";
  }
  const lower = raw.toLowerCase();
  if (lower === "timeout" || lower === "connector_timeout" || /超时/.test(raw)) {
    return "timeout";
  }
  if (
    lower === "rate_limited" ||
    lower === "connector_rate_limited" ||
    /过于频繁|频繁|限流|限速/.test(raw)
  ) {
    return "rate_limited";
  }
  if (
    lower === "auth" ||
    lower === "auth_failed" ||
    lower === "unauthorized" ||
    lower === "connector_auth" ||
    /拒绝了访问密钥|未授权|认证失败|登录失效|密钥无效/.test(raw)
  ) {
    return "auth_expired";
  }
  if (lower === "forbidden" || lower === "connector_forbidden" || /无权限|禁止访问/.test(raw)) {
    return "permission_denied";
  }
  if (
    lower === "unreachable" ||
    lower === "connector_unreachable" ||
    /无法连接|连接失败|不可达/.test(raw)
  ) {
    return "network_unreachable";
  }
  if (
    lower === "protocol" ||
    lower === "protocol_error" ||
    lower === "bad_response" ||
    lower === "invalid_response" ||
    lower === "invalid_hits" ||
    lower === "truncated" ||
    lower === "connector_protocol" ||
    lower === "connector_bad_hits" ||
    /协议|格式不符|格式无效|清单无效|响应格式/.test(raw)
  ) {
    return "invalid_response";
  }
  if (lower === "upstream" || lower === "http_error" || lower === "connector_upstream") {
    return "upstream_5xx";
  }
  return classifyDiagnosticErrorCode(raw);
}

function diagnosticSubsystemForConnectorCheck(
  check: ConnectorCheck,
): "subtitle" | "search_connector" {
  return check === "lastSubtitleSearch" || check === "lastSubtitleFetch"
    ? "subtitle"
    : "search_connector";
}

export async function recordConnectorSearchHealth(
  repo: RegistryWriter, accountId: string, connectorId: string, expectedRev: number,
  status: ConnectorHealth["status"], message?: string, check: ConnectorCheck = "lastHealth",
  outcome?: ConnectorHealth["outcome"], matched?: readonly ConnectorChannel[], channels?: readonly ConnectorChannel[],
): Promise<void> {
  if (status === "fault") {
    recordDiagnosticError(
      diagnosticSubsystemForConnectorCheck(check),
      mapConnectorFaultToDiagnosticCode(message),
    );
  }
  const observedAt = new Date().toISOString();
  await mutateRegistry(repo, accountId, (registry) => {
    const item = registry.items.find((entry) => entry.id === connectorId);
    if (!item || item.rev !== expectedRev) return conflict;
    const result = check === "lastHealth"
      ? mergeMediaHealth(item.lastHealth, installedCapabilities(item).media, {
          status, outcome, observedAt, message, matched, channels,
        })
      : ((item[check]?.observedAt ?? "") > observedAt
          ? null
          : { status, observedAt, ...(outcome ? { outcome } : {}), ...(message ? { message: message.slice(0, 300) } : {}) });
    if (!result) return conflict;
    const items = registry.items.map((entry) => entry.id === connectorId ? { ...entry, [check]: result } : entry);
    return { value: undefined, registry: { ...registry, items } };
  });
}

export async function getOrCreateSubtitleTicketSecret(repo: TicketSettings): Promise<string> {
  const stored = await repo.getSetting(TICKET_SECRET_KEY);
  if (stored) return stored;
  if (!repo.setSettingIfAbsent) throw new Error("Atomic subtitle ticket secret initialization is not supported");
  // All concurrent initializers (including separate workers) use the DB winner.
  const secret = await repo.setSettingIfAbsent(TICKET_SECRET_KEY, randomBytes(32).toString("hex"));
  if (!secret) throw new Error("Subtitle ticket secret is empty");
  return secret;
}
