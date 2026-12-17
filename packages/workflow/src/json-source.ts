import { z } from "zod";
import {
  CONNECTOR_CHANNELS, ConnectorChannelSchema, ConnectorQuerySchema,
  type ConnectorManifest, type ConnectorSearchRequest,
} from "./connector-protocol.js";
import { createDiscoveryCredentialGuard } from "./discovery-credentials.js";
import {
  DISCOVERY_LIMITS, DiscoveryEndpointError, fetchDiscoveryJson, normalizeDiscoveryBaseUrl, type DiscoveryEndpointOptions,
} from "./discovery-endpoint.js";

export const MAX_SOURCE_PACKAGE_BYTES = 64 * 1024;
const forbidden = new Set(["__proto__", "prototype", "constructor"]);
const isField = (key: string) => /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key) && !forbidden.has(key);
const field = z.string().refine(isField);
const selector = z.string().max(256).refine(s => {
  const parts = s.split(".");
  return parts.length <= 8 && parts.every(isField);
});
const requestFields = z.strictObject({
  keyword: field, mediaType: field.optional(), tmdbId: field.optional(), imdbId: field.optional(), year: field.optional(),
  season: field.optional(), episode: field.optional(), channels: field.optional(),
});
const valueFields = z.strictObject({
  title: selector, channel: selector.optional(), url: selector.optional(), password: selector.optional(),
  infoHash: selector.optional(), sizeBytes: selector.optional(), seeders: selector.optional(), postedAt: selector.optional(),
});
const marker = z.union([z.int(), z.boolean(), z.null(), z.enum(["ok", "OK", "success", "SUCCESS", "0", "200", "true"])]);
const sampleStrings = new Set<string>([
  ...CONNECTOR_CHANNELS, ...CONNECTOR_CHANNELS.map(c => "$share:" + c), "$title", "$hash", "$code", "$date", "$invalid", "error",
]);

// Samples are fixtures, never copies of raw responses. Bound the whole value
// before walking it and admit only inert literals and documented placeholders.
function sampleData(value: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (value === null || typeof value !== "object") return typeof value === "string" && sampleStrings.has(value) || marker.safeParse(value).success;
  if (Array.isArray(value)) return value.length <= 12 && value.every(v => sampleData(v, depth + 1));
  return Object.getPrototypeOf(value) === Object.prototype && Object.entries(value).every(([k, v]) => isField(k) && sampleData(v, depth + 1));
}

const sample = z.strictObject({
  expect: z.enum(["found", "empty", "failed", "partial"]), response: z.unknown().refine(v => sampleData(v)),
});
export const JsonSourceDefinitionSchema = z.strictObject({
  protocol: z.literal("mediary-source"), schemaVersion: z.literal(1),
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
  version: z.string().regex(/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/),
  name: z.string().trim().min(1).max(64).refine(s => !/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF]/u.test(s)),
  channels: z.array(ConnectorChannelSchema).nonempty().max(7),
  types: ConnectorQuerySchema.shape.types, requires: ConnectorQuerySchema.shape.requires,
  auth: z.enum(["none", "bearer", "x-api-key"]),
  request: z.strictObject({
    method: z.enum(["GET", "POST"]),
    path: z.string().max(256).refine(s => s === "/" || s.startsWith("/") &&
      s.slice(1).split("/").every(part => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))),
    fields: requestFields,
  }),
  response: z.strictObject({
    results: z.union([selector, z.literal("$")]),
    success: z.strictObject({ path: selector, equals: marker }).optional(),
    total: selector.optional(), fields: valueFields,
  }),
  samples: z.array(sample).max(8).optional(),
}).superRefine((definition, ctx) => {
  const { channels, request, response, requires } = definition;
  const problem = (path: string[], message: string) => ctx.addIssue({ code: "custom", path, message });
  if (new Set(channels).size !== channels.length) problem(["channels"], "通道重复");
  if (requires?.some(key => !request.fields[key])) problem(["requires"], "缺少必填参数的映射");
  if (new Set(Object.values(request.fields)).size !== Object.keys(request.fields).length) problem(["request", "fields"], "参数名重复");
  if (response.results === "$" ? response.success || response.total : !response.success) problem(["response"], "对象需指定成功条件，根数组不带成功条件或总数");
  if (channels.length > 1 && !response.fields.channel) problem(["response", "fields", "channel"], "多通道需要类型字段");
  if (channels.includes("magnet") && !response.fields.infoHash) problem(["response", "fields", "infoHash"], "磁力需要哈希字段");
  if (channels.some(c => c !== "magnet") && !response.fields.url) problem(["response", "fields", "url"], "分享需要链接字段");
  if (definition.types?.every(t => t === "movie") && requires?.some(k => k === "episode" || k === "season")) problem(["requires"], "电影不能要求季集");
});
export type JsonSourceDefinition = z.infer<typeof JsonSourceDefinitionSchema>;

export function sourceManifest(definition: JsonSourceDefinition): ConnectorManifest {
  const { id, name, version, channels, requires, types, request } = definition;
  return {
    protocol: "mediary-connector", protocolVersion: 1, id, name, version,
    capabilities: { media: channels, subtitles: "none", mediaQuery: {
      ...(types ? { types } : {}), ...(requires ? { requires } : {}), episode: Boolean(request.fields.episode),
    } },
  };
}

function get(root: unknown, path: string) {
  if (path === "$") return root;
  let value = root;
  for (const key of path.split(".")) {
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export function mapJsonSourceReply(definition: JsonSourceDefinition, raw: unknown) {
  const { success, results, fields, total } = definition.response;
  const failure = (reason: "protocol" | "upstream") => ({ status: "fault", reason, results: [] });
  if (success) {
    const code = get(raw, success.path);
    if (code === undefined) return failure("protocol");
    if (code !== success.equals) return failure("upstream");
  }
  const rows = get(raw, results);
  if (!Array.isArray(rows)) return failure("protocol");
  const count = total ? get(raw, total) : rows.length;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < rows.length) return failure("protocol");
  const mapped = rows.slice(0, 500).map(row => {
    const channel = fields.channel ? get(row, fields.channel) : definition.channels[0];
    if (!definition.channels.some(c => c === channel)) return null;
    const hit: Record<string, unknown> = channel === "magnet" ? { kind: "magnet" } : { kind: "share", brand: channel };
    for (const [key, path] of Object.entries(fields)) {
      if (key === "channel" || !path) continue;
      const value = get(row, path);
      if (value != null) hit[key] = value;
    }
    return hit;
  });
  return count > mapped.length ? { status: "degraded", results: mapped, reason: "truncated" } : { status: "ok", results: mapped };
}

export async function fetchJsonSource(
  definition: JsonSourceDefinition, input: ConnectorSearchRequest,
  options: DiscoveryEndpointOptions & { baseUrl: string; expectedOrigin?: string },
) {
  const baseUrl = normalizeDiscoveryBaseUrl(options.baseUrl);
  const { method, path, fields } = definition.request;
  const inputValues = { ...input.mediaContext, keyword: input.keyword, channels: input.channels, episode: input.episode };
  const values = Object.entries(fields).flatMap(([key, name]) => {
    const value = inputValues[key as keyof typeof inputValues];
    return name && value !== undefined ? [[name, value] as const] : [];
  });
  const { bearerToken, expectedOrigin, expectedNetworkClass, signal, fetchImpl, lookupImpl } = options;
  if (definition.auth !== "none" && !bearerToken) throw new DiscoveryEndpointError("auth_failed", "来源需要访问密钥。");
  const raw = await fetchDiscoveryJson(baseUrl + path, {
    ...DISCOVERY_LIMITS.mediaSearch, expectedOrigin: expectedOrigin ?? new URL(baseUrl).origin,
    ...(signal ? { signal } : {}), ...(expectedNetworkClass ? { expectedNetworkClass } : {}),
    ...(fetchImpl ? { fetchImpl } : {}), ...(lookupImpl ? { lookupImpl } : {}),
    rejectPublicHttpToken: true,
    ...(definition.auth === "bearer" && bearerToken ? { bearerToken } : {}),
    ...(definition.auth === "x-api-key" && bearerToken ? { authHeader: { name: "X-Api-Key", value: bearerToken } } : {}),
    ...(method === "POST" ? { body: Object.fromEntries(values) }
      : { searchParams: new URLSearchParams(values.map(([name, value]) => [name, String(value)])) }),
  });
  const mapped = mapJsonSourceReply(definition, raw);
  if (!bearerToken || definition.auth === "none" || mapped.status === "fault") return mapped;
  const guard = createDiscoveryCredentialGuard({ bearerToken });
  if (!guard.active) return mapped;
  let tainted = false;
  const results = mapped.results.filter(entry => {
    if (!entry || typeof entry !== "object") return true;
    const hit = entry as Record<string, unknown>;
    if (
      guard.matchesAny([hit["title"], hit["password"], hit["postedAt"], hit["infoHash"]]) ||
      guard.matchesUrl(hit["url"])
    ) {
      tainted = true;
      return false;
    }
    return true;
  });
  if (!tainted) return mapped;
  if (!results.some(Boolean)) return { status: "fault", reason: "protocol", results: [] };
  return { status: "degraded", reason: mapped.status === "degraded" ? mapped.reason : "protocol", results };
}
