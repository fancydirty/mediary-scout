import { z } from "zod";
import { brandOfUrl, canonicalizeInfoHash, canonicalizeShareCandidateUrl, resourceLinkKey, shareBrandOfHost } from "./acquisition-v2/resource-link.js";
import {
  CONNECTOR_CHANNELS, ConnectorChannelSchema, type ConnectorChannel, type ConnectorFaultCode,
  type ConnectorManifest, type ConnectorMediaHit, type ConnectorMediaReply, type ConnectorSearchRequest,
} from "./connector-protocol.js";
import { createDiscoveryCredentialGuard, type DiscoveryCredentialGuard } from "./discovery-credentials.js";
import {
  DISCOVERY_LIMITS, DiscoveryEncodingError, DiscoveryEndpointError, discoveryProbeFailure, fetchDiscoveryJson, fetchResolvedDiscoveryJson,
  isRetiredDiscoveryBaseUrl, normalizeDiscoveryBaseUrl, type ConnectorManifestProbeResult, type DiscoveryEndpointOptions,
} from "./discovery-endpoint.js";
import {
  compareShareRank, compareTitleRank, createPostedAtEvidence, makeShareRank, makeTitleRank, normalizePostedAt,
  recordPostedAtEvidence, resolvePostedAtEvidence, validPostedAtMs,
  type PostedAtEvidence, type ShareRank, type TitleRank,
} from "./discovery-evidence.js";

/** Format capabilities only. Each installation has its own sources and availability. */
export const PANSOU_MANIFEST: ConnectorManifest = {
  protocol: "mediary-connector", protocolVersion: 1, id: "compat-search", name: "自定义搜索服务", version: "1.0.0",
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
const authError = () => new DiscoveryEndpointError("auth_failed", "身份验证未通过，请检查认证方式和登录信息。");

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
    throw new DiscoveryEndpointError("invalid_url", "当前地址不能用作搜索服务。");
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
  if (!parsed.success) throw new DiscoveryEndpointError("invalid_json", "未识别到搜索服务，请检查服务根地址。");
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

function hasNoPanSouSources(diagnostics: PanSouDiagnostics): boolean {
  return diagnostics.channelCount === 0 && diagnostics.pluginCount === 0;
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
    if (hasNoPanSouSources(diagnostics)) {
      return { ok: false, reason: "invalid_manifest", message: "该服务未启用任何搜索频道或插件，暂不可用于搜索。" };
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
    if (slot.waiters.size >= 32) throw new DiscoveryEndpointError("http_error", "搜索队列已满。", 429);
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
type CollectedEntry = {
  hit: ConnectorMediaHit;
  titleRank: TitleRank;
  shareRank?: ShareRank;
  postedAt: PostedAtEvidence;
  credits: Set<string>;
};
type Collected = Map<string, CollectedEntry>;

function isHitTainted(hit: ConnectorMediaHit, guard: DiscoveryCredentialGuard): boolean {
  if (!guard.active) return false;
  if (guard.matchesValue(hit.title) || guard.matchesValue(hit.postedAt) || guard.matchesUpstream(hit.upstream)) return true;
  if (hit.kind === "share") return guard.matchesUrl(hit.url) || guard.matchesValue(hit.password);
  return guard.matchesValue(hit.infoHash);
}

const AMBIGUOUS_CHANNEL_HINTS = new Set([
  "unknown", "none", "null", "undefined",
  "pan115", "115pan", "pan123", "123pan", "quarkpan", "ucpan", "guangyapan", "tianyipan", "189", "cloud189",
]);
const EXTERNAL_CHANNEL_HINT = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// Only evaluate hints after the normal URL parsers have rejected this row.
// A mismatched hint must never conceal a broken link on a requested drive.
function canIgnoreUnparsedRow(
  item: Record<string, unknown>,
  group: Record<string, unknown> | undefined,
  url: string,
  bucket: string | undefined,
  allowed: Set<ConnectorChannel>,
  guard: DiscoveryCredentialGuard,
): boolean {
  if (item.type != null && typeof item.type !== "string") return false;
  const rawItemType = text(item.type);
  const rawBucketType = bucket === undefined ? "" : text(bucket);
  if (bucket !== undefined && !rawBucketType) return false;
  const itemType = rawItemType.toLowerCase();
  const bucketType = rawBucketType.toLowerCase();
  if (!itemType && !bucketType) return false;
  if (itemType && bucketType && itemType !== bucketType) return false;
  const hint = itemType || bucketType;
  if (/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(url)) return false;
  let hostBrand;
  if (/^https?:\/\//i.test(url)) {
    const parsed = URL.parse(url);
    if (!parsed?.hostname) return false;
    hostBrand = shareBrandOfHost(parsed.hostname);
  } else if (!/^ed2k:\S/i.test(url)) return false;
  if (guard.active && (
    guard.matchesUrl(url) ||
    guard.matchesAny([
      rawItemType, rawBucketType, text(item.work_title), text(item.note),
      text(group?.title), text(item.password), text(group?.channel), text(group?.unique_id),
    ]) ||
    guard.matchesUpstream(text(item.source))
  )) return false;
  if (hostBrand && allowed.has(hostBrand)) return false;
  const known = ConnectorChannelSchema.safeParse(hint);
  if (known.success) {
    if (allowed.has(known.data)) return false;
    if (hostBrand && hostBrand !== known.data) return false;
    return true;
  }
  return !AMBIGUOUS_CHANNEL_HINTS.has(hint) && EXTERNAL_CHANNEL_HINT.test(hint);
}

/** In res=all, total counts message groups. Merged links can exist even when total is zero. */
function collect(
  raw: unknown,
  allowed: Set<ConnectorChannel>,
  found: Collected,
  guard: DiscoveryCredentialGuard,
): ConnectorFaultCode | "bad_rows" | undefined {
  if (!record(raw) || !Number.isSafeInteger(raw.code)) return "protocol";
  if (raw.code !== 0) return raw.code === 429 ? "rate_limited" : raw.code === 403 || raw.code === 401 ? "auth" : "upstream";
  const data = raw.data;
  if (!record(data) || data.total !== undefined && (typeof data.total !== "number" || !Number.isSafeInteger(data.total) || data.total < 0)) {
    return "protocol";
  }
  let invalid = false;
  let truncated = false;
  let rows = 0;
  const deferred: Array<readonly [Record<string, unknown>, Record<string, unknown> | undefined, string | undefined]> = [];
  function add(item: unknown, group?: Record<string, unknown>, bucket?: string, allowDefer = true) {
    if (allowDefer) rows++;
    if (!record(item) || !text(item.url)) { invalid = true; return; }
    const url = text(item.url);
    const channel = brandOfUrl(url);
    if (!channel) {
      if (!canIgnoreUnparsedRow(item, group, url, bucket, allowed, guard)) invalid = true;
      return;
    }
    // Recognized for manual feedback, but not a restorable share channel.
    if (channel === "pikpak" || !allowed.has(channel)) return;
    const key = resourceLinkKey(url);
    if (!key) { invalid = true; return; }
    const ownTitle = text(item.work_title) || text(group?.title) || text(item.note);
    if (allowDefer && !ownTitle) {
      deferred.push([item, group, bucket]);
      return;
    }
    const prior = found.get(key);
    const title = ownTitle || prior?.hit.title;
    if (!title || /[\u0000\uD800-\uDFFF]/u.test(title) ||
        item.password != null && typeof item.password !== "string") { invalid = true; return; }
    const date = [text(item.datetime), text(group?.datetime)]
      .map(normalizePostedAt)
      .find((d): d is string => d !== undefined);
    const rawPassword = text(item.password);
    const channelName = text(group?.channel);
    const plugin = /^([\w.]+)-/.exec(text(group?.unique_id))?.[1];
    const rawSource = text(item.source);
    const upstream = channelName ? "tg." + channelName : plugin ? "plugin." + plugin : rawSource.replace(/^(tg|plugin):/, "$1.");
    let hit: ConnectorMediaHit;
    if (channel === "magnet") {
      const magnet = canonicalizeInfoHash(url);
      if (!magnet) { invalid = true; return; }
      hit = { title, ...(date ? { postedAt: date } : {}), kind: "magnet", infoHash: magnet.infoHash };
    } else {
      const share = canonicalizeShareCandidateUrl(url, channel, rawPassword);
      if (!share) { invalid = true; return; }
      hit = {
        title,
        ...(date ? { postedAt: date } : {}),
        kind: "share",
        brand: channel,
        url: share.url,
        ...(share.password ? { password: share.password } : {}),
      };
    }
    if (guard.active && (
      isHitTainted(hit, guard) ||
      guard.matchesUrl(url) ||
      guard.matchesAny([text(item.work_title), text(item.note), text(group?.title), rawPassword, channelName, plugin]) ||
      guard.matchesUpstream(rawSource) ||
      guard.matchesUpstream(upstream)
    )) {
      invalid = true;
      return;
    }
    const titleRank = makeTitleRank({
      title: hit.title,
      hasOwnTitle: Boolean(ownTitle),
      password: hit.kind === "share" ? hit.password : undefined,
      postedAt: date,
    });
    const shareRank = hit.kind === "share"
      ? makeShareRank({ url: hit.url, password: hit.password, postedAt: date })
      : undefined;
    let entry: CollectedEntry;
    if (!prior) {
      const postedAt = createPostedAtEvidence();
      recordPostedAtEvidence(postedAt, { title: ownTitle || undefined, hasOwnTitle: Boolean(ownTitle), postedAt: date });
      entry = { hit, titleRank, ...(shareRank ? { shareRank } : {}), postedAt, credits: new Set<string>() };
    } else {
      entry = prior;
      recordPostedAtEvidence(entry.postedAt, { title: ownTitle || undefined, hasOwnTitle: Boolean(ownTitle), postedAt: date });
      if (compareTitleRank(titleRank, entry.titleRank) > 0) {
        entry.titleRank = titleRank;
      }
      const nextPostedAt = resolvePostedAtEvidence(entry.postedAt, entry.titleRank.title);
      if (hit.kind === "share" && entry.hit.kind === "share") {
        if (shareRank && (!entry.shareRank || compareShareRank(shareRank, entry.shareRank) > 0)) {
          entry.shareRank = shareRank;
        }
        const chosen = entry.shareRank!;
        entry.hit = {
          title: entry.titleRank.title,
          ...(nextPostedAt ? { postedAt: nextPostedAt } : {}),
          kind: "share",
          brand: entry.hit.brand,
          url: chosen.url,
          ...(chosen.password ? { password: chosen.password } : {}),
        };
      } else if (entry.hit.kind === "magnet") {
        entry.hit = {
          title: entry.titleRank.title,
          ...(nextPostedAt ? { postedAt: nextPostedAt } : {}),
          kind: "magnet",
          infoHash: entry.hit.infoHash,
        };
      }
    }
    if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(upstream)) entry.credits.add(upstream);
    found.set(key, entry);
  }
  if (Array.isArray(data.results)) {
    if (typeof data.total === "number") {
      if (data.total > data.results.length) truncated = true;
      if (data.total < data.results.length) invalid = true;
    }
    for (const group of data.results) {
      if (!record(group)) { invalid = true; continue; }
      // Go nil []Link serializes as explicit null; treat as [] without masking missing or invalid fields.
      if (group.links === null) continue;
      if (!Array.isArray(group.links)) { invalid = true; continue; }
      for (const item of group.links) add(item, group);
    }
  } else if (data.results != null) invalid = true;
  if (record(data.merged_by_type)) {
    for (const [type, group] of Object.entries(data.merged_by_type)) {
      if (!Array.isArray(group)) { invalid = true; continue; }
      for (const item of group) add(item, undefined, type);
    }
  } else if (data.merged_by_type != null) invalid = true;
  for (const [item, group, bucket] of deferred) add(item, group, bucket, false);
  if (!rows && (invalid || data.total !== 0 && (data.total !== undefined || !Array.isArray(data.results)))) return "protocol";
  return invalid ? "bad_rows" : truncated || found.size > limit ? "truncated" : undefined;
}

const FAULT_SEVERITY: Record<ConnectorFaultCode, number> = {
  truncated: 1,
  unsupported_context: 2,
  no_source: 2,
  upstream: 3,
  timeout: 4,
  rate_limited: 4,
  protocol: 5,
  auth: 6,
};

function mergeFaultReason(
  current: ConnectorFaultCode | undefined,
  next: ConnectorFaultCode | undefined,
): ConnectorFaultCode | undefined {
  if (!current) return next;
  if (!next) return current;
  return FAULT_SEVERITY[next] > FAULT_SEVERITY[current] ? next : current;
}

// PanSou iterates Go maps, so even two reads of the same cached response can arrive
// in a different order. Give each channel one turn per round before the 500-row cap.
function stableRows(found: Collected) {
  const ordered = [...found].sort(([a, left], [b, right]) =>
    (validPostedAtMs(right.hit.postedAt) ?? 0) - (validPostedAtMs(left.hit.postedAt) ?? 0) ||
    (a < b ? -1 : a > b ? 1 : 0));
  const counts = new Map<ConnectorChannel, number>();
  return ordered.map(([, row]) => {
    const channel = row.hit.kind === "share" ? row.hit.brand : "magnet";
    const round = counts.get(channel) ?? 0;
    counts.set(channel, round + 1);
    return { row, round };
  }).sort((a, b) => a.round - b.round).slice(0, limit).map(entry => entry.row);
}

function reply(found: Collected, readOnly: boolean, reason?: ConnectorFaultCode, guard?: DiscoveryCredentialGuard): ConnectorMediaReply {
  const primary: ConnectorMediaHit[] = [];
  const additional: ConnectorMediaHit[] = [];
  for (const { hit, credits } of readOnly || found.size > limit ? stableRows(found) : found.values()) {
    const creditList = readOnly ? [...credits].sort() : [...credits];
    const [first, ...rest] = creditList;
    primary.push(first ? { ...hit, upstream: first } : hit);
    for (const upstream of rest) {
      // Reserve a row for every distinct link before distributing extra credits.
      if (found.size + additional.length >= limit) { reason = mergeFaultReason(reason, "truncated"); break; }
      additional.push({ ...hit, upstream });
    }
  }
  // A single raw message title can expand into hundreds of separate rows.
  const results: ConnectorMediaHit[] = [];
  let bytes = 128; // leave room for the envelope
  for (const hit of [...primary, ...additional]) {
    if (guard && isHitTainted(hit, guard)) { reason = mergeFaultReason(reason, "protocol"); continue; }
    const encoded = JSON.stringify(hit);
    bytes += Buffer.byteLength(encoded) + 1;
    if (bytes > DISCOVERY_LIMITS.mediaSearch.maxBytes) { reason = mergeFaultReason(reason, "truncated"); break; }
    results.push(hit);
  }
  if (!results.length && reason) return { status: "fault", reason, results: [] };
  return reason ? { status: "degraded", reason, results } : { status: "ok", results };
}

function failureReason(error: unknown, signal: AbortSignal, timedOut = false): ConnectorFaultCode {
  if (signal.aborted || timedOut) return "timeout";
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
  let incomplete: ConnectorFaultCode | undefined;
  let pollTimedOut = false;
  const allowed = new Set(input.channels ?? CONNECTOR_CHANNELS);
  let guard = createDiscoveryCredentialGuard({
    bearerToken: options.bearerToken,
    panSouAccount: options.panSouAccount,
  });
  const finish = (reason?: ConnectorFaultCode) => reply(found, readOnly, reason, guard);
  try {
    return await withSlot(new URL(url).origin, signal, async () => {
      const { diagnostics, request } = await connect(url, options, signal);
      if (options.panSouAccount && request.bearerToken) {
        guard = createDiscoveryCredentialGuard({
          bearerToken: options.bearerToken,
          panSouAccount: options.panSouAccount,
          sessionToken: request.bearerToken,
        });
      }
      if (hasNoPanSouSources(diagnostics)) return finish("no_source");
      if (diagnostics.tgReachable === false && diagnostics.channelCount !== 0) {
        incomplete = mergeFaultReason(incomplete, "upstream");
      }
      let compact = false;
      const poll = async () => {
        const pollController = new AbortController();
        const pollTimer = setTimeout(() => pollController.abort(), 20_000);
        pollTimer.unref?.();
        try {
          return await fetchDiscoveryJson(url + "/api/search", {
            ...request, ...DISCOVERY_LIMITS.mediaSearch,
            signal: AbortSignal.any([signal, pollController.signal]),
            timeoutMs: 20_000,
            body: compact ? { kw: input.keyword, res: "merge", cloud_types: [...allowed] } : { kw: input.keyword, res: "all" },
          });
        } catch (error) {
          if (pollController.signal.aborted && !signal.aborted) pollTimedOut = true;
          throw error;
        } finally {
          clearTimeout(pollTimer);
        }
      };
      let unchanged = 0;
      const requested = input.channels?.length ? new Set(input.channels) : undefined;
      const hasAllRequested = () => {
        if (!requested) return true;
        const seen = new Set<ConnectorChannel>();
        for (const { hit } of found.values()) seen.add(hit.kind === "share" ? hit.brand : "magnet");
        return [...requested].every(c => seen.has(c));
      };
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
          incomplete = mergeFaultReason(incomplete, "truncated");
          raw = await poll();
        }
        const before = found.size;
        const failure = collect(raw, allowed, found, guard);
        if (failure === "bad_rows") incomplete = mergeFaultReason(incomplete, "protocol");
        else if (failure === "truncated") incomplete = mergeFaultReason(incomplete, "truncated");
        else if (failure) return finish(mergeFaultReason(incomplete, failure));
        unchanged = found.size === before ? unchanged + 1 : 0;
        if (found.size && unchanged >= 2 && hasAllRequested()) break;
      }
      return finish(mergeFaultReason(incomplete, unchanged ? undefined : "truncated"));
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return finish(mergeFaultReason(incomplete, failureReason(error, signal, pollTimedOut)));
  }
}
