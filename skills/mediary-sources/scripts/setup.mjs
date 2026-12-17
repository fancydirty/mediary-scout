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
const reasons = ["disabled", "no_media", "no_drive", "channel_mismatch", "missing_credential", "no_source",
  "no_sample", "invalid_hits", "no_magnet", "unsupported_context", "unsupported_type", "incompatible_text",
  "upstream", "timeout", "rate_limited", "auth", "protocol", "truncated", "auth_failed", "invalid_url",
  "invalid_manifest", "invalid_json", "http_error", "unreachable", "redirect", "ssrf_blocked", "body_too_large",
  "request_too_large", "protocol_error", "CONNECTOR_AUTH", "CONNECTOR_BAD_HITS", "PROWLARR_AUTH_FAILED",
  "PROWLARR_BAD_RESPONSE", "PROWLARR_UNREACHABLE"];
const reason = value => reasons.includes(value) ? { reason: value } : {};
const count = value => Number.isSafeInteger(value) && value >= 0;
function requireValue(ok) {
  if (!ok) throw new HostError("invalid_response");
}
function channelList(value) {
  requireValue(Array.isArray(value) && value.every(c => channels.includes(c)));
  return [...new Set(value)];
}
function sourceId(value) {
  requireValue(typeof value === "string" && (value === "prowlarr" || /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value)));
  return value;
}

// Never emit raw result objects. Even the labels in a successful response come from outside Mediary.
function sourceInfo(raw) {
  const { id, revision, kind, enabled, capabilities, lastMedia } = raw;
  requireValue(["pansou", "connector", "http-json", "prowlarr"].includes(kind) &&
    (kind === "prowlarr" || (count(revision) && revision > 0)) && typeof enabled === "boolean");
  return { id: sourceId(id), revision: count(revision) ? revision : undefined, kind, enabled,
    media: channelList(capabilities.media), textSubtitles: capabilities.subtitles === "text-v1",
    ...(raw.issue === "missing_credential" ? { issue: raw.issue } : {}),
    ...(["ok", "degraded", "fault"].includes(raw.lastProbe) ? { lastProbe: raw.lastProbe } : {}),
    ...(["ok", "degraded", "fault"].includes(lastMedia?.status) ? { lastMedia: lastMedia.status } : {}),
    ...(states.includes(lastMedia?.outcome) ? {
      lastQuery: { outcome: lastMedia.outcome, matched: channelList(lastMedia.matched ?? []) },
    } : {}),
  };
}

function inventory(raw, host) {
  const { desktop, role } = raw.environment ?? {};
  requireValue(typeof desktop === "boolean" && ["standalone", "host"].includes(role));
  if (host.desktop && !desktop || host.clear && desktop) throw new HostError("wrong_host");
  const active = channelList(raw.channels);
  const sources = raw.sources.map(sourceInfo);
  const drives = active.filter(c => c !== "magnet").map(channel => {
    const available = [channel];
    if (active.includes("magnet") && ["115", "123", "guangya"].includes(channel)) available.push("magnet");
    const relevant = sources.filter(s => available.some(c => s.media.includes(c)));
    const enabled = relevant.filter(s => s.enabled);
    const configured = available.filter(c => enabled.some(s => !s.issue && s.media.includes(c)));
    const issues = !relevant.length ? ["missing"] : !enabled.length ? ["disabled"] :
      enabled.flatMap(s => [s.issue, s.lastProbe, s.lastMedia].filter(issue => issue && issue !== "ok"));
    return { channel, available, configured, issues: [...new Set(issues)] };
  });
  return { environment: { desktop, role }, channels: active, sources, drives };
}

function observation(raw) {
  if (!raw) return;
  requireValue(states.includes(raw.status) && count(raw.count));
  return { status: raw.status, count: raw.count, sourceId: raw.sourceId && sourceId(raw.sourceId),
    ...(raw.matched ? { matched: channelList(raw.matched) } : {}),
    ...(raw.channels ? { channels: channelList(raw.channels) } : {}),
    ...reason(raw.reason),
    ...(Array.isArray(raw.missing) ? { missing: raw.missing.filter(k => ["tmdbId", "imdbId", "season", "episode", "year"].includes(k)) } : {}),
  };
}

function inspected(result, id, requested, source) {
  const verifiedSource = sourceId(id);
  if (!result || result.sourceId !== verifiedSource) return { verified: false, error: "missing_verification" };
  const media = observation(result.media);
  const subtitles = result.subtitles && { search: observation(result.subtitles.search), fetch: observation(result.subtitles.fetch) };
  const manifest = result.manifest?.status;
  const d = result.diagnostics;
  const diagnostics = d && { authEnabled: d.authEnabled === true,
    pluginCount: count(d.pluginCount) ? d.pluginCount : undefined,
    channelCount: count(d.channelCount) ? d.channelCount : undefined,
    tgReachable: typeof d.tgReachable === "boolean" ? d.tgReachable : undefined };
  const checks = [media, subtitles?.search, subtitles?.fetch].filter(Boolean);
  // A hit from an arbitrary channel cannot establish coverage of the user's selected drive.
  const needsTarget = !!media && !requested?.length;
  const verified = !needsTarget && checks.length > 0 && !result.status && (!result.manifest || manifest === "ok") &&
    checks.every(c => c.status === "found" && c.count > 0 && c.sourceId === id) &&
    (!media || !!media.matched?.length && media.matched.every(c => !source || source.media.includes(c))) &&
    (!requested || requested.every(c => media?.matched?.includes(c))) &&
    (!source?.media.length || !!media) && (!source?.textSubtitles || !!subtitles) &&
    (!subtitles || !!subtitles.search && !!subtitles.fetch) && source?.enabled !== false;
  const check = { sourceId: verifiedSource, media, subtitles: subtitles || undefined, diagnostics: diagnostics || undefined,
    ...reason(result.reason),
    ...(["ok", "failed", "changed"].includes(manifest) ? { manifest: { status: manifest, ...reason(result.manifest.reason) } } : {}),
    ...(["failed", "skipped"].includes(result.status) ? { status: result.status } : {}),
  };
  return { verified, ...(needsTarget ? { error: "target_required" } : {}), check };
}

function searchReport(result, query, show) {
  const { status, total, nextOffset, snapshotId, candidates } = result;
  requireValue(states.includes(status) && count(total) && Array.isArray(candidates) &&
    (nextOffset === null || count(nextOffset)) && total >= candidates.length &&
    (status !== "found" || (total > 0 && (candidates.length || query.offset >= total))) &&
    (status !== "empty" || !total) &&
    (snapshotId === undefined || typeof snapshotId === "string" && /^(?:connector|prowlarr|composite)_[a-f\d]{12,16}$/.test(snapshotId)));
  const matched = channelList(candidates.map(c => c.channel));
  requireValue(!query.channels || matched.every(c => query.channels.includes(c)));
  const report = { status, ...reason(result.reason), total, nextOffset, snapshotId, matched, searches: result.searches.map(observation) };
  if (show) report.candidates = candidates.map(c => ({
    channel: c.channel, title: c.title.replace(/(?:https?:\/\/|magnet:\?)[^\s]+|ms_setup_[\w-]+/giu, "…")
      .replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").trim().slice(0, 240),
    origins: c.origins.map(o => ({ sourceId: sourceId(o.sourceId) })),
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
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      input.operation !== undefined && input.operation !== operation) throw new HostError("invalid_input");
  // The desktop can restart on a new port or a container can own its old one.
  // Verify this invocation's target before sending a query or a source secret.
  if (host.desktop) inventory(await discovery(host, "list"), host);
  if (operation === "search" || operation === "verify") {
    const result = await discovery(host, operation, input);
    return operation === "search" ? searchReport(result, input, show) : inspected(result, input.sourceId, input.channels);
  }
  const install = operation === "install";
  const body = install || operation === "recheck" ? { ...input, operation } : {
    operation: "setEnabled", id: input.id, rev: input.rev, enabled: operation === "enable",
  };
  let response;
  try {
    response = await request(host, "/api/agent/sources", body);
  } catch (error) {
    if (!install || !(error instanceof HostError) || error.message !== "unverified" || !error.check?.sourceId) throw error;
    const { check } = inspected(error.check, error.check.sourceId, input.test?.channels);
    return { error: "unverified", http: error.status, saved: false, verified: false, check };
  }
  requireValue(response.ok === true);
  const source = sourceInfo(response.source);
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
