import { stat } from "node:fs/promises";
import {
  createSubtitleProviderFromConfig, resolveLocalSubtitleFilePath, readLocalSubtitleFile, inspectSubtitleText,
  cinemaSubtitlePreferenceAt, normalizeSubtitleScopeKey, type AssrtCandidate, type LocalSubtitle,
  type MediaType, type SubtitleProviderConfig, type SubtitleSearchIssue, type WorkflowRepository,
} from "@media-track/workflow";
import {
  classifyDevicePresence, parseSubtitleDeclaration, SUBTITLE_CAPABILITY_KEY, subtitleLogicalKey, validSubtitleTarget,
  cleanSubtitleTitle, safeSubtitleLabel, subtitleRelease, subtitleLanguageLabel, subtitleCandidateScore, type SubtitleHints,
  type SubtitleDeclaration, type SubtitleFailure, type SubtitleHost, type SubtitleTarget, type SyncEnvelope,
} from "@media-track/workflow/sync";
import { getCinemaRole } from "./sync/access";
import { deviceSummary } from "./sync/device-summary";
import { managedFor, subtitleRoot } from "./sync/v2-access";
import type { CinemaRole } from "./sync-types";

export type SubtitleOrigin = "local" | "cinema" | "session" | "drive" | "embedded";
export type SubtitleAvailability = "available" | "needs_network" | "failed";
export type SubtitleCapabilities = {
  lookupMode: "local" | "host" | "none";
  uploadMode: "local" | "host" | "session" | "none";
  availability: "ready" | "unconfigured" | "offline" | "unsupported" | "restricted" | "source_failed";
  hostOnline: boolean;
  hostSupportsLookup: boolean;
  hostSupportsInbox: boolean;
  canConfigureSources: boolean;
  canUpload: boolean;
  canSetLocalDefault: boolean;
  canRemoveShared: boolean;
  hostEpoch: number;
  expiresAt: number | null;
};

export const subtitleMessages = {
  empty_query: "请输入搜索关键词。",
  invalid_target: "请先选中要挂载字幕的影片或剧集。",
  invalid_query: "请使用不超过 200 个字符的片名。",
  too_large: "字幕文件过大。单文件上限 20 MiB，ZIP 字幕包上限 25 MiB。",
  not_in_library: "没有在片库中找到这部影片或这一集。",
  unconfigured: "尚未连接字幕来源。",
  timeout: "查找字幕超时，尚未导入任何字幕。可以重试。",
  rate_limited: "字幕来源请求过于频繁，请稍后重试。",
  source_failed: "字幕来源暂时不可用，请稍后重试。",
  candidate_expired: "这份候选已经失效，请重新查找。",
  invalid_file: "这份字幕没有匹配的剧集或有效台词，请换一份。",
  quota: "字幕收件空间已满，请稍后重试。",
  session_full: "临时字幕已满，请先移除不用的字幕。",
  busy: "字幕请求排队已满，请稍后再试。",
  unavailable: "主机暂时无法处理字幕，请稍后重试。",
  offline: "主机暂未在线，可先上传本地字幕。",
  unsupported: "主机暂不支持代查，可先上传本地字幕。",
  restricted: "当前设备无法管理字幕。",
  partition_changed: "影院身份已变化，请重新打开详情。",
} satisfies Record<SubtitleFailure | "empty_query" | "invalid_query" | "too_large" | "invalid_target" | "offline" | "unsupported" | "restricted" | "partition_changed" | "session_full" | "busy", string>;

export function subtitleError(code: keyof typeof subtitleMessages, status?: number) {
  const codes: Partial<Record<typeof code, number>> = {
    too_large: 413, timeout: 504, rate_limited: 429, source_failed: 502, candidate_expired: 410, invalid_file: 422, quota: 507,
    session_full: 507, busy: 503, not_in_library: 404, unavailable: 503, offline: 503, unsupported: 409, restricted: 403, partition_changed: 403,
  };
  return Response.json({ ok: false, code, error: subtitleMessages[code] },
    { status: status ?? codes[code] ?? 400, headers: { "Cache-Control": "private, no-store" } });
}

export async function localSubtitleConfig(repo: WorkflowRepository, accountId: string, mode: "use" | "inspect" = "use") {
  const { getAccountScopedSettings, getAccountSubtitleConfig } = await import("./workflow-runtime");
  return getAccountSubtitleConfig(getAccountScopedSettings(accountId, repo), repo, mode);
}

export function supportsSubtitleType(cfg: SubtitleProviderConfig, mediaType: MediaType) {
  return !!(cfg.assrtToken?.trim() || cfg.subdlApiKey?.trim() ||
    cfg.connectors?.some(c => !c.query?.types || c.query.types.includes(mediaType)));
}

export type SubtitleBatch = (items: AssrtCandidate[], pending: number) => Promise<void> | void;

export async function searchSubtitleSources(cfg: SubtitleProviderConfig, keyword: string, signal: AbortSignal,
  hints: SubtitleHints = {}, onBatch?: SubtitleBatch) {
  const timer = AbortSignal.timeout(15_000);
  const provider = createSubtitleProviderFromConfig({ ...cfg, signal: AbortSignal.any([signal, timer]) });
  if (!provider) return { candidates: [], issue: "unconfigured" as const };
  const issues = new Set<SubtitleSearchIssue>();
  const candidates: AssrtCandidate[] = [];
  const append = async (rows: AssrtCandidate[], pending: number) => {
    signal.throwIfAborted();
    // Sort within a source. A slower source may append but must never move
    // a row out from under the user's finger.
    const batch = rows.slice().sort((a, b) => subtitleCandidateScore(b, hints) - subtitleCandidateScore(a, hints));
    candidates.push(...batch);
    if (pending) await onBatch?.(batch, pending);
  };
  const all = await provider.search(keyword, (issue = "source_failed") => issues.add(issue), onBatch ? append : undefined);
  if (!onBatch) await append(all, 0);
  signal.throwIfAborted();
  if (timer.aborted) issues.add("timeout");
  const issue = (["rate_limited", "timeout", "source_failed"] as const).find(i => issues.has(i));
  return { candidates, issue };
}

export async function trackedSubtitleTarget(repo: WorkflowRepository, accountId: string, target: SubtitleTarget) {
  if (!validSubtitleTarget(target)) return false;
  const states = await repo.listTrackedSeasonStates({ accountId, connectedStorageId: null });
  return states.some(s => s.title.tmdbId === target.tmdbId && s.title.type === target.mediaType &&
    (target.mediaType === "movie" || (s.season.seasonNumber === target.seasonNumber &&
      s.episodes.some(e => e.episodeCode === target.episodeCode))));
}

export async function confirmedSetting(repo: WorkflowRepository, accountId: string, logicalKey: string, author: string) {
  const row = await repo.getSyncStateRecord?.({ accountId, coll: "setting", logicalKey });
  if (!row || !row.remoteRev || row.localHash !== row.pushedHash) return null;
  try {
    const e = JSON.parse(row.envelopeJson) as SyncEnvelope;
    return !e.deleted && !e.mergeState && e.deviceId === author && e.logicalKey === logicalKey ? e.payload : null;
  } catch { return null; }
}

export async function hostDeclaration(repo: WorkflowRepository, accountId: string, host: SubtitleHost, now: number) {
  return parseSubtitleDeclaration(await confirmedSetting(repo, accountId, SUBTITLE_CAPABILITY_KEY, host.hostId), host, now);
}

export function subtitlePermissions(role: CinemaRole, mediaType: MediaType, local: boolean | null,
  online = false, declaration?: SubtitleDeclaration | null): SubtitleCapabilities {
  const manager = role === "standalone" || role === "host";
  const viewer = role === "viewer" || role === "standby";
  const supported = !!declaration?.mediaTypes.includes(mediaType);
  let availability: SubtitleCapabilities["availability"];
  let lookupMode: SubtitleCapabilities["lookupMode"] = "none";
  let uploadMode: SubtitleCapabilities["uploadMode"] = "none";
  if (manager) {
    if (local === null) availability = "source_failed";
    else if (local) availability = "ready";
    else availability = "unconfigured";
    if (availability === "ready") lookupMode = "local";
    uploadMode = "local";
  } else if (viewer) {
    if (!online) availability = "offline";
    else if (!declaration) availability = "unsupported";
    else if (supported) availability = "ready";
    else availability = "unconfigured";
    if (availability === "ready") lookupMode = "host";
    uploadMode = online && declaration?.inbox ? "host" : "session";
  } else {
    availability = "restricted";
  }
  return {
    lookupMode, uploadMode,
    availability, hostOnline: online, hostSupportsLookup: supported, hostSupportsInbox: !!declaration?.inbox,
    canConfigureSources: manager, canUpload: manager || viewer, canSetLocalDefault: manager || viewer,
    canRemoveShared: manager, hostEpoch: declaration?.hostEpoch ?? 0, expiresAt: declaration?.expiresAt ?? null,
  };
}

export async function subtitleCapabilities(repo: WorkflowRepository, accountId: string, mediaType: MediaType, demo = false) {
  const role = demo ? "quarantined" : await getCinemaRole(accountId, repo).catch(() => "quarantined" as const);
  const service = managedFor(repo);
  const host = service?.subtitleHost;
  if (role === "host" || role === "standalone") {
    const local = await localSubtitleConfig(repo, accountId, "inspect").then(cfg => supportsSubtitleType(cfg, mediaType), () => null);
    const snapshot = subtitlePermissions(role, mediaType, local);
    if (role === "host" && service && host) {
      const state = await service.summary();
      const live = state.online && state.access.view === "cinema" && state.role === "host" && !state.draining;
      return { ...snapshot, hostOnline: live, hostSupportsLookup: !!local, hostSupportsInbox: live && service.acceptsSubtitleUploads,
        hostEpoch: host.hostEpoch };
    }
    return snapshot;
  }
  if (role === "quarantined" || !host || !service) return subtitlePermissions(role, mediaType, false);
  const state = await service.summary();
  const { active, fresh } = deviceSummary(state);
  if (!active || state.role !== role) return subtitlePermissions("quarantined", mediaType, false);
  const primary = state.devices?.find(d => !d.self && d.slot === host.hostId && d.role === "host" &&
    (d.kind === "desktop" || d.kind === "nas"));
  const online = fresh && classifyDevicePresence(primary?.lastSeenAt, state.serverNow) === "online";
  const cap = await hostDeclaration(repo, accountId, host, service.estimatedServerNow());
  return subtitlePermissions(role, mediaType, false, online, cap);
}

const SUBTITLE_STAT_CONCURRENCY = 8;

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx]!);
    }
  }));
  return results;
}

export function isConfirmedSubtitleEnvelope(
  row: { remoteRev?: number | null; localHash?: string | null; pushedHash?: string | null; envelopeJson?: string | null } | null | undefined,
  expectedLogicalKey: string,
): boolean {
  if (!row || !row.remoteRev || row.remoteRev <= 0 || !row.localHash || row.localHash !== row.pushedHash || !row.envelopeJson) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(row.envelopeJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const envelope = parsed as Record<string, unknown>;
    if (envelope.deleted !== false || envelope.mergeState || envelope.logicalKey !== expectedLogicalKey) return false;
    const payload = envelope.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    return Object.keys(payload as Record<string, unknown>).length > 0;
  } catch {
    return false;
  }
}

type LibraryTrack = LocalSubtitle & {
  origin: SubtitleOrigin; syncPending?: boolean; deletable: boolean; availability: SubtitleAvailability;
  cinemaPreferred?: true; versionLabel?: string;
};

const historical = /^subtitle\.(?:MOVIE|S\d+E\d+|E\d+)\.(?:ass|ssa|srt|sup|vtt)$/i;
const legacyEvidence = new Map<string, { title: string; cues: number }>();
async function describeTrack(row: LocalSubtitle, rootDir: string | undefined, available: boolean) {
  const old = historical.test(row.fileName);
  const stored = safeSubtitleLabel(row.title, 80) ? cleanSubtitleTitle(row.title) : "";
  const inferred = subtitleLanguageLabel(row.language, row.title);
  let title = stored && !/^(?:双语字幕|雙語字幕|外挂字幕|中文)$/.test(stored) ? stored : inferred || "外挂字幕";
  let evidence = legacyEvidence.get(row.sha256);
  if (old && available && !evidence && row.ext !== "sup") {
    try {
      const data = await readLocalSubtitleFile({ storageKey: row.storageKey, ...(rootDir ? { rootDir } : {}) });
      if (data?.byteLength === row.sizeBytes) {
        const result = inspectSubtitleText(data.toString("utf8"), row.ext);
        const detected = result.usable && result.chinese
          ? (result.variant === "bilingual" ? (result.script === "hans" ? "简英双语" : result.script === "hant" ? "繁英双语" : "中英双语")
            : result.variant === "hans" ? "简体中文" : result.variant === "hant" ? "繁体中文" : "中文")
          : "";
        evidence = { title: detected, cues: result.usable && result.chinese ? result.cueCount : 0 };
        if (legacyEvidence.size >= 256) legacyEvidence.delete(legacyEvidence.keys().next().value!);
        legacyEvidence.set(row.sha256, evidence);
      }
    } catch { /* Keep the real stored metadata when a legacy file is unavailable. */ }
  }
  if (old && evidence?.title) title = evidence.title;
  const source = row.source === "assrt" ? "射手网" : row.source === "subdl" ? "SubDL" : row.source === "connector" ? "字幕连接器" : "";
  const pack = old && /^assrt:(\d+)$/.exec(row.sourceRef ?? "")?.[1];
  const detail = subtitleRelease(row.fileName).label;
  const versionLabel = [source, detail, pack && "合集 " + pack, old && evidence?.title && evidence.cues + " 条",
    !detail && row.sizeBytes > 0 && (row.sizeBytes < 1024 ? row.sizeBytes + " B" : (row.sizeBytes / 1024).toFixed(1) + " KB"),
  ].filter(Boolean).join(" · ");
  return { title, ...(versionLabel ? { versionLabel } : {}) };
}

export async function subtitleTracks(repo: WorkflowRepository, title: { accountId: string; tmdbId: number; mediaType: MediaType },
  capabilities: SubtitleCapabilities, seasonNumber?: number) {
  const service = managedFor(repo);
  const rows = await repo.listLocalSubtitles?.({ ...title, ...(seasonNumber === undefined ? {} : { seasonNumber }) }) ?? [];
  const root = subtitleRoot(repo).rootDir;
  const needsStat = Boolean(root && !capabilities.canRemoveShared);
  const choices = new Map<string, { at: number; id: string }>();
  const result: LibraryTrack[] =
    await mapWithConcurrency(rows, SUBTITLE_STAT_CONCURRENCY, async row => {
      let availability: SubtitleAvailability = "available";
      if (needsStat && root) {
        const file = await stat(resolveLocalSubtitleFilePath(root, row.storageKey)).catch(() => null);
        if (!file?.isFile() || file.size !== row.sizeBytes) availability = "needs_network";
      }
      let origin: SubtitleOrigin = "local";
      let syncPending = false;
      if (service?.attached) {
        const logicalKey = subtitleLogicalKey(row.mediaType, row.tmdbId, row.seasonNumber, row.episodeCode, row.sha256);
        const stateRow = await repo.getSyncStateRecord?.({ accountId: title.accountId, coll: "subtitle", logicalKey }).catch(() => null);
        if (isConfirmedSubtitleEnvelope(stateRow, logicalKey)) {
          origin = "cinema";
          const at = cinemaSubtitlePreferenceAt(JSON.parse(stateRow!.envelopeJson), row);
          const scope = normalizeSubtitleScopeKey(row.seasonNumber, row.episodeCode);
          if (at > (choices.get(scope)?.at ?? 0)) choices.set(scope, { at, id: row.id });
        } else {
          origin = "local";
          syncPending = true;
        }
      }
      const display = await describeTrack(row, root, availability === "available");
      return { ...row, ...display, origin, ...(syncPending ? { syncPending: true } : {}), deletable: capabilities.canRemoveShared, availability };
    });
  for (const row of result) {
    if (choices.get(normalizeSubtitleScopeKey(row.seasonNumber, row.episodeCode))?.id === row.id) row.cinemaPreferred = true;
  }
  if (capabilities.uploadMode === "host" || capabilities.uploadMode === "session") {
    for (const row of service?.subtitleSession?.list(title) ?? []) {
      if (seasonNumber !== undefined && row.seasonNumber !== seasonNumber) continue;
      result.push({ ...row, origin: "session", deletable: true, availability: "available" });
    }
  }
  return result;
}

export function exactSubtitleTarget(tmdbId: number, mediaType: MediaType, season: number | null, episode: string | number | null) {
  const seasonNumber = season ?? (mediaType === "movie" ? 0 : -1);
  const episodeCode = typeof episode === "number"
    ? "S" + String(seasonNumber).padStart(2, "0") + "E" + String(episode).padStart(2, "0")
    : episode || (mediaType === "movie" ? "MOVIE" : "");
  const target = { tmdbId, mediaType, seasonNumber, episodeCode };
  return validSubtitleTarget(target) ? target : null;
}
