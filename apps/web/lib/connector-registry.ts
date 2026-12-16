import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ConnectorManifestSchema, ConnectorSearchRequestSchema, ExternalConnectorProvider, JsonSourceDefinitionSchema,
  parseSourcePackage, sourceManifest, SourcePackageError, validateAndResolveDiscoveryEndpoint, type JsonSourceDefinition,
  isRetiredDiscoveryBaseUrl,
  normalizeDiscoveryBaseUrl,
  probeConnectorManifest,
  type ConnectorManifest,
  type DiscoveryEndpointOptions,
  type DiscoveryNetworkClass,
  type WorkflowRepository,
} from "@media-track/workflow";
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
type RegistryReader = Pick<WorkflowRepository, "getAccountSetting">;
type RegistryWriter = RegistryReader & Pick<WorkflowRepository, "compareAndSetAccountSettingsBatch">;
type TicketSettings = Pick<WorkflowRepository, "getSetting" | "setSettingIfAbsent">;
const healthSchema = z.object({
  status: z.enum(["ok", "degraded", "fault"]), observedAt: z.string(), message: z.string().optional(),
  outcome: z.enum(["found", "empty", "partial", "failed"]).optional(),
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
  definition?: JsonSourceDefinition | undefined;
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

type Failure = { ok: false; message: string };
type ItemResult = { ok: true; item: StoredConnectorItem } | Failure;

const itemSchema = z.object({
  id: z.uuid(), rev: z.int().positive(), baseUrl: z.string(), origin: z.string(), enabled: z.boolean(),
  manifest: ConnectorManifestSchema, definition: JsonSourceDefinitionSchema.optional(), hasToken: z.boolean(), networkClass: z.enum(["public", "private"]).optional(),
  lastHealth: healthSchema.optional(), lastProbe: healthSchema.optional(),
  lastSubtitleSearch: healthSchema.optional(), lastSubtitleFetch: healthSchema.optional(),
  createdAt: z.string(), updatedAt: z.string(),
}).refine(({ baseUrl, origin, definition, manifest, networkClass, hasToken }) => {
  try {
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
    items: parsed.data.items.map(({ networkClass, ...item }) => ({ ...item, ...(networkClass ? { networkClass } : {}) })),
  };
  return { raw, registry };
}

export async function listConnectorsForUi(repo: RegistryReader, accountId: string): Promise<StoredConnectorItem[]> {
  return (await readRegistry(repo, accountId)).registry?.items ?? [];
}

async function readSecret(repo: RegistryReader, accountId: string, item: StoredConnectorItem): Promise<string | undefined> {
  if (!item.hasToken) return undefined;
  const parsed = secretSchema.safeParse(parseJson(await repo.getAccountSetting(accountId, secretKey(item.id))));
  return parsed.success && parsed.data.origin === item.origin ? parsed.data.token : undefined;
}

/** A consistent, read-only view. A missing credential is evidence, not permission to search anonymously. */
export async function readConnectorBindings(
  repo: RegistryReader, accountId: string, include: (item: StoredConnectorItem) => boolean = () => true,
): Promise<Array<{ item: StoredConnectorItem; bearerToken?: string }>> {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const { registry } = await readRegistry(repo, accountId);
    if (!registry) return [];
    const items = registry.items.filter(include);
    const enabled = await Promise.all(items.map(async (item) => {
      const bearerToken = item.enabled ? await readSecret(repo, accountId, item) : undefined;
      return { item, ...(bearerToken ? { bearerToken } : {}) };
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
): Promise<Array<{ item: StoredConnectorItem; bearerToken?: string }>> {
  const enabled = await readConnectorBindings(repo, accountId, item => item.enabled && include(item));
  const usable: typeof enabled = [];
  for (const entry of enabled) {
    if (entry.item.hasToken && !entry.bearerToken) {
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
  recoverCorrupt = false,
): Promise<T | Failure> {
  if (!repo.compareAndSetAccountSettingsBatch) throw new Error("Atomic connector settings writes are not supported");
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const { raw, registry } = await readRegistry(repo, accountId);
    if (!registry && !recoverCorrupt) return { ok: false, message: "资源连接器配置无法读取。" };
    const next = mutate(registry ?? { v: 1, rev: 0, items: [] });
    if ("ok" in next) return next;
    if (await repo.compareAndSetAccountSettingsBatch(accountId, CONNECTOR_REGISTRY_KEY, raw, [
      { key: CONNECTOR_REGISTRY_KEY, value: JSON.stringify(next.registry) }, ...(next.extra ?? []),
    ])) return next.value;
  }
  return conflict;
}

function probeOk(observedAt: string): NonNullable<StoredConnectorItem["lastHealth"]> {
  return { status: "ok", observedAt };
}

export async function addOrUpdateConnector(
  repo: RegistryWriter, accountId: string, input: { baseUrl: string; bearerToken?: string }, probeOpts?: ProbeOptions,
): Promise<ItemResult> {
  let baseUrl: string;
  try { baseUrl = normalizeDiscoveryBaseUrl(input.baseUrl.trim()); } catch {
    return { ok: false, message: "请输入有效的 HTTP(S) 资源连接器地址，不要附带登录信息、查询参数或片段。" };
  }
  if (isRetiredDiscoveryBaseUrl(baseUrl)) return { ok: false, message: "已退役的旧默认地址不能用作资源连接器。" };
  if (input.bearerToken !== undefined && typeof input.bearerToken !== "string") {
    return { ok: false, message: "Bearer Token 无效。" };
  }
  const suppliedToken = input.bearerToken?.trim();
  if (suppliedToken && !tokenSchema.safeParse(suppliedToken).success) {
    return { ok: false, message: "Bearer Token 最多 2048 个字符，且仅允许不含空白的可打印 ASCII 字符。" };
  }
  const { registry } = await readRegistry(repo, accountId);
  const existing = registry?.items.find((item) => !item.definition && item.baseUrl === baseUrl);
  const limit = { ok: false, message: `每个账号最多添加 ${MAX_CONNECTORS} 个资源连接器。` } as const;
  if (!existing && (registry?.items.length ?? 0) >= MAX_CONNECTORS) return limit;
  const bearerToken = suppliedToken ?? (existing && await readSecret(repo, accountId, existing));
  if (suppliedToken === undefined && existing?.hasToken && !bearerToken) return { ok: false, message: missingSecretMessage };
  if (!claimProbe(accountId)) return rateLimited;
  const probed = await probeConnectorManifest(baseUrl, { ...probeOpts, ...(bearerToken ? { bearerToken } : {}) });
  if (!probed.ok) return { ok: false, message: probed.message };
  const now = new Date().toISOString();
  const id = existing?.id ?? randomUUID();
  return mutateRegistry<ItemResult>(repo, accountId, (current) => {
    const latest = current.items.find((item) => !item.definition && item.baseUrl === baseUrl);
    if (latest?.id !== existing?.id || latest?.rev !== existing?.rev) return conflict;
    if (!latest && current.items.length >= MAX_CONNECTORS) return limit;
    const item: StoredConnectorItem = {
      id, rev: (latest?.rev ?? 0) + 1, baseUrl: probed.normalizedBaseUrl, origin: probed.origin,
      enabled: latest?.enabled ?? true, manifest: probed.manifest, networkClass: probed.networkClass,
      hasToken: suppliedToken === undefined ? latest?.hasToken ?? false : suppliedToken !== "",
      lastProbe: probeOk(now),
      ...(latest?.lastHealth ? { lastHealth: latest.lastHealth } : {}),
      ...(latest?.lastSubtitleSearch ? { lastSubtitleSearch: latest.lastSubtitleSearch } : {}),
      ...(latest?.lastSubtitleFetch ? { lastSubtitleFetch: latest.lastSubtitleFetch } : {}),
      createdAt: latest?.createdAt ?? now, updatedAt: now,
    };
    const items = latest ? current.items.map((old) => old.id === id ? item : old) : [...current.items, item];
    return { value: { ok: true, item }, registry: { ...current, rev: current.rev + 1, items },
      ...(suppliedToken !== undefined ? { extra: [{ key: secretKey(id), value: suppliedToken ? JSON.stringify({ v: 1, origin: item.origin, token: suppliedToken }) : "" }] } : {}),
    };
  }, registry === null);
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
  repo: RegistryWriter, accountId: string, input: JsonSourceInstall, opts?: ProbeOptions,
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
  const provider = new ExternalConnectorProvider({
    ...opts, baseUrl, definition, expectedOrigin: origin, expectedNetworkClass: networkClass,
    connectorId: id, connectorLabel: manifest.name, revision, ...(token ? { bearerToken: token } : {}),
  });
  const { keyword, mediaContext, episode } = test.data;
  const result = await provider.search({ keyword, ...(mediaContext ? { mediaContext } : {}), ...(episode ? { episode } : {}) });
  const observation = result.searches![0]!;
  if (observation.status === "skipped") return { ok: false, message: "测试条件不符合定义，请核对作品类型、编号和季集。" };
  if (observation.status === "empty" && (changed || !definition.samples?.some(s => s.expect === "found"))) {
    return { ok: false, message: "已查询但未命中。请用能查到结果的片名验证字段后再保存。" };
  }
  if (observation.status !== "found" && observation.status !== "empty") return { ok: false,
    message: observation.reason === "CONNECTOR_AUTH" ? "服务拒绝了访问密钥，请检查后重试。"
      : observation.reason === "CONNECTOR_INVALID_URL" ? "公网服务使用密钥时必须使用 HTTPS。"
      : "实测未通过。请检查服务、成功条件和结果字段，原设置未改变。" };
  const now = new Date().toISOString();
  const item: StoredConnectorItem = {
    id, rev: revision, baseUrl, origin, networkClass, manifest, definition, enabled: prior?.enabled ?? true, hasToken: !!token,
    createdAt: prior?.createdAt ?? now, updatedAt: now,
    lastHealth: { status: "ok", outcome: observation.status, observedAt: now },
  };
  return mutateRegistry<ItemResult>(repo, accountId, current => {
    const latest = current.items.find(sameSource);
    if (latest?.id !== prior?.id || latest?.rev !== prior?.rev || (!prior && current.items.length >= MAX_CONNECTORS)) return conflict;
    const items = prior ? current.items.map(i => i.id === id ? item : i) : [...current.items, item];
    return { value: { ok: true, item }, registry: { ...current, rev: current.rev + 1, items },
      extra: [{ key: secretKey(id), value: token ? JSON.stringify({ v: 1, origin, token }) : "" }] };
  });
}

export async function reprobeConnector(repo: RegistryWriter, accountId: string, connectorId: string, probeOpts?: ProbeOptions): Promise<ItemResult> {
  const item = (await listConnectorsForUi(repo, accountId)).find((entry) => entry.id === connectorId);
  if (!item) return notFound;
  if (item.definition) return { ok: false, message: "请导入新版来源定义进行更新。" };
  const bearerToken = await readSecret(repo, accountId, item);
  if (item.hasToken && !bearerToken) {
    await recordConnectorSearchHealth(repo, accountId, item.id, item.rev, "fault", missingSecretMessage);
    return { ok: false, message: missingSecretMessage };
  }
  if (!claimProbe(accountId)) return rateLimited;
  const probed = await probeConnectorManifest(item.baseUrl, { ...probeOpts, ...(bearerToken ? { bearerToken } : {}) });
  if (!probed.ok) {
    await recordConnectorSearchHealth(repo, accountId, item.id, item.rev, "fault", probed.message, "lastProbe");
    return { ok: false, message: probed.message };
  }
  return updateItem(repo, accountId, connectorId, (current, now) => {
    if (current.rev !== item.rev) return null;
    const changed = current.networkClass !== probed.networkClass || !isDeepStrictEqual(current.manifest, probed.manifest);
    return {
      ...current, manifest: probed.manifest, networkClass: probed.networkClass, lastProbe: probeOk(now),
      ...(changed ? { rev: current.rev + 1, updatedAt: now } : {}),
    };
  });
}

async function updateItem(
  repo: RegistryWriter, accountId: string, connectorId: string,
  update: (item: StoredConnectorItem, now: string) => StoredConnectorItem | null,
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
  });
}

export async function setConnectorEnabled(repo: RegistryWriter, accountId: string, connectorId: string, enabled: boolean): Promise<ItemResult> {
  if (typeof enabled !== "boolean") return { ok: false, message: "无效的资源连接器状态。" };
  return updateItem(repo, accountId, connectorId, (item, now) => item.enabled === enabled ? item : ({ ...item, enabled, rev: item.rev + 1, updatedAt: now }));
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

export async function recordConnectorSearchHealth(
  repo: RegistryWriter, accountId: string, connectorId: string, expectedRev: number,
  status: ConnectorHealth["status"], message?: string, check: ConnectorCheck = "lastHealth",
  outcome?: ConnectorHealth["outcome"],
): Promise<void> {
  const observedAt = new Date().toISOString();
  await mutateRegistry(repo, accountId, (registry) => {
    const item = registry.items.find((entry) => entry.id === connectorId);
    if (!item || item.rev !== expectedRev || (item[check]?.observedAt ?? "") > observedAt) return conflict;
    const result = { status, observedAt, ...(outcome ? { outcome } : {}), ...(message ? { message: message.slice(0, 300) } : {}) };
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
