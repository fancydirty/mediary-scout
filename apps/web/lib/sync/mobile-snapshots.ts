import {
  DEFAULT_ACCOUNT_ID, isFreeLlmPreset, llmConfigError,
  loadEpisodeCopies, type ConnectedStorage, type NotificationEvent, type WorkflowRepository, type WorkflowRunActivity,
} from "@media-track/workflow";
import { normalizeCustomHeaders } from "@media-track/workflow/model-gate-shared";
import {
  canonicalJsonStringify, FREE_LLM_PRESET, MOBILE_ACTIVE_RUNS_SETTING_KEY, MOBILE_FEED_DIGEST_SETTING_KEY,
  MOBILE_SYNCED_LLM_SETTING_KEY, normalizeMobileLlmBaseUrl, parseMobileActiveRuns, parseMobileFeedDigest, parseMobileSyncedLlm,
  type MobileActiveRunItem, type MobileActiveRunsPayload, type MobileFeedAttentionItem, type MobileFeedDigestPayload,
  type MobileFeedLandedItem, type MobileFeedScheduledItem, type MobileSyncedLlmPayload,
} from "@media-track/workflow/sync";
import { activityStage } from "../activity-stage";
import { parseDisplaySeasonNumber } from "../episode-ranges";
import { feedTitleKey, indexBackdrops, readFeedEnrichment, tmdbArtworkPath } from "../feed/artwork";
import { buildEpisodeAirDateLookup, buildFeedTimelineDays, shanghaiDateKeyFromIso, shanghaiDateIso } from "../feed/feed-server-data";
import { buildNotificationDriveLookups, hasLandedContent } from "../notification-drive-labels";
import { getAccountScopedSettings, LAST_SWEEP_COMPLETED_AT_SETTING_KEY, resolveAgentModelConfig } from "../workflow-runtime";
import { cueEndpointScope, validModelEndpoint } from "../llm-endpoint-guard";
import { CENTER_SETTING } from "../llm-vault";
import { echoesCredential, echoesHeader, isMobileLlmCredential, sensitiveModelId } from "../llm-providers";
import { canManageCinema } from "./access";
import { closedNotices, deviceInventory, noticeScope, type DeviceInventory } from "../feed/inventory";
import { replacementTarget } from "../replacement-target";
import { portableDriveKey } from "./drive-policy";

const DAY_MS = 86_400_000;
const FEED_DAYS = 7;
const RUN_WINDOW_MS = 30 * 60_000;
const MAX_RUNS = 100;
// Includes the JSON escaping of setting.value, leaving room for the envelope,
// seal overhead and base64url expansion even at the largest allowed snapshot.
const SETTING_BUDGET_BYTES = 35_500;
const EPOCH = "1970-01-01T00:00:00.000Z";
const utf8 = new TextEncoder();
const settingSize = (value: unknown) => utf8.encode(JSON.stringify({ value: JSON.stringify(value) })).byteLength;
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const timestamp = (value: string | null | undefined): string | null => {
  const ms = Date.parse(value ?? "");
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const newest = (values: readonly (string | null | undefined)[]) => values.reduce<string | null>((latest, value) =>
  value && (!latest || value > latest) ? value : latest, null);
const text = (value: string, max = 144) => value.trim().slice(0, max).replace(/[\ud800-\udbff]$/, "").trimEnd();
const optionalText = (value: string | null | undefined, max = 144) => value == null ? null : text(value, max) || null;
const eligibleId = (id: number | null): id is number => id !== null && Number.isSafeInteger(id) && id > 0;
const validSeason = (season: number | null) => season !== null && Number.isSafeInteger(season) && season >= 0 ? season : null;

const MOBILE_FREE_LLM = { v: 1, mode: "kilo_free", ...FREE_LLM_PRESET, displayLabel: "Kilo 免费池" } as const;
function declineMobileLlm(fallbackReason: NonNullable<MobileSyncedLlmPayload["fallbackReason"]>, reason: string): MobileSyncedLlmPayload {
  return { ...MOBILE_FREE_LLM, displayLabel: "Kilo 免费池（" + reason + "）", fallbackReason };
}

export function mobileSharingOff(reason: string): MobileSyncedLlmPayload {
  return declineMobileLlm("sharing_disabled", reason);
}

/** Publish an explicit replacement on every refusal. Omitting the record
 * would leave the previous host credential active on older phones. */
export async function buildMobileLlm(repo: WorkflowRepository, accountId: string): Promise<MobileSyncedLlmPayload> {
  try {
    if (!await canManageCinema(accountId, repo)) return mobileSharingOff("仅影院主机可共享");
    const settings = getAccountScopedSettings(accountId, repo);
    const config = await resolveAgentModelConfig(settings, "cue", process.env, false);
    if (!config.baseURL || config.source === "free-preset" || llmConfigError(config) || !validModelEndpoint(config.baseURL)) {
      return { ...MOBILE_FREE_LLM, fallbackReason: "unconfigured" };
    }
    if (isFreeLlmPreset(config)) return MOBILE_FREE_LLM;
    const baseUrl = normalizeMobileLlmBaseUrl(config.baseURL);
    const saved = config.source === "db" && !!config.connectionId;
    // Unsaved HTTPS names may resolve entirely to LAN addresses too. A
    // bounded DNS classification can explain that refusal, never grant access.
    const scope = await cueEndpointScope(config.baseURL);
    if (scope === "private") return declineMobileLlm("private_primary_endpoint", "主机模型仅限本机或内网");
    if (!saved && baseUrl) return mobileSharingOff("请先在模型中心保存连接");
    if (scope === "unknown") return declineMobileLlm("dns_unverified", "暂时无法验证公网地址");
    if (!baseUrl || scope !== "public") return declineMobileLlm("incompatible_protocol", "主机模型地址不支持共享");
    const apiKey = config.apiKey;
    if ((apiKey && !isMobileLlmCredential(apiKey)) || echoesCredential(config.modelId!, apiKey ?? "") ||
        echoesHeader(config.modelId!, config.customHeaders ?? {}) || Object.values(config.customHeaders ?? {}).includes(config.modelId!)) {
      return declineMobileLlm("incompatible_credential", "密钥与手机不兼容");
    }
    const normalizedHeaders = normalizeCustomHeaders(config.customHeaders);
    if (!normalizedHeaders.ok) {
      return declineMobileLlm("incompatible_credential", "请求头与手机不兼容");
    }
    const hasHeaders = Object.keys(normalizedHeaders.headers).length > 0;
    // A role change or revocation during DNS lookup must beat publication.
    if (!await canManageCinema(accountId, repo)) return mobileSharingOff("影院主机已变更");
    const raw = await repo.getAccountSetting(accountId, CENTER_SETTING);
    if (!raw || JSON.parse(raw).revision !== config.routingRevision) return mobileSharingOff("主机配置已变更");
    const model = config.modelId!.trim();
    return parseMobileSyncedLlm({
      v: 1,
      mode: "synced_primary",
      baseUrl,
      model,
      displayLabel: sensitiveModelId(model, baseUrl) ? "主机共享模型" : model,
      ...(apiKey ? { apiKey } : {}),
      ...(hasHeaders ? { headers: normalizedHeaders.headers } : {}),
    });
  } catch {
    return declineMobileLlm("unconfigured", "主机模型暂不可用");
  }
}

function patrolSummary(notifications: readonly NotificationEvent[], completedAt: string | null): MobileFeedDigestPayload["patrol"] {
  const checks = notifications.filter(n => n.kind === "already_current" || n.trigger === "scheduled");
  // The local completion stamp also covers a sweep that had nothing to run.
  // Installations without it (including older hosts) still have routine notices.
  const lastCheckedAt = timestamp(completedAt) ?? timestamp(checks[0]?.createdAt);
  if (!lastCheckedAt) return null;
  const lastDay = shanghaiDateKeyFromIso(lastCheckedAt);
  const subjects = new Set(checks.filter(n => (timestamp(n.createdAt) ?? "") <= lastCheckedAt && shanghaiDateKeyFromIso(n.createdAt) === lastDay &&
    (n.report || n.title !== "例行巡检")).map(n => {
    const report = n.report;
    return eligibleId(report?.tmdbId ?? null) && report?.mediaType
      ? feedTitleKey(report.mediaType, report.tmdbId!) : (report?.titleName ?? n.title).trim();
  }));
  return { lastCheckedAt, checkedCount: subjects.size };
}

const relevantNotices = new Set(["already_current", "no_coverage", "partial", "transfer_failed", "failed", "workflow_failed"]);
const problemStatuses = new Set(["no_coverage", "partial", "failed", "retrying"]);

// Keep an outstanding gap separate from the seven-day notification history.
// A later receipt or the union of confirmed copies closes it, including across drives.
function retainGaps(previous: unknown, inventory: DeviceInventory, alerts: MobileFeedAttentionItem[], start: string) {
  const before = parseMobileFeedDigest(previous);
  if (!before) return;
  const key = (a: MobileFeedAttentionItem) => JSON.stringify([a.titleKey, a.seasonNumber, a.intent, a.intent && a.driveKey, a.targetSeasons, a.episodeTags]);
  const present = new Set(alerts.map(key));
  for (const item of before.attention) {
    if (Date.parse(item.createdAt) >= Date.parse(start) || !item.titleKey || item.kind === "drive_frozen" ||
        (item.trigger === "scheduled" && (item.kind === "no_coverage" || item.kind === "partial")) ||
        inventory.resolves(item) || present.has(key(item))) continue;
    alerts.push(item);
    present.add(key(item));
  }
}

async function buildFeed(repo: WorkflowRepository, accountId: string, storages: ConnectedStorage[], now: number, previous: unknown): Promise<MobileFeedDigestPayload> {
  const today = shanghaiDateIso(now,0).dateIso;
  const start = new Date(shanghaiDateIso(now,1-FEED_DAYS).dateIso+"T00:00:00+08:00").toISOString();
  const [rawNotices, trackedStates, completedAt] = await Promise.all([
    repo.listNotifications({ accountId, connectedStorageId: null, since: new Date(now - FEED_DAYS * DAY_MS).toISOString(), limit: 10_000 }),
    repo.listTrackedSeasonStates({ accountId, connectedStorageId: null }),
    accountId === DEFAULT_ACCOUNT_ID ? repo.getSetting(LAST_SWEEP_COMPLETED_AT_SETTING_KEY) : null,
  ]);
  const notifications = rawNotices.filter(n => n.kind !== "daily_digest" && timestamp(n.createdAt))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || compareText(a.id, b.id));
  const noticesById = new Map(notifications.map(n => [n.id, n]));
  const driveLabels = buildNotificationDriveLookups(storages);
  const drivesById = new Map(storages.map(d => [d.id, d]));
  const notes = notifications.filter(n => relevantNotices.has(n.kind) || problemStatuses.has(n.report?.status ?? "") || hasLandedContent(n, driveLabels.driveBrandByNickname));
  const cache = await readFeedEnrichment(repo, [
    ...trackedStates.map(({ title }) => ({ mediaType: title.type, tmdbId: title.tmdbId })),
    ...notes.flatMap(({ report }) => report?.mediaType && report.tmdbId ? [{ mediaType: report.mediaType, tmdbId: report.tmdbId }] : []),
  ]);
  const backdrops = indexBackdrops(trackedStates, cache);
  const copies = await loadEpisodeCopies(repo, trackedStates.map(s => s.season.id));
  const inventory = deviceInventory(trackedStates, storages, copies, true, now);
  const days = buildFeedTimelineDays({ inventory, closed: await closedNotices(repo, accountId, notes),
    trackedStates, notifications: notes, nowMs: now, pastDays: FEED_DAYS,
    episodeAirDateLookup: buildEpisodeAirDateLookup(cache), ...driveLabels });
  const patrol = patrolSummary(notifications, completedAt);

  const driveAlerts: MobileFeedAttentionItem[] = storages.flatMap(drive => {
    const driveKey = portableDriveKey(drive.provider, drive.providerUid);
    if (drive.status !== "frozen" || !driveKey) return [];
    const driveLabel = optionalText(driveLabels.driveLabelById.get(drive.id));
    return [{ id: `drive_frozen:${driveKey}`, kind: "drive_frozen", title: driveLabel ?? "网盘已掉线", titleKey: null, tmdbId: null, mediaType: null,
      seasonNumber: null, posterPath: null, backdropPath: null, driveKey, driveLabel, summary: "网盘已掉线，请在主设备重新绑定。",
      createdAt: timestamp(drive.frozenAt ?? drive.createdAt) ?? EPOCH }];
  });
  const driveOfNotice = (id: string | undefined) => {
    const notice = id ? noticesById.get(id) : undefined;
    const storageId = notice?.connectedStorageId;
    const drive = storageId ? drivesById.get(storageId) : undefined;
    return { ...(notice && noticeScope(notice)), ...(notice?.trigger && { trigger: notice.trigger }),
      driveKey: drive ? portableDriveKey(drive.provider, drive.providerUid) ?? null : null,
      driveLabel: storageId ? optionalText(driveLabels.driveLabelById.get(storageId)) : null };
  };
  const attention: MobileFeedAttentionItem[] = [];
  const landed: MobileFeedLandedItem[] = [];
  const scheduled: MobileFeedScheduledItem[] = [];
  for (const day of days) {
    if (day.offset <= -FEED_DAYS) continue;
    for (const entry of day.landed) {
      if (!eligibleId(entry.tmdbId)) continue;
      const titleKey = feedTitleKey(entry.mediaType, entry.tmdbId);
      const common = { tmdbId: entry.tmdbId, titleKey, mediaType: entry.mediaType, title: text(entry.title) || "影视作品",
        seasonNumber: entry.seasonNumber ?? null, ...(entry.episodeNumber ? { episodeNumber: entry.episodeNumber } : {}),
        posterPath: tmdbArtworkPath(entry.posterPath),
        backdropPath: backdrops.get(titleKey) ?? null, createdAt: timestamp(entry.createdAt) ?? EPOCH };
      landed.push({ ...common, ...(entry.complete && { complete: true }), id: entry.notificationId ?? entry.key, dateIso: day.dateIso, summary: text(entry.summary, 280) || "已入库",
        ...(entry.followUp ? {followUp: text(entry.followUp,240)} : {}), addedBadge: optionalText(entry.addedEpisodeBadge), driveLabels: entry.driveLabels.slice(0, 6).map(label => text(label, 64)), sizeLabel: optionalText(entry.sizeLabel) });
      // Newly landed files and a remaining aired gap are both real evidence.
      if (entry.missingRanges.length) attention.push({ ...common, ...driveOfNotice(entry.notificationId),
        id: `${entry.notificationId ?? entry.key}:partial`, kind: "partial", summary: text(`仍缺 ${entry.missingRanges.join(" · ")}`, 280) });
    }
    for (const entry of day.attention) {
      if (entry.kind === "foreign_work" || entry.kind === "retrying") continue;
      const tmdbId = eligibleId(entry.tmdbId) ? entry.tmdbId : null;
      const titleKey = tmdbId !== null ? feedTitleKey(entry.mediaType, tmdbId) : null;
      const notice = noticesById.get(entry.notificationId);
      attention.push({ id: entry.notificationId, ...(entry.resolved ? {resolved:true} : {}),
        ...(entry.resolvedByInventory && { resolvedByInventory: true }), kind: notice?.kind === "failed" || notice?.kind === "workflow_failed" ? "failed" : entry.kind,
        tmdbId, titleKey, mediaType: entry.mediaType, title: text(entry.title) || "获取提醒", seasonNumber: validSeason(parseDisplaySeasonNumber(entry.seasonLabel)),
        posterPath: tmdbArtworkPath(entry.posterPath), backdropPath: titleKey ? backdrops.get(titleKey) ?? null : null,
        summary: text(entry.summary, 280) || "获取未完成", ...driveOfNotice(entry.notificationId), createdAt: timestamp(entry.createdAt) ?? EPOCH });
    }
    for (const entry of day.scheduled) if (eligibleId(entry.tmdbId)) {
      scheduled.push({ key: entry.key, ...(!day.isFuture ? {outcome:true} : {}), dateIso: day.dateIso, titleKey: feedTitleKey(entry.mediaType, entry.tmdbId), tmdbId: entry.tmdbId,
        mediaType: entry.mediaType, ...(entry.seasonNumber ? { seasonNumber: entry.seasonNumber } : {}),
        ...(entry.episodeNumber ? { episodeNumber: entry.episodeNumber } : {}),
        title: text(entry.title) || "影视作品", posterPath: tmdbArtworkPath(entry.posterPath), label: text(entry.label, 180), obtained: entry.obtained });
    }
  }

  retainGaps(previous, inventory, attention, start);
  const latestFirst = (a: { createdAt: string; id: string }, b: typeof a) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || compareText(a.id, b.id);
  const digest: MobileFeedDigestPayload = { v: 1, generatedAt: EPOCH, patrol, attention: [...driveAlerts, ...attention].sort(latestFirst).slice(0, 20),
    landed: landed.sort(latestFirst).slice(0, 35), scheduled: scheduled.sort((a, b) =>
      Number(a.dateIso < today) - Number(b.dateIso < today) ||
      (a.dateIso < today ? compareText(b.dateIso, a.dateIso) : compareText(a.dateIso, b.dateIso)) ||
      compareText(a.key, b.key)).slice(0, 20) };
  while (settingSize(digest) >= SETTING_BUDGET_BYTES) {
    // Keep high-priority drive alerts and the nearest upcoming airings first.
    if (digest.landed.length >= digest.scheduled.length && digest.landed.length > 0) digest.landed.pop();
    else if (digest.scheduled.length > 0) digest.scheduled.pop();
    else digest.attention.pop();
  }
  digest.generatedAt = newest([patrol?.lastCheckedAt, ...digest.attention.map(n => n.createdAt), ...digest.landed.map(n => n.createdAt)]) ?? EPOCH;
  return digest;
}

function runToItem(row: WorkflowRunActivity, drives: ReadonlyMap<string, ConnectedStorage>, labels: ReadonlyMap<string, string>,
  seasonNumber: number | null): MobileActiveRunItem | null {
  const { workflowRun: run, title, connectedStorageId } = row;
  if (!eligibleId(title.tmdbId) || run.status === "reserved") return null;
  const drive = connectedStorageId ? drives.get(connectedStorageId) : undefined;
  const isPartial = run.status === "partial";
  const status = isPartial ? "failed" : run.status;
  const phase = status === "queued" ? "queued" : status === "succeeded" ? "completed" : status !== "running" ? "failed"
    : run.progress?.phase === "transfer" ? "transferring"
      : run.progress?.phase && ["verify", "organize", "mark", "finalize"].includes(run.progress.phase) ? "verifying" : "searching";
  const progress = status === "running" ? activityStage(run.progress, title.type === "movie") : null;
  // Publish bounded stage labels, never raw search terms or tool arguments.
  const phaseLabel = progress ? [progress.label, progress.verified].filter(Boolean).join(" · ")
    : status === "no_coverage" ? "未找到合适片源" : {
    queued: "排队等待中", searching: "正在搜索片源", transferring: "正在转存落盘", verifying: "正在校验文件", completed: "已处理", failed: "获取未完成",
  }[phase];
  const fraction = progress?.percent ?? 0;
  const percent = status === "succeeded" ? 100 : status === "queued" || !Number.isFinite(fraction) ? 0 : Math.min(100, Math.max(0, fraction));
  const startedAt = timestamp(run.startedAt);
  const updatedAt = timestamp(run.finishedAt) ?? newest([timestamp(run.progress?.updatedAt), startedAt]) ?? EPOCH;
  const scheduled = run.kind === "type3_monitor" || run.auditEvents.some(e =>
    e.type === "movie_patrol_scheduled" || e.type === "replace_request_queued" && e.data?.origin === "patrol");
  return { runId: run.id, titleKey: feedTitleKey(title.type, title.tmdbId), tmdbId: title.tmdbId, mediaType: title.type,
    title: text(title.title) || "影视作品", seasonNumber: title.type === "movie" ? null : validSeason(seasonNumber), posterPath: tmdbArtworkPath(title.posterPath),
    driveKey: drive ? portableDriveKey(drive.provider, drive.providerUid) ?? null : null, driveLabel: drive ? optionalText(labels.get(drive.id)) : null,
    kind: run.kind === "replace_request" ? "replace" : scheduled ? "patrol" : "acquire",
    trigger: scheduled ? "scheduled" : "user",
    status, ...(isPartial ? { partial: true } : {}), phase, phaseLabel, percent, ...(startedAt ? { startedAt } : {}), updatedAt };
}

async function buildRuns(repo: WorkflowRepository, accountId: string, storages: ConnectedStorage[], now: number, previous: unknown): Promise<MobileActiveRunsPayload> {
  const finishedSince = new Date(now - RUN_WINDOW_MS).toISOString();
  const rows = await repo.listWorkflowRunActivity({ accountId, finishedSince, limit: MAX_RUNS });
  const drives = new Map(storages.map(d => [d.id, d]));
  const { driveLabelById } = buildNotificationDriveLookups(storages);
  const runs = (await Promise.all(rows.map(async row => {
    const season = row.workflowRun.kind === "replace_request"
      ? (await replacementTarget(repo, accountId, row))?.seasonNumber ?? null : row.seasonNumber;
    return runToItem(row, drives, driveLabelById, season);
  }))).filter(item => item !== null);
  const active = (r: MobileActiveRunItem) => r.status === "queued" || r.status === "running";
  const payload: MobileActiveRunsPayload = { v: 1, updatedAt: null, runs: runs.sort((a, b) => +active(b) - +active(a) ||
    compareText(b.updatedAt, a.updatedAt) || compareText(a.runId, b.runId)) };
  payload.updatedAt = newest(runs.map(r => r.updatedAt));
  while (settingSize(payload) >= SETTING_BUDGET_BYTES) runs.pop();
  payload.updatedAt = newest(runs.map(r => r.updatedAt));

  const prior = parseMobileActiveRuns(previous);
  if (prior && runs.length > 0 && !runs.some(active) && prior.runs.length > runs.length) {
    const currentById = new Map(runs.map(run => [run.runId, canonicalJsonStringify(run)]));
    // Don't emit a sequence of cleanup-only updates as terminal rows age out.
    // Post new/changed terminal rows, and publish the empty snapshot exactly once.
    if (prior.runs.every(run => !active(run) && (currentById.has(run.runId)
      ? currentById.get(run.runId) === canonicalJsonStringify(run) : run.updatedAt < finishedSince)) &&
        runs.every(run => prior.runs.some(old => old.runId === run.runId))) return prior;
  }
  return payload;
}

export async function loadPrimaryMobileSettings(repo: WorkflowRepository, accountId: string, previousActiveRuns: unknown,
  now = Date.now(), previousFeed?: unknown, readCue: () => Promise<MobileSyncedLlmPayload> = () => buildMobileLlm(repo, accountId)) {
  const storages = await repo.listConnectedStorages(accountId);
  const [digest, runs] = await Promise.all([buildFeed(repo, accountId, storages, now, previousFeed),
    buildRuns(repo, accountId, storages, now, previousActiveRuns)]);
  // Resolve the credential last. A slow library read must not keep a revoked
  // key waiting to be published after an otherwise successful policy check.
  const llm = await readCue();
  const boundedLlm = settingSize(llm) < SETTING_BUDGET_BYTES ? llm : parseMobileSyncedLlm(null);
  return new Map([
    [MOBILE_SYNCED_LLM_SETTING_KEY, canonicalJsonStringify(boundedLlm)],
    [MOBILE_FEED_DIGEST_SETTING_KEY, canonicalJsonStringify(digest)],
    [MOBILE_ACTIVE_RUNS_SETTING_KEY, canonicalJsonStringify(runs)],
  ]);
}
