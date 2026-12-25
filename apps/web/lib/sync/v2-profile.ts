import type { SyncStateWrite, WorkflowRepository } from "@media-track/workflow";
import { SYNC_PREFERENCE_KEYS } from "@media-track/workflow";
import { credentialMode, DRIVE_MODES_KEY, hasUsableCredential, objectValue, portableDriveKey, type DriveModes } from "./drive-policy";
import { CONFIG_KEY, Projection } from "./projection";
import { originRecords, revokeDriveReferences, sharedLoginWitnesses } from "./partition";
import { CinemaError, managedSession } from "./v2-access";
import type { ManagedCinema } from "./v2";

const profiles = new Set<keyof WorkflowRepository>([
  "createAccount", "getAccountById", "getAccountByUsername", "listAccounts", "createSession", "listRemoteSessions",
  "setInitialPassword", "getSession", "deleteSession", "adoptDefaultAccount", "setAccountPassword", "deleteSessionsForAccount",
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
          if (name === "daily_sweep_times") {
            await service.start();
            if (service.attached) {
              const active = await service.currentRepository();
              if (prop === "setSetting") return active.setSetting(name, String(args[0]));
              const value = await active.getSetting(name);
              if (value !== null) return value;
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
          } else {
            settingNames = [String(args[1])];
          }
          if (settingNames.some(k => k.startsWith("sync:v2:"))) throw new CinemaError("reserved_setting", 403);
        }
        const db = await service.currentRepository();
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
        const result = await Reflect.apply(method, owner, args);
        if (signal.aborted || db !== await service.currentRepository()) throw new CinemaError("partition_changed", 403);
        return result;
      };
    },
  });
  return proxy;
}

export async function changeMode(repo: WorkflowRepository, profile: string, device: string, storageId: string, mode: DriveModes[string]) {
  const expected = await repo.readSyncProjection!(profile);
  const projection = new Projection(profile, expected);
  const row = expected.connected_storages.find(r => r.id === storageId);
  const key = row && portableDriveKey(String(row.provider), String(row.provider_uid));
  if (!row || !key) throw new CinemaError("drive_not_found");
  const modes = projection.modes;
  if (credentialMode(modes, storageId, key) === mode) return;
  delete modes[storageId];
  modes[key] = mode;
  const config = objectValue(projection.settings.get(CONFIG_KEY));
  // Re-read the live group credential when opting back in. A cached
  // independent login must never silently replace someone else's cookie.
  if (mode === "synced") config.cursor = 0;
  projection.settings.set(CONFIG_KEY, JSON.stringify(config));
  projection.settings.set(DRIVE_MODES_KEY, JSON.stringify(modes));
  const priorDrive = mode === "synced"
    ? (await repo.listSyncStateRecords!(profile)).find(r => r.coll === "drive" && r.logicalKey === key)
    : undefined;
  let states: SyncStateWrite[] = [];
  if (mode === "local_override") {
    states = revokeDriveReferences(await repo.listSyncStateRecords!(profile), profile, key, device, mode, Date.now());
  } else if (priorDrive) {
    states = [{ ...priorDrive, expectedLocalHash: priorDrive.localHash, projectionHash: null }];
  }
  const changes = mode === "local_override"
    ? [...projection.changes(), { table: "connected_storages" as const, before: row, after: { ...row, payload: "{}" } }]
    : projection.changes();
  if (!await repo.commitSyncProjection!({ accountId: profile, expected, states, changes })) throw new CinemaError("local_changed");
}
