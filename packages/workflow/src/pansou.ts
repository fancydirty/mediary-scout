import { z } from "zod";
import { brandOfUrl, canonicalizeInfoHash, canonicalizeShareCandidateUrl, resourceLinkKey } from "./acquisition-v2/resource-link.js";
import {
  CONNECTOR_CHANNELS, ConnectorChannelSchema, type ConnectorChannel, type ConnectorFaultCode,
  type ConnectorManifest, type ConnectorMediaHit, type ConnectorMediaReply, type ConnectorSearchRequest,
} from "./connector-protocol.js";
import {
  DISCOVERY_LIMITS, DiscoveryEncodingError, DiscoveryEndpointError, discoveryProbeFailure, fetchDiscoveryJson, fetchResolvedDiscoveryJson,
  isRetiredDiscoveryBaseUrl, normalizeDiscoveryBaseUrl, type ConnectorManifestProbeResult, type DiscoveryEndpointOptions,
} from "./discovery-endpoint.js";

/** Format capabilities only. Each installation has its own sources and availability. */
export const PANSOU_MANIFEST: ConnectorManifest = {
  protocol: "mediary-connector", protocolVersion: 1, id: "pansou", name: "PanSou", version: "1.0.0",
  capabilities: { media: [...CONNECTOR_CHANNELS], subtitles: "none" },
};

export interface PanSouAccount { username: string; password: string }
export interface PanSouDiagnostics {
  authEnabled: boolean;
  channelCount?: number;
  pluginCount?: number;
  tgReachable?: boolean;
}
interface PanSouOptions extends DiscoveryEndpointOptions {
  expectedOrigin?: string;
  panSouAccount?: PanSouAccount;
}
type Probe = (Extract<ConnectorManifestProbeResult, { ok: true }> & { diagnostics: PanSouDiagnostics }) |
  Extract<ConnectorManifestProbeResult, { ok: false }>;

const healthSchema = z.object({
  status: z.literal("ok"), auth_enabled: z.boolean(), plugins_enabled: z.boolean().optional(),
  channels_count: z.int().nonnegative().optional(), plugin_count: z.int().nonnegative().optional(),
  channels: z.array(z.string()).optional(), plugins: z.array(z.string()).optional(),
  tg: z.object({ reachable: z.boolean(), checked_seconds_ago: z.number().nullable().optional() }).optional(),
}).refine(h => h.plugins_enabled !== undefined || h.channels_count !== undefined || h.channels !== undefined);
const tokenSchema = z.string().min(1).max(2048).regex(/^[\x21-\x7e]+$/);
const sessionSchema = z.object({ username: z.string(), token: tokenSchema, expires_at: z.int().positive() });
const authError = () => new DiscoveryEndpointError("auth_failed", "PanSou 身份验证未通过，请检查登录信息。");

function deadline(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function waitForPoll(signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, 2000);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

async function connect(baseUrl: string, options: PanSouOptions, signal: AbortSignal) {
  const origin = new URL(baseUrl).origin;
  const { panSouAccount: account, bearerToken, lookupImpl, fetchImpl, expectedNetworkClass } = options;
  if (isRetiredDiscoveryBaseUrl(baseUrl) || options.expectedOrigin !== undefined && options.expectedOrigin !== origin) {
    throw new DiscoveryEndpointError("invalid_url", "当前地址不能用作 PanSou 服务。");
  }
  if (account && (bearerToken !== undefined || !account.username?.trim() || !account.password) ||
      bearerToken !== undefined && !tokenSchema.safeParse(bearerToken).success) throw authError();
  const transport = {
    signal, expectedOrigin: origin, requireSecureTransport: !!account || !!bearerToken,
    ...(expectedNetworkClass ? { expectedNetworkClass } : {}),
    ...(lookupImpl ? { lookupImpl } : {}), ...(fetchImpl ? { fetchImpl } : {}),
  };
  // Public even for JWT installations. Its bounded liveness report can exceed the v1 manifest limit.
  const { json, networkClass } = await fetchResolvedDiscoveryJson(baseUrl + "/api/health", {
    ...transport, maxBytes: 128 * 1024, timeoutMs: DISCOVERY_LIMITS.manifest.timeoutMs,
  });
  const parsed = healthSchema.safeParse(json);
  if (!parsed.success) throw new DiscoveryEndpointError("invalid_json", "未识别到 PanSou 服务，请检查根地址。");
  const h = parsed.data;
  if (account && !h.auth_enabled || h.auth_enabled && !account && !bearerToken) throw authError();
  const channelCount = h.channels_count ?? h.channels?.length;
  const pluginCount = h.plugins_enabled === false ? 0 : h.plugin_count ?? h.plugins?.length;
  const diagnostics: PanSouDiagnostics = {
    authEnabled: h.auth_enabled,
    ...(channelCount !== undefined ? { channelCount } : {}),
    ...(pluginCount !== undefined ? { pluginCount } : {}),
    ...(h.tg && h.tg.checked_seconds_ago !== null ? { tgReachable: h.tg.reachable } : {}),
  };
  const pinned = { ...transport, expectedNetworkClass: networkClass };
  let token = bearerToken;
  if (account) {
    // Scope each exchanged token to a single verification or complete poll loop.
    const login = sessionSchema.safeParse(await fetchDiscoveryJson(baseUrl + "/api/auth/login", {
      ...pinned, ...DISCOVERY_LIMITS.manifest, maxRequestBytes: 4096,
      body: { username: account.username, password: account.password },
    }));
    if (!login.success || login.data.username !== account.username || login.data.expires_at * 1000 <= Date.now()) throw authError();
    token = login.data.token;
  }
  return { origin, networkClass, diagnostics, request: { ...pinned, ...(token ? { bearerToken: token } : {}) } };
}

export async function probePanSou(baseUrl: string, options: PanSouOptions = {}): Promise<Probe> {
  try {
    const normalizedBaseUrl = normalizeDiscoveryBaseUrl(baseUrl);
    const { origin, networkClass, diagnostics, request } = await connect(
      normalizedBaseUrl, options, deadline(DISCOVERY_LIMITS.manifest.timeoutMs, options.signal),
    );
    if (request.bearerToken) {
      const verified = await fetchDiscoveryJson(normalizedBaseUrl + "/api/auth/verify", {
        ...request, ...DISCOVERY_LIMITS.manifest, body: {},
      });
      if (!record(verified) || verified.valid !== true) throw authError();
    }
    return { ok: true, normalizedBaseUrl, origin, networkClass, manifest: PANSOU_MANIFEST, diagnostics };
  } catch (error) {
    return discoveryProbeFailure(error);
  }
}

// A poll loop holds its slot through the gaps: the server is still collecting results then.
const slots = new Map<string, { active: number; waiters: Set<() => void> }>();
async function withSlot<T>(origin: string, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const slot = slots.get(origin) ?? { active: 0, waiters: new Set<() => void>() };
  slots.set(origin, slot);
  if (slot.active < 2) slot.active++;
  else {
    if (slot.waiters.size >= 32) throw new DiscoveryEndpointError("http_error", "PanSou 搜索队列已满。", 429);
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => { slot.waiters.delete(start); reject(signal.reason); };
      slot.waiters.add(start);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
  try {
    signal.throwIfAborted();
    return await task();
  } finally {
    const next = slot.waiters.values().next().value;
    if (next) { slot.waiters.delete(next); next(); }
    else if (--slot.active === 0) slots.delete(origin);
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

const limit = 500;
type Collected = Map<string, { hit: ConnectorMediaHit; credits: Set<string> }>;

/** In res=all, total counts message groups. Merged links can exist even when total is zero. */
function collect(raw: unknown, allowed: Set<ConnectorChannel>, found: Collected): ConnectorFaultCode | "bad_rows" | undefined {
  if (!record(raw) || !Number.isSafeInteger(raw.code)) return "protocol";
  if (raw.code !== 0) return raw.code === 429 ? "rate_limited" : raw.code === 403 || raw.code === 401 ? "auth" : "upstream";
  const data = raw.data;
  if (!record(data) || data.total !== undefined && (typeof data.total !== "number" || !Number.isSafeInteger(data.total) || data.total < 0)) {
    return "protocol";
  }
  let invalid = false;
  let truncated = false;
  let rows = 0;
  function add(item: unknown, group?: Record<string, unknown>, bucket?: string) {
    rows++;
    if (!record(item) || !text(item.url)) { invalid = true; return; }
    const url = text(item.url);
    const channel = brandOfUrl(url);
    if (!channel) {
      // The service can also return channels that Mediary does not support.
      const hint = text(item.type) || bucket;
      if (!hint || ConnectorChannelSchema.safeParse(hint).success || !/^(https?:\/\/|ed2k:)/i.test(url)) invalid = true;
      return;
    }
    if (!allowed.has(channel)) return;
    const key = resourceLinkKey(url);
    const prior = key ? found.get(key) : undefined;
    const title = text(item.work_title) || text(group?.title) || text(item.note) || prior?.hit.title;
    if (!key || !title || /[\u0000\uD800-\uDFFF]/u.test(title) ||
        item.password != null && typeof item.password !== "string") { invalid = true; return; }
    const date = [text(item.datetime), text(group?.datetime)].find(d => /^\d{4}-\d{2}-\d{2}/.test(d) && !d.startsWith("0001-") && Number.isFinite(Date.parse(d)));
    const metadata = { title, ...(date ? { postedAt: date } : {}) };
    let hit: ConnectorMediaHit;
    if (channel === "magnet") {
      const magnet = canonicalizeInfoHash(url);
      if (!magnet) { invalid = true; return; }
      hit = { ...metadata, kind: "magnet", infoHash: magnet.infoHash };
    } else {
      const share = canonicalizeShareCandidateUrl(url, channel, text(item.password));
      if (!share) { invalid = true; return; }
      hit = { ...metadata, kind: "share", brand: channel, ...share };
    }
    const entry = prior ?? { hit, credits: new Set<string>() };
    if (hit.kind === "share" && hit.password && entry.hit.kind === "share" && !entry.hit.password) {
      entry.hit = { ...entry.hit, ...hit };
    }
    if (date && !entry.hit.postedAt) entry.hit.postedAt = date;
    const channelName = text(group?.channel);
    const plugin = /^([\w.]+)-/.exec(text(group?.unique_id))?.[1];
    const upstream = channelName ? "tg." + channelName : plugin ? "plugin." + plugin : text(item.source).replace(/^(tg|plugin):/, "$1.");
    if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(upstream)) entry.credits.add(upstream);
    found.set(key, entry);
  }
  if (Array.isArray(data.results)) {
    if (typeof data.total === "number") {
      if (data.total > data.results.length) truncated = true;
      if (data.total < data.results.length) invalid = true;
    }
    for (const group of data.results) {
      if (!record(group) || !Array.isArray(group.links)) { invalid = true; continue; }
      for (const item of group.links) add(item, group);
    }
  } else if (data.results != null) invalid = true;
  if (record(data.merged_by_type)) {
    for (const [type, group] of Object.entries(data.merged_by_type)) {
      if (!Array.isArray(group)) { invalid = true; continue; }
      for (const item of group) add(item, undefined, type);
    }
  } else if (data.merged_by_type != null) invalid = true;
  if (!rows && (invalid || data.total !== 0 && (data.total !== undefined || !Array.isArray(data.results)))) return "protocol";
  return truncated || found.size > limit ? "truncated" : invalid ? "bad_rows" : undefined;
}

// PanSou iterates Go maps, so even two reads of the same cached response can arrive
// in a different order. Give each channel one turn per round before the 500-row cap.
function stableRows(found: Collected) {
  const ordered = [...found].sort(([a, left], [b, right]) =>
    (Date.parse(right.hit.postedAt ?? "") || 0) - (Date.parse(left.hit.postedAt ?? "") || 0) ||
    (a < b ? -1 : a > b ? 1 : 0));
  const counts = new Map<ConnectorChannel, number>();
  return ordered.map(([, row]) => {
    const channel = row.hit.kind === "share" ? row.hit.brand : "magnet";
    const round = counts.get(channel) ?? 0;
    counts.set(channel, round + 1);
    return { row, round };
  }).sort((a, b) => a.round - b.round).slice(0, limit).map(entry => entry.row);
}

function reply(found: Collected, readOnly: boolean, reason?: ConnectorFaultCode, sessionToken?: string): ConnectorMediaReply {
  const primary: ConnectorMediaHit[] = [];
  const additional: ConnectorMediaHit[] = [];
  for (const { hit, credits } of readOnly || found.size > limit ? stableRows(found) : found.values()) {
    const [first, ...rest] = credits;
    primary.push(first ? { ...hit, upstream: first } : hit);
    for (const upstream of rest) {
      // Reserve a row for every distinct link before distributing extra credits.
      if (found.size + additional.length >= limit) { reason = "truncated"; break; }
      additional.push({ ...hit, upstream });
    }
  }
  // A single raw message title can expand into hundreds of separate rows.
  const results: ConnectorMediaHit[] = [];
  let bytes = 128; // leave room for the envelope
  for (const hit of [...primary, ...additional]) {
    const encoded = JSON.stringify(hit);
    // The caller never sees an exchanged token and cannot redact a reflected JWT.
    if (sessionToken && encoded.includes(sessionToken)) { reason = "protocol"; continue; }
    bytes += Buffer.byteLength(encoded) + 1;
    if (bytes > DISCOVERY_LIMITS.mediaSearch.maxBytes) { reason = "truncated"; break; }
    results.push(hit);
  }
  if (!results.length && reason) return { status: "fault", reason, results: [] };
  return reason ? { status: "degraded", reason, results } : { status: "ok", results };
}

function failureReason(error: unknown, signal: AbortSignal): ConnectorFaultCode {
  if (signal.aborted) return "timeout";
  if (!(error instanceof DiscoveryEndpointError)) return "upstream";
  if (error.status === 429) return "rate_limited";
  if (error.reason === "auth_failed") return "auth";
  if (error.reason === "body_too_large") return "truncated";
  if (error.reason === "unreachable" || error.reason === "http_error") return "upstream";
  return "protocol";
}

export async function fetchPanSou(
  baseUrl: string, input: ConnectorSearchRequest, options: PanSouOptions, readOnly: boolean,
): Promise<ConnectorMediaReply> {
  const url = normalizeDiscoveryBaseUrl(baseUrl);
  const signal = deadline(DISCOVERY_LIMITS.mediaSearch.timeoutMs, options.signal);
  const found: Collected = new Map();
  const allowed = new Set(input.channels ?? CONNECTOR_CHANNELS);
  let sessionToken: string | undefined;
  const finish = (reason?: ConnectorFaultCode) => reply(found, readOnly, reason, sessionToken);
  try {
    return await withSlot(new URL(url).origin, signal, async () => {
      const { diagnostics, request } = await connect(url, options, signal);
      if (options.panSouAccount) sessionToken = request.bearerToken;
      if (diagnostics.pluginCount === 0 && diagnostics.channelCount === 0) return finish("no_source");
      let incomplete: ConnectorFaultCode | undefined =
        diagnostics.tgReachable === false && diagnostics.channelCount !== 0 ? "upstream" : undefined;
      let compact = false;
      const poll = () => fetchDiscoveryJson(url + "/api/search", {
        ...request, ...DISCOVERY_LIMITS.mediaSearch, timeoutMs: 20_000,
        body: compact ? { kw: input.keyword, res: "merge", cloud_types: [...allowed] } : { kw: input.keyword, res: "all" },
      });
      let unchanged = 0;
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await waitForPoll(signal);
        let raw: unknown;
        try { raw = await poll(); }
        catch (error) {
          if (compact || !(error instanceof DiscoveryEndpointError) ||
              !(error instanceof DiscoveryEncodingError || error.reason === "body_too_large")) throw error;
          // Some plugins cut a multibyte character in the raw message content. Discard
          // that whole response and read a fresh, strictly decoded representation that
          // omits message bodies. Grouped links alone cannot establish completeness.
          compact = true;
          incomplete = "truncated";
          raw = await poll();
        }
        const before = found.size;
        const failure = collect(raw, allowed, found);
        if (failure === "bad_rows") incomplete ??= "protocol";
        else if (failure) return finish(failure);
        unchanged = found.size === before ? unchanged + 1 : 0;
        if (found.size && unchanged >= 2) break;
      }
      return finish(incomplete ?? (unchanged ? undefined : "truncated"));
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return finish(failureReason(error, signal));
  }
}
