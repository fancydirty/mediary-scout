#!/usr/bin/env node
// Node >=22.13. Source setup only. No credentials in command arguments or reports.
import { discovery, HostError, readInput, request, setupHost } from "./host.mjs";

const usage = {
  usage: "node scripts/setup.mjs <doctor|claim|status|install|recheck|enable|disable|verify|search|finish> [--desktop|--admin|--ticket T] [--candidates]",
  stdin: { install: "{kind,baseUrl,test:{keyword,channels},...}", enable: "{id,rev}", disable: "{id,rev}",
    verify: "{sourceId,keyword,channels,...}", recheck: "{id,rev,test:{keyword,channels}}", search: "{keyword,...}" },
  target: "Keep one selector on every call. --desktop uses only the local desktop. --admin requires MEDIARY_BASE_URL and MEDIA_TRACK_AGENT_TOKEN. For pairing use --ticket T, setting MEDIARY_BASE_URL on claim.",
};
const channels = ["115", "123", "guangya", "quark", "uc", "tianyi", "magnet"];
const states = ["found", "empty", "skipped", "partial", "failed"];
const healthStatuses = ["ok", "degraded", "fault"];
const channelOutcomes = ["found", "empty", "partial", "failed"];
const genericKinds = ["connector", "http-json"];
const genericReasons = [
  "disabled", "no_media", "no_drive", "channel_mismatch", "missing_credential", "no_source",
  "no_sample", "no_capability", "unknown_source", "invalid_hits", "no_magnet",
  "unsupported_context", "unsupported_type", "incompatible_text",
  "upstream", "timeout", "rate_limited", "auth", "protocol", "truncated",
  "auth_failed", "invalid_url", "invalid_manifest", "invalid_json", "http_error",
  "unreachable", "redirect", "ssrf_blocked", "body_too_large", "request_too_large", "protocol_error",
];
const failureCodes = [
  "AUTH", "AUTH_FAILED", "BAD_HITS", "BAD_RESPONSE", "UNREACHABLE", "NO_MAGNET",
  "PROTOCOL", "TIMEOUT", "RATE_LIMITED", "UPSTREAM", "TRUNCATED",
  "HTTP_ERROR", "INVALID_JSON", "INVALID_URL", "INVALID_MANIFEST",
  "REDIRECT", "SSRF_BLOCKED", "BODY_TOO_LARGE", "REQUEST_TOO_LARGE",
  "UNSUPPORTED_CONTEXT", "NO_SOURCE",
];
const reservedNames = new Set(["constructor", "prototype", "__proto__", "toString", "valueOf", "hasOwnProperty"]);
const emptySet = new Set();

const isObject = value => !!value && typeof value === "object" && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const isUuid = value => typeof value === "string" && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const isNativeToken = value => typeof value === "string" && /^[a-z][a-z0-9]{1,31}$/.test(value) &&
  !genericKinds.includes(value) && value !== "composite" && !reservedNames.has(value);
const isSourceKind = value => genericKinds.includes(value) || isNativeToken(value);

function requireValue(ok) {
  if (!ok) throw new HostError("invalid_response");
}
function requireInput(ok) {
  if (!ok) throw new HostError("invalid_input");
}
function channelList(value) {
  requireValue(Array.isArray(value) && value.every(c => channels.includes(c)));
  return [...new Set(value)];
}
function parseScopedReason(value) {
  if (typeof value !== "string") return null;
  const match = /^([A-Z][A-Z0-9]{1,31})_([A-Z][A-Z0-9_]{1,31})$/.exec(value);
  if (!match || !failureCodes.includes(match[2])) return null;
  return { prefix: match[1], tag: match[1].toLowerCase() };
}
function reason(value, scopeTags = emptySet) {
  if (typeof value !== "string") return {};
  if (genericReasons.includes(value)) return { reason: value };
  const scoped = parseScopedReason(value);
  if (scoped && (scoped.prefix === "CONNECTOR" || scopeTags.has(scoped.tag))) return { reason: value };
  return {};
}
function sourceId(value, singletons = emptySet) {
  requireValue(isUuid(value) || (isNativeToken(value) && singletons.has(value)));
  return value;
}
function parseDiagnostics(raw) {
  if (raw === undefined) return undefined;
  requireValue(isObject(raw));
  const entries = Object.entries(raw);
  requireValue(entries.length <= 16);
  const out = {};
  for (const [key, value] of entries) {
    requireValue(/^[a-z][a-zA-Z0-9]{1,31}$/.test(key) && !reservedNames.has(key));
    requireValue(typeof value === "boolean" || count(value));
    out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseChannelHealth(raw, declared) {
  if (raw === undefined) return undefined;
  requireValue(isObject(raw));
  const out = {};
  for (const [channel, entry] of Object.entries(raw)) {
    requireValue(channels.includes(channel) && isObject(entry) &&
      healthStatuses.includes(entry.status) &&
      channelOutcomes.includes(entry.outcome) &&
      (entry.matched === undefined || typeof entry.matched === "boolean"));
    if (!declared.includes(channel)) continue;
    out[channel] = {
      status: entry.status,
      outcome: entry.outcome,
      ...(entry.matched !== undefined ? { matched: entry.matched } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

// Never emit raw result objects. Even the labels in a successful response come from outside Mediary.
function sourceInfo(raw, allowSingleton = false) {
  requireValue(isObject(raw) && isObject(raw.capabilities));
  const { id, revision, kind, enabled, capabilities, lastMedia } = raw;
  const managed = isUuid(id);
  const singleton = allowSingleton && isNativeToken(id) && id === kind && revision === undefined;
  requireValue(isSourceKind(kind) && typeof enabled === "boolean" &&
    (managed ? count(revision) && revision > 0 : singleton) &&
    (capabilities.subtitles === "none" || capabilities.subtitles === "text-v1"));
  const media = channelList(capabilities.media);
  if (lastMedia !== undefined) requireValue(isObject(lastMedia));
  const mediaChannels = lastMedia ? parseChannelHealth(lastMedia.channels, media) : undefined;
  return { id, revision: managed ? revision : undefined, kind, enabled,
    media, textSubtitles: capabilities.subtitles === "text-v1",
    ...(raw.issue === "missing_credential" ? { issue: raw.issue } : {}),
    ...(healthStatuses.includes(raw.lastProbe) ? { lastProbe: raw.lastProbe } : {}),
    ...(healthStatuses.includes(lastMedia?.status) ? { lastMedia: lastMedia.status } : {}),
    ...(states.includes(lastMedia?.outcome) || mediaChannels ? {
      lastQuery: {
        ...(states.includes(lastMedia?.outcome) ? { outcome: lastMedia.outcome } : {}),
        matched: channelList(lastMedia?.matched ?? []),
        ...(mediaChannels ? { channels: mediaChannels } : {}),
      },
    } : {}),
  };
}

function inventory(raw, host) {
  requireValue(isObject(raw) && isObject(raw.environment) && Array.isArray(raw.sources));
  const { desktop, role } = raw.environment;
  requireValue(typeof desktop === "boolean" && ["standalone", "host"].includes(role));
  if (host.desktop && !desktop || host.clear && desktop) throw new HostError("wrong_host");
  const active = channelList(raw.channels);
  const sources = raw.sources.map(s => sourceInfo(s, true));
  requireValue(new Set(sources.map(s => s.id)).size === sources.length);
  const drives = active.filter(c => c !== "magnet").map(channel => {
    const available = [channel];
    if (active.includes("magnet") && ["115", "123", "guangya"].includes(channel)) available.push("magnet");
    const relevant = sources.filter(s => available.some(c => s.media.includes(c)));
    const enabled = relevant.filter(s => s.enabled);
    const configured = available.filter(c => enabled.some(s => !s.issue && s.media.includes(c)));
    const issues = !relevant.length ? ["missing"] : !enabled.length ? ["disabled"] :
      enabled.flatMap(s => {
        const supported = available.filter(c => s.media.includes(c));
        const byChannel = s.lastQuery?.channels;
        const mediaIssues = byChannel
          ? supported.map(c => byChannel[c]?.status).filter(status => status && status !== "ok")
          : [s.lastMedia];
        return [s.issue, s.lastProbe, ...mediaIssues].filter(issue => issue && issue !== "ok");
      });
    return { channel, available, configured, issues: [...new Set(issues)] };
  });
  return { environment: { desktop, role }, channels: active, sources, drives };
}

const authorizedSingletons = inv => new Set(inv.sources.filter(s => !isUuid(s.id)).map(s => s.id));

function observation(raw, singletons = emptySet, scopeTags = emptySet) {
  if (raw === undefined) return;
  requireValue(isObject(raw) && states.includes(raw.status) && count(raw.count));
  const id = raw.sourceId !== undefined ? sourceId(raw.sourceId, singletons) : undefined;
  const tags = id && singletons.has(id) ? new Set([...scopeTags, id]) : scopeTags;
  return { status: raw.status, count: raw.count, sourceId: id,
    ...(raw.matched !== undefined ? { matched: channelList(raw.matched) } : {}),
    ...(raw.channels !== undefined ? { channels: channelList(raw.channels) } : {}),
    ...reason(raw.reason, tags),
    ...(Array.isArray(raw.missing) ? { missing: raw.missing.filter(k => ["tmdbId", "imdbId", "season", "episode", "year"].includes(k)) } : {}),
  };
}

function inspected(result, id, requested, source, singletons = emptySet, extraTags = emptySet) {
  const verifiedSource = sourceId(id, singletons);
  if (!isObject(result) || result.sourceId !== verifiedSource) return { verified: false, error: "missing_verification" };
  requireValue(result.status === undefined || ["failed", "skipped"].includes(result.status));
  requireValue(result.manifest === undefined || isObject(result.manifest));
  const manifest = result.manifest?.status;
  requireValue(manifest === undefined || ["ok", "failed", "changed"].includes(manifest));
  requireValue(result.subtitles === undefined || isObject(result.subtitles));
  const scopeTags = new Set([
    ...extraTags,
    ...(singletons.has(verifiedSource) ? [verifiedSource] : []),
    ...(source && isNativeToken(source.kind) ? [source.kind] : []),
  ]);
  const media = observation(result.media, singletons, scopeTags);
  const subtitles = result.subtitles && {
    search: observation(result.subtitles.search, singletons, scopeTags),
    fetch: observation(result.subtitles.fetch, singletons, scopeTags),
  };
  const diagnostics = parseDiagnostics(result.diagnostics);
  const checks = [media, subtitles?.search, subtitles?.fetch].filter(Boolean);
  // A hit from an arbitrary channel cannot establish coverage of the user's selected drive.
  const needsTarget = !!media && !requested?.length;
  const verified = !needsTarget && checks.length > 0 && !result.status && (!result.manifest || manifest === "ok") &&
    checks.every(c => c.status === "found" && c.count > 0 && c.sourceId === verifiedSource) &&
    (!media || !!media.matched?.length && media.matched.every(c => !source || source.media.includes(c))) &&
    (!media?.channels || (!requested || requested.every(c => media.channels.includes(c))) &&
      media.matched.every(c => media.channels.includes(c))) &&
    (!requested || requested.every(c => media?.matched?.includes(c))) &&
    (!source?.media.length || !!media) && (!source?.textSubtitles || !!subtitles) &&
    (!subtitles || !!subtitles.search && !!subtitles.fetch) && source?.enabled !== false;
  const check = { sourceId: verifiedSource, media, subtitles: subtitles || undefined, diagnostics,
    ...reason(result.reason, scopeTags),
    ...(manifest ? { manifest: { status: manifest, ...reason(result.manifest.reason, scopeTags) } } : {}),
    ...(result.status ? { status: result.status } : {}),
  };
  return { verified, ...(needsTarget ? { error: "target_required" } : {}), check };
}

function validSnapshotId(value, allowedPrefixes) {
  if (value === undefined) return true;
  if (typeof value !== "string") return false;
  const match = /^([a-z][a-z0-9]{1,31})_([a-f\d]{12,16})$/.exec(value);
  return !!match && (match[1] === "connector" || match[1] === "composite" || allowedPrefixes.has(match[1]));
}

function needsAuthorizedInventory(result) {
  if (!isObject(result)) return false;
  if (typeof result.snapshotId === "string" && !/^(?:connector|composite)_[a-f\d]{12,16}$/.test(result.snapshotId)) {
    const match = /^([a-z][a-z0-9]{1,31})_[a-f\d]{12,16}$/.exec(result.snapshotId);
    if (match && isNativeToken(match[1])) return true;
  }
  const scopedReason = value => {
    const parsed = parseScopedReason(value);
    return !!parsed && parsed.prefix !== "CONNECTOR" && isNativeToken(parsed.tag);
  };
  if (scopedReason(result.reason)) return true;
  if (Array.isArray(result.searches) && result.searches.some(s =>
    isObject(s) && (isNativeToken(s.sourceId) || scopedReason(s.reason)))) return true;
  if (Array.isArray(result.candidates) && result.candidates.some(c =>
    isObject(c) && Array.isArray(c.origins) && c.origins.some(o => isObject(o) && isNativeToken(o.sourceId)))) return true;
  return false;
}

function searchReport(result, query, show, singletons = emptySet) {
  requireValue(isObject(result) && Array.isArray(result.searches));
  const { status, total, nextOffset, snapshotId, candidates } = result;
  const searches = result.searches.map(s => observation(s, singletons));
  const activeSingletons = new Set(searches.map(s => s.sourceId).filter(id => id && singletons.has(id)));
  requireValue(states.includes(status) && count(total) && Array.isArray(candidates) &&
    (nextOffset === null || count(nextOffset)) && total >= candidates.length &&
    (status !== "found" || (total > 0 && (candidates.length || query.offset >= total))) &&
    (status !== "empty" || !total) &&
    validSnapshotId(snapshotId, activeSingletons));
  const matched = channelList(candidates.map(c => (requireValue(isObject(c)), c.channel)));
  requireValue(!query.channels || matched.every(c => query.channels.includes(c)));
  for (const c of candidates) {
    requireValue(typeof c.title === "string" && Array.isArray(c.origins));
    for (const o of c.origins) {
      requireValue(isObject(o));
      sourceId(o.sourceId, activeSingletons);
    }
  }
  const degraded = searches.some(s => s.status === "partial" || s.status === "failed");
  const reportStatus = (status === "found" || status === "empty") && degraded
    ? (searches.every(s => s.status === "failed" || s.status === "skipped") ? "failed" : "partial")
    : status;
  const report = { status: reportStatus, ...reason(result.reason, activeSingletons), total, nextOffset, snapshotId, matched, searches };
  if (show) report.candidates = candidates.map(c => ({
    channel: c.channel, title: c.title.replace(/(?:https?:\/\/|magnet:\?)[^\s]+|ms_setup_[\w-]+/giu, "…")
      .replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").trim().slice(0, 240),
    origins: c.origins.map(o => ({ sourceId: o.sourceId })),
    ...(count(c.sizeBytes) ? { sizeBytes: c.sizeBytes } : {}),
  }));
  return report;
}

async function pairing(host, operation, ticket) {
  try {
    const { status, code, expiresAt } = await request(host, "/api/agent/source-setup", { operation, ticket });
    if (operation === "finish") {
      requireValue(status === "finished");
      await host.clear();
      return { status };
    }
    requireValue(["pending", "approved"].includes(status) && typeof expiresAt === "string" && Number.isFinite(Date.parse(expiresAt)));
    if (status === "pending") requireValue(typeof code === "string" && /^\d{6}$/.test(code));
    return { status, expiresAt: new Date(expiresAt).toISOString(), ...(status === "pending" ? { code } : {}) };
  } catch (e) {
    if (e.status !== 410) throw e;
    await host.clear();
    return { status: "expired" };
  }
}

async function main([operation, ...args]) {
  if (operation === "--help") return usage;
  const show = operation === "search" && args.includes("--candidates");
  if (show) args.splice(args.indexOf("--candidates"), 1);
  const pair = ["claim", "status", "finish"].includes(operation);
  const [selector, ticket] = args;
  const paired = selector === "--ticket" && args.length === 2;
  const direct = args.length === 0 || args.length === 1 && ["--admin", "--desktop"].includes(selector);
  if (pair ? !paired : (!direct && !paired) || !["doctor", "verify", "search", "install", "recheck", "enable", "disable"].includes(operation)) {
    throw new HostError("usage");
  }
  const host = await setupHost(selector, ticket, operation === "claim");
  if (pair) return pairing(host, operation, ticket);
  if (operation === "doctor") return inventory(await discovery(host, "list"), host);

  const input = await readInput(80 * 1024);
  if (!isObject(input) || input.operation !== undefined && input.operation !== operation) throw new HostError("invalid_input");
  // The desktop can restart on a new port or a container can own its old one.
  // Verify this invocation's target before sending a query or a source secret.
  let inv = host.desktop ? inventory(await discovery(host, "list"), host) : undefined;
  const loadSingletons = async () => authorizedSingletons(inv ??= inventory(await discovery(host, "list"), host));

  if (operation === "search") {
    if (input.channels !== undefined) {
      requireInput(Array.isArray(input.channels) && input.channels.every(c => channels.includes(c)));
    }
    if (input.snapshotId !== undefined) {
      const match = typeof input.snapshotId === "string" && /^([a-z][a-z0-9]{1,31})_([a-f\d]{12,16})$/.exec(input.snapshotId);
      requireInput(!!match && (match[1] === "connector" || match[1] === "composite" || isNativeToken(match[1])));
      if (match[1] !== "connector" && match[1] !== "composite") {
        const singletons = await loadSingletons();
        if (!singletons.has(match[1])) throw new HostError("unknown_source");
      }
    }
    if (input.sourceIds !== undefined) {
      requireInput(Array.isArray(input.sourceIds) && input.sourceIds.length > 0 &&
        input.sourceIds.every(id => isUuid(id) || isNativeToken(id)));
      const requestedSingletons = input.sourceIds.filter(id => !isUuid(id));
      if (requestedSingletons.length) {
        const singletons = await loadSingletons();
        if (requestedSingletons.some(id => !singletons.has(id))) throw new HostError("unknown_source");
      }
    }
    const result = await discovery(host, operation, input);
    const singletons = inv ? authorizedSingletons(inv)
      : needsAuthorizedInventory(result) ? await loadSingletons() : emptySet;
    return searchReport(result, input, show, singletons);
  }
  if (operation === "verify") {
    requireInput(isUuid(input.sourceId) || isNativeToken(input.sourceId));
    if (input.channels !== undefined) {
      requireInput(Array.isArray(input.channels) && input.channels.every(c => channels.includes(c)));
    }
    let singletons = inv ? authorizedSingletons(inv) : emptySet;
    if (!isUuid(input.sourceId)) {
      singletons = await loadSingletons();
      if (!singletons.has(input.sourceId)) throw new HostError("unknown_source");
    }
    const result = await discovery(host, operation, input);
    if (!inv && needsAuthorizedInventory({
      reason: result?.reason,
      searches: [result?.media, result?.subtitles?.search, result?.subtitles?.fetch],
    })) {
      singletons = await loadSingletons();
    }
    const known = inv?.sources.find(s => s.id === input.sourceId);
    const extraTags = known && isNativeToken(known.kind) ? new Set([known.kind]) : emptySet;
    return inspected(result, input.sourceId, input.channels, known, singletons, extraTags);
  }

  const install = operation === "install";
  if (install) {
    requireInput(isSourceKind(input.kind));
    if (input.scope !== undefined) {
      requireInput(input.scope === "tested" && input.replace === undefined &&
        Array.isArray(input.test?.channels) && input.test.channels.length > 0);
    }
    if (input.replace !== undefined) {
      requireInput(isObject(input.replace) && isUuid(input.replace.id) && count(input.replace.rev) && input.replace.rev > 0);
    }
  } else {
    requireInput(isUuid(input.id) && count(input.rev) && input.rev > 0);
  }
  if ((install || operation === "recheck") && input.test?.channels !== undefined) {
    requireInput(Array.isArray(input.test.channels) && input.test.channels.every(c => channels.includes(c)));
  }
  const body = install || operation === "recheck" ? { ...input, operation } : {
    operation: "setEnabled", id: input.id, rev: input.rev, enabled: operation === "enable",
  };
  let response;
  try {
    response = await request(host, "/api/agent/sources", body);
  } catch (error) {
    if (!install || !(error instanceof HostError) || error.message !== "unverified" || !isObject(error.check) || !isUuid(error.check.sourceId)) throw error;
    const extraTags = isNativeToken(input.kind) ? new Set([input.kind]) : emptySet;
    const { check } = inspected(error.check, error.check.sourceId, input.test?.channels, undefined, emptySet, extraTags);
    return { error: "unverified", http: error.status, saved: false, verified: false, check };
  }
  requireValue(response.ok === true);
  const source = sourceInfo(response.source, false);
  const expected = install ? input.replace : input;
  if (operation === "recheck") {
    requireValue(source.enabled && source.id === input.id && source.revision === input.rev);
    return { source, ...inspected(response.check, source.id, input.test?.channels, source) };
  }
  requireValue(!expected || source.id === expected.id && (install ? source.revision > expected.rev : source.revision >= expected.rev));
  if (!install) {
    requireValue(source.enabled === body.enabled);
    return { saved: true, source };
  }
  requireValue(source.kind === input.kind);
  if (input.scope === "tested" && (source.media.length !== new Set(input.test.channels).size ||
      input.test.channels.some(channel => !source.media.includes(channel)))) {
    return { saved: true, source, verified: false, error: "scope_mismatch" };
  }
  return { saved: true, source, ...inspected(response.check, source.id, input.test?.channels, source) };
}

main(process.argv.slice(2)).then(result => {
  console.log(JSON.stringify(result));
  if (result.verified === false || ["expired", "failed", "partial", "skipped"].includes(result.status)) process.exitCode = 1;
}).catch(error => {
  const code = error instanceof HostError ? error.message : "invalid_input_or_unreachable";
  console.error(JSON.stringify({ error: code, http: error instanceof HostError ? error.status : undefined,
    ...(code === "usage" ? usage : {}) }));
  process.exitCode = code === "usage" ? 2 : 1;
});
