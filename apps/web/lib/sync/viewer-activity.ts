import { createHash } from "node:crypto";
import { deviceInventory, existingVersion, type DeviceInventory } from "../feed/inventory";
import { loadEpisodeCopies, SYNC_LOCAL_CONFIG_KEY, type SyncStateRow, type WorkflowRepository } from "@media-track/workflow";
import {
  isTicketClaimLive, MOBILE_ACTIVE_RUNS_SETTING_KEY, MOBILE_FEED_DIGEST_SETTING_KEY,
  parseMobileActiveRuns, parseMobileFeedDigest, titleLogicalKey, toMediaNamespace,
  type AcquireTicketPayload, type MobileActiveRunItem, type MobileFeedDigestPayload,
} from "@media-track/workflow/sync";
import type { ActivityActiveRun, ActivityCompletedItem, ActivityView } from "../activity-view";
import { type CinemaMembership } from "./access";
import { localTicket } from "./acquisition-router";
import { objectValue, portableDriveKey } from "./drive-policy";
import { estimatedServerTime, type PresenceCache } from "./roster";

type ViewerRepo = Pick<WorkflowRepository, "getAccountSetting" | "getSyncStateRecord">;

async function viewer(repo: ViewerRepo, accountId: string) {
  if (!repo.getSyncStateRecord || !accountId || accountId === "acct_unauthenticated") return null;
  const raw = await repo.getAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY);
  const config = objectValue(raw) as unknown as CinemaMembership & { presence?: PresenceCache };
  if (!config.managed || config.enabled !== true || !config.deviceId || config.evictionNotice?.quarantined ||
      !config.cinema?.hostId || config.cinema.hostId === config.deviceId || !Array.isArray(config.cinema.standbyIds)) return null;
  const host = config.cinema.hostId;
  const setting = async (logicalKey: string) => {
    const row = await repo.getSyncStateRecord!({ accountId, coll: "setting", logicalKey });
    const envelope = row?.coll === "setting" ? confirmedEnvelope(row, accountId) : null;
    return envelope?.deviceId === host && envelope.logicalKey === logicalKey ? envelope.payload : null;
  };
  return { setting, deviceId: config.deviceId, now: estimatedServerTime(config.presence),
    executors: new Set([host]) };
}

function confirmedEnvelope(row: SyncStateRow, accountId: string) {
  if (row.accountId !== accountId || !(row.remoteRev > 0) || row.localHash !== row.pushedHash) return null;
  const envelope = objectValue(row.envelopeJson);
  return envelope.deleted === false && envelope.logicalKey === row.logicalKey ? envelope : null;
}

export async function readViewerFeedDigest(repo: ViewerRepo, accountId: string): Promise<MobileFeedDigestPayload | null> {
  const source = await viewer(repo, accountId);
  return source && parseMobileFeedDigest(await source.setting(MOBILE_FEED_DIGEST_SETTING_KEY));
}

// A portable drive key contains the drive account id. Keep it, claim nonces,
// order notes and actual executor run ids out of both browser payloads and actions.
function remoteId(...parts: unknown[]) {
  return "remote:" + createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

type Subject = { tmdbId: number; mediaType: ActivityActiveRun["type"]; title: string;
  seasonNumber?: number | null; posterPath?: string | null };
const seasonLabel = (row: Subject) => row.mediaType !== "movie" && row.seasonNumber ? `第 ${row.seasonNumber} 季` : null;

function receipt(row: Subject, id: string, createdAt: string, status: ActivityCompletedItem["status"]): ActivityCompletedItem {
  return { remote: true, workflowRunId: remoteId("receipt", id), tmdbId: row.tmdbId, mediaType: row.mediaType,
    title: row.title, posterPath: row.posterPath ?? null, status, createdAt, addedRanges: [], missingRanges: [], driveLabels: [], sizeText: null,
    seasonLabel: seasonLabel(row) };
}

function snapshotReceipts(digest: MobileFeedDigestPayload | null, storageId: string | null | undefined,
  drives: Map<string, string>, inventory: DeviceInventory): ActivityCompletedItem[] {
  if (!digest) return [];
  const items: ActivityCompletedItem[] = [];
  // Landings carry display labels only. Never infer a scoped drive from a label.
  const landed = new Set<string>();
  if (!storageId) for (const row of digest.landed) {
    const partial = digest.attention.some(a => !inventory.resolves(a) && a.kind === "partial" && a.id === row.id + ":partial" && a.titleKey === row.titleKey);
    items.push({ ...receipt(row, row.id, row.createdAt, partial ? "partial" : "acquired"),
      driveLabels: row.driveLabels, sizeText: row.sizeLabel });
    landed.add(row.id + ":partial");
  }
  for (const row of digest.attention) {
    if (!row.tmdbId || !row.mediaType || row.kind === "drive_frozen" || landed.has(row.id) ||
        (storageId && (!row.driveKey || drives.get(row.driveKey) !== storageId))) continue;
    const fulfilled = inventory.resolves(row);
    items.push({ ...receipt({ ...row, tmdbId: row.tmdbId, mediaType: row.mediaType }, row.id, row.createdAt,
      row.kind === "transfer_failed" ? "failed" : row.kind),
      ...(row.kind === "no_coverage" && !row.resolved && { summary: row.summary }),
      ...(fulfilled && { resolved: true, summary: row.resolved ? row.summary : row.intent ? "后续已有新版本" : existingVersion }) });
  }
  return items;
}

function activeRow(id: string, connectedStorageId: string | null, ticket: AcquireTicketPayload | undefined,
  run: MobileActiveRunItem | undefined, now: number): ActivityActiveRun {
  const title = run ?? ticket!.target;
  const season = title.mediaType === "movie" ? null : title.seasonNumber ?? null;
  const replace = run ? run.kind === "replace" : ticket?.op === "replace";
  const status = run?.status === "running" ? "running" : "queued";
  const queueLabel = run ? "主设备排队中" : ticket?.state === "claimed"
    ? isTicketClaimLive(ticket, now) ? "主设备已接单" : "等待主设备接手"
    : ticket?.targetDeviceId ? "已派单" : "等待主设备上线";
  return {
    remote: true, runId: id, connectedStorageId, status, tmdbId: title.tmdbId, title: title.title, type: title.mediaType,
    posterPath: run?.posterPath ?? null, year: null, queuePosition: null, missingCount: 0,
    kind: replace ? "replace_request" : run?.kind === "patrol" ? "type3_monitor" : title.mediaType === "movie" ? "movie_init" : "type2_init",
    seasonNumber: season, seasonNumbers: replace ? [] : [...(ticket?.target.seasonNumbers ?? [])],
    ...(season && { requestSeason: season }), ...(status === "queued" && { queueLabel }),
    progress: run && status === "running" ? {
      activity: run.phaseLabel, updatedAt: run.updatedAt, percent: run.percent,
      phase: run.phase === "transferring" ? "transfer" : run.phase === "verifying" ? "verify" : "search",
    } : null,
  };
}

/** Local replica reads only. A queued ticket and its host run share one identity
 * across polls, including the interval before the executor publishes its queue. */
export async function readViewerActivity(repo: WorkflowRepository, accountId: string,
  storageId?: string | null, activeOnly = false, allowProxyStreams = true): Promise<ActivityView | null> {
  const source = await viewer(repo, accountId);
  if (!source) return null;
  const [orders, activeSetting, digestSetting, storages] = await Promise.all([
    repo.listSyncAcquisitionTickets?.(accountId) ?? [], source.setting(MOBILE_ACTIVE_RUNS_SETTING_KEY),
    activeOnly ? null : source.setting(MOBILE_FEED_DIGEST_SETTING_KEY), repo.listConnectedStorages(accountId),
  ]);
  const drives = new Map<string, string>();
  for (const drive of storages) {
    const key = portableDriveKey(drive.provider, drive.providerUid);
    if (key) drives.set(key, drive.id);
  }
  const matches = (key: string | null) => !storageId || (key && drives.get(key) === storageId);
  const digest = parseMobileFeedDigest(digestSetting);
  const runs = (parseMobileActiveRuns(activeSetting)?.runs ?? []).filter(run => matches(run.driveKey));
  const affected = new Set<string | null>(digest?.attention.map(a => a.titleKey));
  if (!activeOnly) {
    for (const run of runs) if (run.status === "failed" || run.status === "no_coverage") affected.add(run.titleKey);
    for (const row of orders) {
      const ticket = localTicket(row);
      if (ticket?.state === "failed") affected.add(ticket.titleKey);
    }
  }
  const states = affected.size ? (await repo.listTrackedSeasonStates(accountId))
    .filter(s => affected.has(titleLogicalKey(toMediaNamespace(s.title.type), s.title.tmdbId))) : [];
  const inventory = deviceInventory(states, storages, await loadEpisodeCopies(repo, states.map(s => s.season.id)), allowProxyStreams);
  const notices = snapshotReceipts(digest, storageId, drives, inventory);
  const recentCompleted = [...notices];
  const reported = (title: Subject, since: number, failedOnly = false) => notices.some(row =>
    row.tmdbId === title.tmdbId && row.mediaType && toMediaNamespace(row.mediaType) === toMediaNamespace(title.mediaType) &&
    (!seasonLabel(title) || row.seasonLabel === seasonLabel(title)) &&
    (!failedOnly || (row.status !== "acquired" && row.status !== "partial" && row.status !== "processed")) &&
    Date.parse(row.createdAt) >= since);
  const active = new Map<string, ActivityActiveRun>();
  const tickets = new Map<string, AcquireTicketPayload>();
  const roots = new Map(runs.map(run => [run.runId, run.titleKey]));

  for (const row of orders) {
    const envelope = confirmedEnvelope(row, accountId);
    const ticket = envelope && localTicket(row);
    if (!ticket || !matches(ticket.driveKey) ||
        ticket.titleKey !== titleLogicalKey(toMediaNamespace(ticket.target.mediaType), ticket.target.tmdbId)) continue;
    if (ticket.state !== "queued" && (envelope.deviceId === source.deviceId || !source.executors.has(String(envelope.deviceId)))) continue;
    const id = remoteId(ticket.driveKey, ticket.titleKey);
    tickets.set(id, ticket);
    if (ticket.state === "queued" || ticket.state === "claimed") {
      active.set(id, activeRow(id, drives.get(ticket.driveKey) ?? null, ticket, undefined, source.now));
      continue;
    }
    const outcome = ticket.outcome;
    if (!outcome || ticket.state === "cancelled") continue;
    if (outcome.workflowRunId) roots.set(outcome.workflowRunId, ticket.titleKey);
    if (activeOnly || (ticket.op === "patrol" && ticket.state === "done") ||
        !Number.isFinite(new Date(outcome.at).getTime()) || reported(ticket.target, ticket.requestedAt)) continue;
    const createdAt = new Date(outcome.at).toISOString();
    const constrained = ticket.op === "replace" || ticket.targetMode === "explicit";
    const fulfilled = ticket.state === "failed" && inventory.satisfied({
      titleKey: ticket.titleKey, createdAt, seasonNumber: ticket.target.seasonNumber ?? null, driveKey: ticket.driveKey,
      requestedAt: ticket.requestedAt, ...(constrained && { intent: ticket.op === "replace" ? "replace" : "explicit" }),
      ...(ticket.target.seasonNumbers && { targetSeasons: ticket.target.seasonNumbers }),
      ...(ticket.target.episodeTags && { episodeTags: ticket.target.episodeTags }),
    });
    recentCompleted.push({ ...receipt(ticket.target, ticket.requestId, createdAt,
      ticket.state === "done" ? "processed" : outcome.code === "no_coverage" ? "no_coverage" : "failed"),
      ...(fulfilled && { resolved: true, summary: constrained ? "后续已有新版本" : existingVersion }) });
  }
  for (const run of runs) {
    // runner-v2 persists a per-drive or per-season record alongside the parent.
    // A scoped result without the parent must still keep its own evidence.
    const parent = run.runId.replace(/_drv_.{1,8}$/, "").replace(/_s\d+$/, "");
    if (parent !== run.runId && roots.get(parent) === run.titleKey) continue;
    const id = remoteId(run.driveKey, run.titleKey);
    const ticket = tickets.get(id);
    const updatedAt = Date.parse(run.updatedAt);
    // An acknowledged terminal ticket can overtake the host snapshot. A later
    // retry may legitimately reuse the same workflow id.
    if (ticket?.outcome?.workflowRunId === run.runId && ticket.outcome.at >= updatedAt) continue;
    if (run.status === "queued" || run.status === "running") {
      if (ticket?.state === "queued" || (ticket?.outcome && ticket.outcome.at >= updatedAt)) continue;
      active.set(id, activeRow(id, run.driveKey ? drives.get(run.driveKey) ?? null : null, ticket, run, source.now));
    } else if (!activeOnly && !(run.kind === "patrol" && run.status === "succeeded") && !reported(run, (() => {
      const started = run.startedAt ? Date.parse(run.startedAt) : NaN;
      return Number.isFinite(started) ? started : updatedAt;
    })(), run.status !== "succeeded")) {
      // A finished workflow can mean "already current". Only the digest proves a landing.
      const constrained = run.kind === "replace" || ticket?.targetMode === "explicit";
      const fulfilled = run.status !== "succeeded" && inventory.satisfied({ ...run, createdAt: run.updatedAt,
        ...(constrained && { intent: run.kind === "replace" ? "replace" : "explicit" }),
        ...(run.startedAt && { requestedAt: Date.parse(run.startedAt) }) });
      recentCompleted.push({ ...receipt(run, run.runId, run.updatedAt, run.status === "succeeded" ? "processed" : run.status),
        ...(fulfilled && { resolved: true, summary: constrained ? "后续已有新版本" : existingVersion }) });
    }
  }
  return { active: [...active.values()], recentCompleted: recentCompleted.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 30) };
}

export function mergeViewerActivity(local: ActivityView, viewer: ActivityView | null): ActivityView {
  if (!viewer) return local;
  const remote = viewer.active.filter(run => !local.active.some(other =>
    other.connectedStorageId === run.connectedStorageId && other.tmdbId === run.tmdbId &&
    toMediaNamespace(other.type) === toMediaNamespace(run.type)));
  return { ...local, active: [...local.active, ...remote], recentCompleted: [...local.recentCompleted, ...viewer.recentCompleted]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 30) };
}
