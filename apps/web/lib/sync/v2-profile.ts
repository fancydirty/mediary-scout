import type { PlaybackEpisodeMark, SettingRevision, SyncProjectionRow, SyncStateRow, SyncStateWrite, WorkflowRepository } from "@media-track/workflow";
import { SYNC_PREFERENCE_KEYS } from "@media-track/workflow";
import {
  advanceHlcLocal, canonicalJsonStringify, hashSyncEnvelope, isHlc, runSyncCycle, SYNC_READ_PAGE_LIMIT,
  type CinemaDataClient, type DeviceGrant, type LocalSyncRecord,
} from "@media-track/workflow/sync";
import { credentialMode, DRIVE_MODES_KEY, exportDrive, hasUsableCredential, objectValue, portableDriveKey,
  receiveDriveCredential, toDbProvider, type DriveModes } from "./drive-policy";
import { CONFIG_KEY, entity, Projection, wireHash } from "./projection";
import { originRecords, referencesOf, revokeDriveReferences, sharedLoginWitnesses, sourceWrites } from "./partition";
import { CinemaError, managedSession } from "./v2-access";
import type { ManagedCinema } from "./v2";

const profiles = new Set<keyof WorkflowRepository>([
  "createAccount", "getAccountById", "getAccountByUsername", "listAccounts", "createSession", "listRemoteSessions",
  "setInitialPassword", "getSession", "deleteSession", "adoptDefaultAccount", "setAccountPassword", "updateBrowserAccess", "deleteSessionsForAccount",
  "getSetting", "setSetting", "deleteSetting", "setSettingIfAbsent", "findAccountBySetting",
]);
const chat = new Set<keyof WorkflowRepository>([
  "appendMuseMessage", "getMuseMessageById", "findMuseMessageByToolCallId", "compareAndUpdateMuseMessageParts",
  "listMuseMessages", "searchMuseMessages", "deleteMuseMessage", "clearMuseMessages", "getMuseThread", "upsertMuseThread",
  "compareAndUpsertMuseThread",
]);
const settings = new Set<string>(SYNC_PREFERENCE_KEYS);
const partitionSetting = (key: string) => settings.has(key) || key === "virtual_emby_backfill_status" ||
  key === "muse:brain:proactive" ||
  ["sync:", "discovery:", "cue:ws:", "subtitle", "muse:tool_call:", "library:", "playback:"].some(p => key.startsWith(p));
const writes = new Set<keyof WorkflowRepository>([
  "reserveWorkflowRun", "claimNextQueuedWorkflowRun", "requeueRunningWorkflowRuns", "retryFailedWorkflowRun",
  "verifyCopyStatus", "markEpisodeCopyFileMissing", "setEpisodeCopyFileStatus", "upsertEpisodeCopies",
  "untrackTitle", "upsertIndexedEpisodeCopies", "insertEpisodeCopiesIfAbsent", "compareAndSetTitleGenres",
]);

/** Authentication, installation settings and raw chats never migrate with
 * the library. All other data resolves the active partition at call time:
 * retaining a repository object cannot retain access after a lock. */
export function profileRepository(local: WorkflowRepository, service: ManagedCinema) {
  const facade = Object.create(local) as WorkflowRepository;
  const proxy: WorkflowRepository = new Proxy(facade, {
    has(target, key) { return key === managedSession || Reflect.has(target, key); },
    set(target, key, value) { return Reflect.set(target, key, value, target); },
    // Expose the routed method to callers which read a descriptor instead
    // of accidentally handing them the unbound SQL prototype method.
    getOwnPropertyDescriptor(target, key) {
      const own = Reflect.getOwnPropertyDescriptor(target, key);
      if (own || typeof Reflect.get(local, key) !== "function") return own;
      return { configurable: true, writable: true, value: Reflect.get(proxy, key) };
    },
    get(facade, property) {
      if (property === managedSession) return service;
      if (Object.hasOwn(facade, property)) return Reflect.get(facade, property);
      const target = local;
      const fn = Reflect.get(target, property, target);
      if (typeof fn !== "function" || property === "constructor") return fn;
      if (property === "close") {
        return async (...args: unknown[]) => {
          try {
            await service.close();
          } finally {
            await Reflect.apply(fn, target, args);
          }
        };
      }
      const prop = property as keyof WorkflowRepository;
      if (prop === "getSetting" || prop === "setSetting") {
        return async (name: string, ...args: unknown[]) => {
          if (name === "daily_sweep_times" || name === "daily_sweep_times:revision") {
            await service.start();
            if (service.attached) {
              const active = await service.currentRepository();
              if (prop === "setSetting") return active.setSetting(name, String(args[0]), args[1] as SettingRevision | undefined);
              const value = await active.getSetting(name);
              if (value !== null || name.endsWith(":revision")) return value;
            }
          }
          return Reflect.apply(fn, target, [name, ...args]);
        };
      }
      if (profiles.has(prop)) return fn.bind(target);
      return async (...args: unknown[]) => {
        let settingNames: string[] | null = null;
        if (prop.includes("AccountSetting")) {
          if (prop === "setAccountSettingsBatch") {
            settingNames = (args[1] as { key: string }[]).map(e => e.key);
          } else if (prop === "compareAndSetAccountSettingsBatch") {
            settingNames = [String(args[1]), ...(args[3] as { key: string }[]).map(e => e.key)];
          } else if (prop === "compareAndSetAccountSettingsGuarded") {
            settingNames = [...args[1] as { key: string }[], ...args[2] as { key: string }[]].map(e => e.key);
          } else {
            settingNames = [String(args[1])];
          }
          if (settingNames.some(k => k.startsWith("sync:v2:"))) throw new CinemaError("reserved_setting", 403);
        }
        // A group mark belongs to the partition that resolved its visible episodes.
        const markSignal = prop === "markPlaybackEpisodes" ? (args[0] as PlaybackEpisodeMark).signal : undefined;
        const db = await service.currentRepository();
        if (markSignal?.aborted) throw new CinemaError("partition_changed", 403);
        if (db === target) return fn.apply(target, args);
        // Replication uses the partition repository directly. App-facing
        // callers cannot turn viewer attachments into household DB writes.
        if ((prop === "upsertLocalSubtitle" || prop === "deleteLocalSubtitle") && service.role !== "host") {
          throw new CinemaError("host_required", 403);
        }
        if (writes.has(prop) && !await service.maySchedule()) throw new CinemaError("host_required", 403);
        if (prop === "upsertConnectedStorage") {
          const row = args[0] as Parameters<WorkflowRepository["upsertConnectedStorage"]>[0];
          const existing = await db.findConnectedStorageByUid(row.provider, row.providerUid);
          // This general API is for rotations, never an independent login.
          if (!existing || existing.id !== row.id || !hasUsableCredential(row.provider, existing.payload)) {
            throw new CinemaError("independent_login_required", 403);
          }
          const drive = portableDriveKey(row.provider, row.providerUid);
          if (!drive) throw new CinemaError("drive_not_found");
          const modes = objectValue(await db.getAccountSetting(row.accountId, DRIVE_MODES_KEY)) as DriveModes;
          const isOverride = credentialMode(modes, row.id, drive) === "local_override";
          const hasRemoteCredRef = isOverride && (await originRecords(db, row.accountId))
            .some(r => r.coll === "drive" && r.key === drive && r.origin === "remote" && !!r.credentialRef);
          if (!isOverride || hasRemoteCredRef) {
            for (const witness of sharedLoginWitnesses(row.accountId, drive, row.payload)) await db.upsertSyncStateRecord!(witness);
          }
        }
        let owner = chat.has(prop) ? target : db;
        if (settingNames) {
          // Emby keeps the operator's existing master token only on the
          // host. An active viewer receives partition-scoped mpv tickets.
          const localOnly = settingNames.every(k => !partitionSetting(k) && (k !== "virtual_emby_token" || service.role === "host"));
          const partitionOnly = settingNames.every(k => partitionSetting(k) || (k === "virtual_emby_token" && service.role !== "host"));
          if (!localOnly && !partitionOnly) throw new CinemaError("mixed_setting_scope", 403);
          if (localOnly) owner = target;
        }
        const signal = service.signal;
        if (signal.aborted) throw new CinemaError("partition_changed", 403);
        const method = Reflect.get(owner, property, owner);
        if (typeof method !== "function") throw new CinemaError("missing_repository_method");
        if (markSignal?.aborted) throw new CinemaError("partition_changed", 403);
        const result = await Reflect.apply(method, owner, args);
        if (signal.aborted || db !== await service.currentRepository()) throw new CinemaError("partition_changed", 403);
        return result;
      };
    },
  });
  return proxy;
}

type ShareSession = { client: CinemaDataClient; grant: DeviceGrant; guard: () => void };

type ShareTarget = { key: string; row: SyncProjectionRow; prior: SyncStateRow | undefined; fromPeer: boolean };

// Only portable drive identities are recorded in the partition's local
// config. The normal projection remains opted out until the receipt is known.
export function pendingShareKeys(config: unknown) {
  const keys = objectValue(config).pendingShared;
  return new Set<string>(Array.isArray(keys) ? keys.filter(k => typeof k === "string") : []);
}

function storePending(projection: Projection, keys: Set<string>) {
  const config = objectValue(projection.settings.get(CONFIG_KEY));
  if (keys.size) config.pendingShared = [...keys];
  else delete config.pendingShared;
  projection.settings.set(CONFIG_KEY, JSON.stringify(config));
}

function localDriveMeta(row: SyncProjectionRow) {
  return canonicalJsonStringify([
    String(row.label ?? ""),
    row.root_cid ?? null,
    row.movies_cid ?? null,
    row.tv_cid ?? null,
    row.anime_cid ?? null,
  ]);
}
function remoteDriveMeta(payload: Record<string, unknown>) {
  return canonicalJsonStringify([
    String(payload.label ?? ""),
    payload.rootCid ?? null,
    payload.moviesCid ?? null,
    payload.tvCid ?? null,
    payload.animeCid ?? null,
  ]);
}

// Opt-out deliberately scrubbed the saved drive envelope and CinemaDataClient
// has no single-record GET endpoint. Replay the signed feed once into memory
// for all requested drives, with no unrelated records, cursor writes or blobs.
async function sharedDrives(session: ShareSession, targets: readonly ShareTarget[], projection: Projection,
  beforePublish?: (keys: string[]) => Promise<void>) {
  const { client, grant, guard } = session;
  const { slot, keys, incarnation } = grant;
  const config = objectValue(projection.settings.get(CONFIG_KEY));
  let clock = isHlc(config.hlc) ? config.hlc : null;
  const targetByKey = new Map(targets.map(target => [target.key, target]));
  const staged = new Map<string, LocalSyncRecord<"drive">>();
  const result = await runSyncCycle({ client, keys, deviceId: slot, pageSize: SYNC_READ_PAGE_LIMIT, adapter: {
    loadCheckpoint: async () => ({ cursor: 0, hlc: clock, incarnation }),
    getLocalRecord: async () => null,
    deferBlob: async () => true,
    applyRemoteBatch: async batch => {
      clock = batch.checkpoint.hlc;
      for (const record of batch.records) {
        if (record.coll === "drive" && targetByKey.has(record.envelope.logicalKey)) {
          staged.set(record.envelope.logicalKey, record as LocalSyncRecord<"drive">);
        }
      }
    },
    listDirtyRecords: async () => {
      if (!beforePublish) return [];
      const writes: LocalSyncRecord<"drive">[] = [];
      for (const target of targets) {
        const remote = staged.get(target.key);
        if (remote?.envelope.payload?.credential) continue;
        // A new drive on this machine can be shared for the first time. Never
        // fill in a peer's missing/withdrawn credential with a private login.
        if (target.fromPeer || remote?.envelope.deleted || remote && remote.envelope.deviceId !== slot ||
            (target.prior?.remoteRev ?? 0) > (remote?.remoteRev ?? 0)) throw new CinemaError("drive_not_shared");
        const payload = exportDrive(target.row, { [target.key]: "synced" });
        if (!payload?.credential) throw new CinemaError("drive_not_shared");
        const envelope = { logicalKey: target.key, hlc: advanceHlcLocal(clock, grant.serverTime, slot), deviceId: slot, deleted: false, payload };
        const localHash = await hashSyncEnvelope(envelope);
        guard();
        const record: LocalSyncRecord<"drive"> = { coll: "drive", envelope, remoteRev: remote?.remoteRev ?? 0, localHash, pushedHash: null };
        staged.set(target.key, record);
        writes.push(record);
      }
      if (writes.length) {
        await beforePublish(writes.map(record => record.envelope.logicalKey));
        guard();
      }
      return writes;
    },
    markPushed: async receipt => {
      const record = receipt.coll === "drive" ? staged.get(receipt.logicalKey) : undefined;
      if (!record || receipt.pushedHash !== record.localHash) {
        throw new CinemaError("incomplete_snapshot");
      }
      staged.set(receipt.logicalKey, { ...record, remoteRev: receipt.remoteRev, pushedHash: receipt.pushedHash });
    },
  } });
  if (result.remainingConflicts || result.skippedOversized) throw new CinemaError("incomplete_snapshot");
  for (const target of targets) {
    const record = staged.get(target.key);
    if (!beforePublish && (!record || record.envelope.deleted || !record.envelope.payload?.credential)) {
      if ((record?.remoteRev ?? 0) < (target.prior?.remoteRev ?? 0)) throw new CinemaError("incomplete_snapshot");
      staged.delete(target.key);
      continue;
    }
    if (!record || record.remoteRev < (target.prior?.remoteRev ?? 0) || record.pushedHash !== record.localHash) {
      throw new CinemaError("incomplete_snapshot");
    }
    const payload = record.envelope.payload;
    const provider = payload && toDbProvider(payload.provider);
    if (!provider || provider !== target.row.provider || payload.providerUid !== target.row.provider_uid ||
        !receiveDriveCredential(provider, payload, undefined)) throw new CinemaError("drive_not_shared");
  }
  return staged;
}

type SelectedDrive = { storageId: string; key: string; row: SyncProjectionRow };

async function applySharing(repo: WorkflowRepository, session: ShareSession, projection: Projection,
  selected: SelectedDrive[], publish: boolean) {
  const profile = projection.accountId, device = session.grant.slot;
  const records = await repo.listSyncStateRecords!(profile);
  const references = referencesOf(records);
  const targets: ShareTarget[] = selected.map(({ row, key }) => {
    const prior = records.find(r => r.coll === "drive" && r.logicalKey === key);
    const fromPeer = !!prior && objectValue(prior.envelopeJson).deviceId !== device ||
      references.some(ref => ref.coll === "drive" && ref.key === key && ref.sourceDevice !== device);
    return { key, row, prior, fromPeer };
  });
  const pending = pendingShareKeys(projection.settings.get(CONFIG_KEY));
  const mark = async (keys: string[]) => {
    for (const key of keys) pending.add(key);
    storePending(projection, pending);
    session.guard();
    const marked = await repo.commitSyncProjection!({ accountId: profile, expected: projection.before,
      changes: projection.changes(["account_settings"]), states: [] });
    if (!marked) throw new CinemaError("local_changed");
    projection = new Projection(profile, marked);
  };
  const staged = await sharedDrives(session, targets, projection, publish ? mark : undefined);
  const confirmed = new Map<string, boolean>();
  const driveStates: SyncStateWrite[] = [];
  for (const { key, row, prior } of targets) {
    const storageId = String(row.id);
    const record = staged.get(key);
    pending.delete(key);
    confirmed.set(storageId, !!record);
    delete projection.modes[storageId];
    projection.modes[key] = record ? "synced" : "local_override";
    if (!record) continue;
    const { envelope, localHash, remoteRev, pushedHash } = record;
    const remotePayload = objectValue(envelope.payload);
    const priorEnvelope = prior ? objectValue(prior.envelopeJson) : undefined;
    const priorMeta = priorEnvelope && !priorEnvelope.deleted ? remoteDriveMeta(objectValue(priorEnvelope.payload)) : null;
    const localMeta = localDriveMeta(row);
    const remoteMeta = remoteDriveMeta(remotePayload);
    const preserveLocalMeta = localMeta !== remoteMeta && (priorMeta === null || localMeta !== priorMeta);
    projection.apply("drive", envelope, undefined, undefined, true);
    const remoteProjected = projection.collect().get(entity("drive", key))!;
    const projectionHash = wireHash(canonicalJsonStringify(remoteProjected.payload));
    if (preserveLocalMeta && remoteProjected.row) {
      const adopted = remoteProjected.row;
      projection.tables.connected_storages.set(
        JSON.stringify([adopted.id]),
        {
          ...adopted,
          label: row.label,
          created_at: row.created_at,
          root_cid: row.root_cid,
          movies_cid: row.movies_cid,
          tv_cid: row.tv_cid,
          anime_cid: row.anime_cid,
        },
      );
    }
    driveStates.push({ accountId: profile, coll: "drive", logicalKey: key, remoteRev, localHash, pushedHash,
      expectedLocalHash: prior?.localHash ?? null, envelopeJson: canonicalJsonStringify(envelope),
      projectionHash, updatedAt: new Date().toISOString() });
  }
  storePending(projection, pending);
  projection.settings.set(DRIVE_MODES_KEY, JSON.stringify(projection.modes));
  const states = [...driveStates, ...sourceWrites(profile, device, driveStates, projection, references)];
  session.guard();
  if (!await repo.commitSyncProjection!({ accountId: profile, expected: projection.before, states, changes: projection.changes() })) {
    throw new CinemaError("local_changed");
  }
  return confirmed;
}

// A fresh, read-only replay must finish before normal replication can push
// an opted-out metadata mirror over a possibly committed first login.
export async function reconcilePendingShares(repo: WorkflowRepository, profile: string, session: ShareSession) {
  if (!pendingShareKeys(await repo.getAccountSetting(profile, CONFIG_KEY)).size) return new Map<string, boolean>();
  const projection = new Projection(profile, await repo.readSyncProjection!(profile));
  const pending = pendingShareKeys(projection.settings.get(CONFIG_KEY));
  const connectedKeys = new Set<string>();
  const selected = projection.before.connected_storages.flatMap(row => {
    const key = portableDriveKey(String(row.provider), String(row.provider_uid));
    if (!key) return [];
    connectedKeys.add(key);
    return pending.has(key) ? [{ storageId: String(row.id), key, row }] : [];
  });
  let pruned = false;
  for (const key of [...pending]) {
    if (!connectedKeys.has(key)) {
      pending.delete(key);
      pruned = true;
    }
  }
  if (pruned) storePending(projection, pending);
  if (selected.length) return applySharing(repo, session, projection, selected, false);
  if (pruned) {
    session.guard();
    if (!await repo.commitSyncProjection!({
      accountId: profile,
      expected: projection.before,
      changes: projection.changes(["account_settings"]),
      states: [],
    })) {
      throw new CinemaError("local_changed");
    }
  }
  return new Map<string, boolean>();
}

/** Reconcile specified drives back to the group's shared login without ever
 * publishing private local credentials. Drives without a remote shared login
 * remain opted out as local_override. */
export async function reconcileCloudDrives(
  repo: WorkflowRepository,
  profile: string,
  session: ShareSession,
  storageIds: readonly string[],
) {
  const uniqueIds = new Set(storageIds);
  if (!uniqueIds.size) return new Map<string, boolean>();
  const projection = new Projection(profile, await repo.readSyncProjection!(profile));
  const selected = projection.before.connected_storages.flatMap(row => {
    const storageId = String(row.id);
    if (!uniqueIds.has(storageId)) return [];
    const key = portableDriveKey(String(row.provider), String(row.provider_uid));
    return key ? [{ storageId, key, row }] : [];
  });
  return selected.length ? applySharing(repo, session, projection, selected, false) : new Map<string, boolean>();
}

export async function changeModes(repo: WorkflowRepository, profile: string, device: string, storageIds: readonly string[],
  mode: DriveModes[string], session?: ShareSession) {
  const uniqueIds = [...new Set(storageIds)];
  if (!uniqueIds.length) return;
  const expected = await repo.readSyncProjection!(profile);
  const projection = new Projection(profile, expected);
  const selected = uniqueIds.map(storageId => {
    const row = expected.connected_storages.find(r => r.id === storageId);
    const key = row && portableDriveKey(String(row.provider), String(row.provider_uid));
    if (!row || !key) throw new CinemaError("drive_not_found");
    return { storageId, row, key };
  }).filter(({ storageId, key }) => credentialMode(projection.modes, storageId, key) !== mode);
  if (!selected.length) return;
  if (mode === "synced") {
    if (!session || session.grant.slot !== device) throw new CinemaError("sync_unavailable", 503);
    await applySharing(repo, session, projection, selected, true);
    return;
  }
  const modes = projection.modes;
  for (const { storageId, key } of selected) {
    delete modes[storageId];
    modes[key] = mode;
  }
  projection.settings.set(DRIVE_MODES_KEY, JSON.stringify(modes));
  let currentRecords = await repo.listSyncStateRecords!(profile);
  const stateMap = new Map<string, SyncStateWrite>();
  for (const { key } of selected) {
    const revoked = revokeDriveReferences(currentRecords, profile, key, device, mode, Date.now());
    for (const write of revoked) stateMap.set(`${write.coll}\0${write.logicalKey}`, write);
    const revokedKeys = new Set(revoked.map(w => `${w.coll}\0${w.logicalKey}`));
    currentRecords = currentRecords.filter(r => !revokedKeys.has(`${r.coll}\0${r.logicalKey}`));
    const originWrites = revoked.filter(w => w.coll === "origin") as unknown as SyncStateRow[];
    if (originWrites.length) currentRecords = currentRecords.concat(originWrites);
  }
  const states = [...stateMap.values()];
  const changes = [...projection.changes()];
  for (const { row } of selected) {
    changes.push({ table: "connected_storages", before: row, after: { ...row, payload: "{}" } });
  }
  if (!await repo.commitSyncProjection!({ accountId: profile, expected, states, changes })) throw new CinemaError("local_changed");
}

export async function changeMode(repo: WorkflowRepository, profile: string, device: string, storageId: string, mode: DriveModes[string],
  session?: ShareSession) {
  return changeModes(repo, profile, device, [storageId], mode, session);
}
