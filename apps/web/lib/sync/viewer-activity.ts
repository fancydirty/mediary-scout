import { createHash } from "node:crypto";
import { completedInDigest, deviceInventory, digestResolved, existingVersion, type DeviceInventory } from "../feed/inventory";
import { loadEpisodeCopies, SYNC_LOCAL_CONFIG_KEY, type ConnectedStorage, type SyncStateRow, type WorkflowRepository } from "@media-track/workflow";
import {
  isTicketClaimLive, MOBILE_ACTIVE_RUNS_SETTING_KEY, MOBILE_FEED_DIGEST_SETTING_KEY,
  parseMobileActiveRuns, parseMobileFeedDigest, titleLogicalKey, toMediaNamespace,
  type AcquireTicketPayload, type MobileActiveRunItem, type MobileFeedDigestPayload,
} from "@media-track/workflow/sync";
import type { ActivityActiveRun, ActivityCompletedItem, ActivityView } from "../activity-view";
import { type CinemaMembership } from "./access";
import { localTicket } from "./acquisition-router";
import { credentialMode, DRIVE_MODES_KEY, hasUsableCredential, objectValue, portableDriveKey, toSyncProvider, type DriveModes } from "./drive-policy";
import { settingsDriveId, settingsDriveLabel } from "../settings-drive";
import { estimatedServerTime, type PresenceCache } from "./roster";

type ViewerRepo = Pick<WorkflowRepository, "getAccountSetting" | "getSyncStateRecord">;

async function viewer(repo: Partial<ViewerRepo>, accountId: string) {
  if (!repo.getAccountSetting || !repo.getSyncStateRecord || !accountId || accountId === "acct_unauthenticated") return null;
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
  return { setting, host, deviceId: config.deviceId, now: estimatedServerTime(config.presence),
    executors: new Set([host]) };
}

/** Read only the exact drives missing a local credential. The temporary
 * projection contains booleans, never copied cookies or account keys. */
export async function readViewerDriveAccess(repo: Partial<ViewerRepo>, accountId: string, drives: readonly ConnectedStorage[],
  digest?: MobileFeedDigestPayload | null, source?: Awaited<ReturnType<typeof viewer>>) {
  const access = new Map<string, boolean>();
  const frozen = new Set(digest?.attention.filter(row => row.kind === "drive_frozen").map(row => row.driveKey));
  const candidates = drives.filter(d => d.status === "active" &&
    (!hasUsableCredential(d.provider, d.payload) || frozen.has(portableDriveKey(d.provider, d.providerUid) ?? null)));
  if (!candidates.length || !repo.getAccountSetting || !repo.getSyncStateRecord) return access;
  const current = source ?? await viewer(repo, accountId);
  if (!current) return access;
  const modes = objectValue(await repo.getAccountSetting(accountId, DRIVE_MODES_KEY)) as DriveModes;
  await Promise.all(candidates.map(async drive => {
    const key = portableDriveKey(drive.provider, drive.providerUid);
    if (!key || credentialMode(modes, drive.id, key) === "local_override") return;
    if (frozen.has(key)) { access.set(drive.id, false); return; }
    const row = await repo.getSyncStateRecord!({ accountId, coll: "drive", logicalKey: key });
    const envelope = row?.coll === "drive" && row.logicalKey === key && row.localHash ? confirmedEnvelope(row, accountId) : null;
    const payload = objectValue(envelope?.payload);
    access.set(drive.id, envelope?.deviceId === current.host && payload.provider === toSyncProvider(drive.provider) &&
      payload.providerUid === drive.providerUid && !payload.frozen && hasUsableCredential(drive.provider, payload.credential));
  }));
  return access;
}

export function viewerFrozenDrives(digest: MobileFeedDigestPayload | null, drives: readonly ConnectedStorage[], storageId?: string | null) {
  return digest?.attention.flatMap(row => {
    if (row.kind !== "drive_frozen" || !row.driveKey) return [];
    const drive = drives.find(d => portableDriveKey(d.provider, d.providerUid) === row.driveKey);
    if (!drive || (storageId && drive.id !== storageId)) return [];
    return [{ id: settingsDriveId(drive.id, drive.providerUid),
      label: settingsDriveLabel(row.driveLabel ?? row.title, drive.providerUid) || "网盘", createdAt: row.createdAt }];
  }) ?? [];
}

function confirmedEnvelope(row: SyncStateRow, accountId: string) {
  if (row.accountId !== accountId || !(row.remoteRev > 0) || row.localHash !== row.pushedHash) return null;
  const envelope = objectValue(row.envelopeJson);
  return envelope.deleted === false && envelope.logicalKey === row.logicalKey ? envelope : null;
}

export async function readViewerFeedDigest(repo: Partial<ViewerRepo>, accountId: string): Promise<MobileFeedDigestPayload | null> {
  if (!repo.getAccountSetting || !repo.getSyncStateRecord) return null;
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
const runStatusOf = (run: MobileActiveRunItem) =>
  run.status === "failed" && run.partial ? "partial" : run.status;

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
    const partial = digest.attention.find(a => a.kind === "partial" && a.id === row.id + ":partial" && a.titleKey === row.titleKey);
    items.push({ ...receipt(row, row.id, row.createdAt, partial ? "partial" : row.complete ? "complete" : "acquired"),
      ...(partial?.trigger && { trigger: partial.trigger }), ...(partial?.intent && { intent: partial.intent }),
      ...(partial && digestResolved(partial, digest, inventory) && { resolved: true }),
      driveLabels: row.driveLabels, sizeText: row.sizeLabel });
    landed.add(row.id + ":partial");
  }
  for (const row of digest.attention) {
    if (!row.tmdbId || !row.mediaType || row.kind === "drive_frozen" || landed.has(row.id) ||
        (storageId && (!row.driveKey || drives.get(row.driveKey) !== storageId))) continue;
    const fulfilled = digestResolved(row, digest, inventory);
    items.push({ ...receipt({ ...row, tmdbId: row.tmdbId, mediaType: row.mediaType }, row.id, row.createdAt,
      row.kind === "transfer_failed" ? "failed" : row.kind),
      ...(row.trigger && { trigger: row.trigger }), ...(row.intent && { intent: row.intent }),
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
    for (const run of runs) {
      const status = runStatusOf(run);
      if (status === "failed" || status === "no_coverage" || status === "partial") affected.add(run.titleKey);
    }
    for (const row of orders) {
      const ticket = localTicket(row);
      if (ticket?.state === "failed") affected.add(ticket.titleKey);
    }
  }
  const states = affected.size ? (await repo.listTrackedSeasonStates(accountId))
    .filter(s => affected.has(titleLogicalKey(toMediaNamespace(s.title.type), s.title.tmdbId))) : [];
  const [copies, shared] = await Promise.all([
    loadEpisodeCopies(repo, states.map(s => s.season.id)),
    affected.size ? readViewerDriveAccess(repo, accountId, storages, digest, source) : undefined,
  ]);
  const inventory = deviceInventory(states, storages, copies, allowProxyStreams, Date.now(), shared);
  const frozenDrives = viewerFrozenDrives(digest, storages, storageId);
  const notices = snapshotReceipts(digest, storageId, drives, inventory);
  const recentCompleted = [...notices];
  // A failed pinned order and an ordinary search are separate obligations.
  // Only a matching problem receipt can replace the terminal error.
  const reported = (title: Subject, since: number, patrol: boolean, problem?: Pick<ActivityCompletedItem, "intent">) => notices.some(row =>
    row.tmdbId === title.tmdbId && row.mediaType && toMediaNamespace(row.mediaType) === toMediaNamespace(title.mediaType) &&
    (!seasonLabel(title) || row.seasonLabel === seasonLabel(title)) &&
    (patrol || row.trigger === "user" || (row.status !== "no_coverage" && row.status !== "partial")) &&
    (!problem || (row.intent === problem.intent && ["no_coverage", "partial", "failed"].includes(row.status))) &&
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
    const scope: Pick<ActivityCompletedItem, "intent"> = ticket.op === "replace" ? { intent: "replace" }
      : ticket.targetMode === "explicit" ? { intent: "explicit" } : {};
    if (activeOnly || (ticket.op === "patrol" && ticket.state === "done") ||
        !Number.isFinite(new Date(outcome.at).getTime()) || reported(ticket.target, ticket.requestedAt, ticket.op === "patrol",
          ticket.state === "failed" ? scope : undefined)) continue;
    const createdAt = new Date(outcome.at).toISOString();
    const demand = {
      titleKey: ticket.titleKey, createdAt, seasonNumber: ticket.target.seasonNumber ?? null, driveKey: ticket.driveKey,
      requestedAt: ticket.requestedAt, ...scope,
      ...(ticket.target.seasonNumbers && { targetSeasons: ticket.target.seasonNumbers }),
      ...(ticket.target.episodeTags && { episodeTags: ticket.target.episodeTags }),
    };
    const fulfilled = ticket.state === "failed" && (inventory.satisfied(demand) ||
      completedInDigest(demand, outcome.code, digest, inventory));
    recentCompleted.push({ ...receipt(ticket.target, ticket.requestId, createdAt,
      ticket.state === "done" ? "processed" : outcome.code === "no_coverage" ? "no_coverage" : "failed"),
      trigger: ticket.op === "patrol" ? "scheduled" : "user",
      ...scope,
      ...(fulfilled && { resolved: true, summary: scope.intent ? "后续已有新版本" : existingVersion }) });
  }
  for (const run of runs) {
    // runner-v2 persists a per-drive or per-season record alongside the parent.
    // A scoped result without the parent must still keep its own evidence.
    const parent = run.runId.replace(/_drv_.{1,8}$/, "").replace(/_s\d+$/, "");
    if (parent !== run.runId && roots.get(parent) === run.titleKey) continue;
    const id = remoteId(run.driveKey, run.titleKey);
    const ticket = tickets.get(id);
    const status = runStatusOf(run);
    const scheduled = run.kind === "patrol" || run.trigger === "scheduled";
    const userTicket = Boolean(ticket && ticket.op !== "patrol" &&
      (ticket.outcome?.workflowRunId === run.runId || ticket.state === "queued" || ticket.state === "claimed"));
    const trigger: ActivityCompletedItem["trigger"] = scheduled ? "scheduled"
      : run.trigger === "user" || userTicket ? "user" : undefined;
    const scope: Pick<ActivityCompletedItem, "intent"> = run.kind === "replace" ? { intent: "replace" }
      : ticket?.targetMode === "explicit" ? { intent: "explicit" } : {};
    const updatedAt = Date.parse(run.updatedAt);
    // An acknowledged terminal ticket can overtake the host snapshot. A later
    // retry may legitimately reuse the same workflow id.
    if (ticket?.outcome?.workflowRunId === run.runId && ticket.outcome.at >= updatedAt) continue;
    if (status === "queued" || status === "running") {
      if (ticket?.state === "queued" || (ticket?.outcome && ticket.outcome.at >= updatedAt)) continue;
      active.set(id, activeRow(id, run.driveKey ? drives.get(run.driveKey) ?? null : null, ticket, run, source.now));
    } else if (!activeOnly && !(scheduled && status === "succeeded") && !reported(run, (() => {
      const started = run.startedAt ? Date.parse(run.startedAt) : NaN;
      return Number.isFinite(started) ? started : updatedAt;
    })(), scheduled, status === "succeeded" ? undefined : scope)) {
      // A finished workflow can mean "already current". Only the digest proves a landing.
      const demand = { ...run, createdAt: run.updatedAt, ...scope,
        ...(run.startedAt && { requestedAt: Date.parse(run.startedAt) }) };
      const fulfilled = status !== "succeeded" && (inventory.satisfied(demand) ||
        completedInDigest(demand, status, digest, inventory));
      recentCompleted.push({ ...receipt(run, run.runId, run.updatedAt, status === "succeeded" ? "processed" : status),
        ...(trigger ? { trigger } : {}),
        ...scope,
        ...(fulfilled && { resolved: true, summary: scope.intent ? "后续已有新版本" : existingVersion }) });
    }
  }
  return { active: [...active.values()], ...(frozenDrives.length && { frozenDrives }),
    recentCompleted: recentCompleted.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 30) };
}

export function mergeViewerActivity(local: ActivityView, viewer: ActivityView | null): ActivityView {
  if (!viewer) return local;
  const remote = viewer.active.filter(run => !local.active.some(other =>
    other.connectedStorageId === run.connectedStorageId && other.tmdbId === run.tmdbId &&
    toMediaNamespace(other.type) === toMediaNamespace(run.type)));
  const frozen = new Map<string, NonNullable<ActivityView["frozenDrives"]>[number]>();
  for (const drive of [...(local.frozenDrives ?? []), ...(viewer.frozenDrives ?? [])]) {
    const prior = frozen.get(drive.id);
    if (!prior || Date.parse(prior.createdAt) < Date.parse(drive.createdAt)) frozen.set(drive.id, drive);
  }
  const frozenDrives = [...frozen.values()];
  return { ...local, ...(frozenDrives.length && { frozenDrives }), active: [...local.active, ...remote], recentCompleted: [...local.recentCompleted, ...viewer.recentCompleted]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 30) };
}
