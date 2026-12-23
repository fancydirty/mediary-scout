import { SYNC_LOCAL_CONFIG_KEY, type WorkflowRepository } from "@media-track/workflow";
import { MOBILE_SYNCED_LLM_SETTING_KEY, parseMobileSyncedLlm, type SyncEnvelope } from "@media-track/workflow/sync";
import type { CinemaRole } from "../sync-types";
import { readHostTicket } from "./v2-host";
import { legacyBinding } from "./legacy";
import { managedFor, permits } from "./v2-access";
import { credentialMode, DRIVE_MODES_KEY, objectValue, portableDriveKey, type DriveModes } from "./drive-policy";

export const CINEMA_MANAGED_MESSAGE = "请在影院主机上更改这项设置。";

export interface CinemaMembership {
  enabled: boolean;
  managed?: boolean;
  deviceId: string;
  cinema?: { hostId: string; standbyIds: readonly string[]; times: readonly string[]; rev: number };
  inheritedModelFrom?: string;
  evictionNotice?: { quarantined: boolean } | null;
}

async function repository(repo?: WorkflowRepository) {
  return repo ?? (await import("../workflow-runtime")).getWorkflowRepository();
}

export async function getCinemaAccess(accountId: string, repo?: WorkflowRepository) {
  const db = await repository(repo);
  const managed = managedFor(db);
  await managed?.start();
  if (managed?.attached) {
    const decision = await managed.decision();
    const role: CinemaRole = permits(decision) ? managed.role : "quarantined";
    if ((role === "viewer" || role === "standby") && db.getSyncStateRecord) {
      const { ticket } = await readHostTicket(db, accountId);
      if (ticket && decision.access.view === "cinema" && ticket.hostEpoch === decision.access.epoch) {
        return { role, sharedTimes: ticket.times };
      }
    }
    return { role, sharedTimes: undefined };
  }
  let role: CinemaRole = "standalone";
  if (process.env.MEDIA_TRACK_PLATFORM_KIND === "mobile") {
    role = "viewer";
  } else if (await legacyBinding(db, accountId)) {
    role = "quarantined";
  }
  return { role, sharedTimes: undefined };
}

export async function getCinemaRole(accountId: string, repo?: WorkflowRepository): Promise<CinemaRole> {
  return (await getCinemaAccess(accountId, repo)).role;
}

export async function canManageCinema(accountId: string, repo?: WorkflowRepository): Promise<boolean> {
  const role = await getCinemaRole(accountId, repo);
  return role === "standalone" || role === "host";
}

/** Only the exact, already replicated account may replace its local login.
 * An old standalone drive or a removed drive cannot use this exception. */
export async function canRefreshCinemaDrive(accountId: string, storageId: string, repo?: WorkflowRepository): Promise<boolean> {
  const db = await repository(repo);
  const role = await getCinemaRole(accountId, db);
  if (role === "standalone" || role === "host") return true;
  if (!storageId || role === "quarantined") return false;
  const drive = (await db.listConnectedStorages(accountId)).find(row => row.id === storageId);
  const key = drive && portableDriveKey(drive.provider, drive.providerUid);
  if (!key || credentialMode(objectValue(await db.getAccountSetting(accountId, DRIVE_MODES_KEY)) as DriveModes, storageId, key) !== "local_override") return false;
  const row = await db.getSyncStateRecord?.({ accountId, coll: "drive", logicalKey: key });
  if (!row?.remoteRev) return false;
  let remote: SyncEnvelope;
  try { remote = JSON.parse(row.envelopeJson) as SyncEnvelope; }
  catch { return false; }
  return !!remote && !remote.deleted && remote.logicalKey === key;
}

/** Use only the model published by the current host. No instance-wide or
 * local credential may be combined with a URL from the encrypted snapshot. */
export async function readCinemaModel(accountId: string,
  repo: Pick<WorkflowRepository, "getAccountSetting" | "getSyncStateRecord">) {
  if (!repo.getSyncStateRecord) return null;
  const raw = await repo.getAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY);
  if (!raw) return null;
  let config: CinemaMembership | null;
  try { config = JSON.parse(raw) as CinemaMembership | null; }
  catch { return null; }
  const service = managedFor(repo);
  if (!config?.enabled || !config.managed || !service?.attached) return null;
  const host = service.role === "host";
  if (host && !config.inheritedModelFrom) return null;
  const row = await repo.getSyncStateRecord({ accountId, coll: "setting", logicalKey: MOBILE_SYNCED_LLM_SETTING_KEY });
  let record: SyncEnvelope | null = null;
  if (row?.remoteRev) {
    try { record = JSON.parse(row.envelopeJson) as SyncEnvelope; }
    catch { return null; }
  }
  const fromHost = record && (record.deviceId === config.cinema?.hostId ||
    (host && record.deviceId === config.inheritedModelFrom));
  const shared = parseMobileSyncedLlm(record && fromHost && !record.deleted && row?.pushedHash === row?.localHash
    ? record.payload : null);
  return { shared, host };
}
