import { SYNC_LOCAL_CONFIG_KEY, type WorkflowRepository } from "@media-track/workflow";
import { MOBILE_SYNCED_LLM_SETTING_KEY, parseMobileSyncedLlm, supportsCuePreferenceV1, type SyncEnvelope } from "@media-track/workflow/sync";
import type { CinemaRole } from "../sync-types";
import { readHostTicket } from "./v2-host";
import { legacyBinding } from "./legacy";
import { managedFor, permits } from "./v2-access";
import { credentialMode, DRIVE_MODES_KEY, objectValue, portableDriveKey, type DriveModes } from "./drive-policy";
import { sensitiveModelId, isMobileLlmCredential } from "../llm-providers";

export const CINEMA_MANAGED_MESSAGE = "请在影院主机上更改这项设置。";

export interface CinemaMembership {
  enabled: boolean;
  managed?: boolean;
  deviceId: string;
  cinema?: { hostId: string; standbyIds: readonly string[]; times: readonly string[]; rev: number };
  configGeneration?: number;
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

/** Remote entrances (Tailscale / OpenTunnel) belong to standalone hosts, active
 * or preparing v2 cinema hosts, and legacy Phase-4 primary hosts awaiting
 * explicit library retention. Legacy followers, standbys and evicted devices
 * still retire remote entrances immediately; automation stays paused via
 * `canManageCinema()`. */
export async function canManageRemoteAccess(accountId: string, repo?: WorkflowRepository): Promise<boolean> {
  const db = await repository(repo);
  const managed = managedFor(db);
  await managed?.start();
  if (managed?.attached) {
    const decision = await managed.decision();
    return (permits(decision) || managed.preparingHost) && managed.role === "host";
  }
  if (process.env.MEDIA_TRACK_PLATFORM_KIND === "mobile") return false;
  const legacyRaw = await legacyBinding(db, accountId);
  if (!legacyRaw) return true;
  try {
    const legacy = JSON.parse(legacyRaw) as {
      enabled?: unknown; role?: unknown; deviceId?: unknown;
      cinema?: { hostId?: unknown } | null; evictionNotice?: unknown;
    } | null;
    if (!legacy || legacy.evictionNotice || legacy.enabled !== true || legacy.role !== "primary") return false;
    if (legacy.cinema && legacy.cinema.hostId !== legacy.deviceId) return false;
    return true;
  } catch {
    return false;
  }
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

export const CUE_PREFERENCE_UPGRADE_MESSAGE = "请先更新影院主机，再在这台设备上切换。";

/** 自动选片推荐 is one switch for the whole cinema, written per seat. A viewer
 * may publish its seat record only once the current host has negotiated the
 * Worker rule, so an older Worker never rejects (and stalls) its sync batch. */
export async function canSetCueAutoRecommendations(accountId: string, repo?: WorkflowRepository): Promise<boolean> {
  const db = await repository(repo);
  const managed = managedFor(db);
  await managed?.start();
  if (!managed?.attached) return (await getCinemaRole(accountId, db)) === "standalone";
  // The host owns the household projection on this machine, even while locked.
  if (managed.role === "host") return true;
  const decision = await managed.decision();
  if (!permits(decision)) return false;
  const owner = managed.modelHost(accountId);
  if (!owner?.slot || !db.getSyncStateRecord) return false;
  const { ticket } = await readHostTicket(db, accountId);
  return supportsCuePreferenceV1(ticket, owner.slot, owner.epoch);
}

/** Use only the model published by the current host. No instance-wide or
 * local credential may be combined with a URL from the encrypted snapshot. */
export async function readCinemaModel(accountId: string,
  repo: Pick<WorkflowRepository, "getAccountSetting" | "getSyncStateRecord">) {
  const service = managedFor(repo);
  await service?.start();
  if (!service?.attached || service.role === "host") return null;
  // Returning null here would let a viewer fall through to local/env keys.
  const refused = { shared: parseMobileSyncedLlm(null), host: false };
  if (!repo.getSyncStateRecord) return refused;
  const signal = service.signal;
  const config = objectValue(await repo.getAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY));
  if (!config.enabled || !config.managed) return refused;
  const row = await repo.getSyncStateRecord({ accountId, coll: "setting", logicalKey: MOBILE_SYNCED_LLM_SETTING_KEY });
  if (!row || row.accountId !== accountId || row.coll !== "setting" || row.logicalKey !== MOBILE_SYNCED_LLM_SETTING_KEY ||
      !(row.remoteRev > 0) || !row.localHash || row.pushedHash !== row.localHash) return refused;
  const owner = service.modelHost(accountId);
  if (!owner?.slot || signal.aborted || owner.device !== config.deviceId || owner.epoch !== config.configGeneration ||
      owner.slot !== objectValue(config.cinema).hostId) return refused;
  const envelope = objectValue(row.envelopeJson);
  const raw = objectValue(objectValue(envelope.payload).value);
  if (envelope.logicalKey !== MOBILE_SYNCED_LLM_SETTING_KEY || envelope.deviceId !== owner.slot || envelope.deleted !== false ||
      envelope.mergeState || raw.v !== 1 || raw.hostEpoch !== owner.epoch) return refused;
  const shared = parseMobileSyncedLlm(raw);
  if (shared.mode === "kilo_free") {
    if (raw.mode !== "kilo_free" || raw.apiKey !== undefined || raw.headers !== undefined || raw.authorized !== undefined) return refused;
  } else if (raw.authorized !== true || raw.fallbackReason !== undefined ||
      (raw.apiKey !== undefined && (typeof raw.apiKey !== "string" || !isMobileLlmCredential(raw.apiKey)))) return refused;
  return { shared, host: false };
}

/** Never forward a provider URL, custom header or a host-supplied fallback label. */
export function viewerModelLabel({ shared }: NonNullable<Awaited<ReturnType<typeof readCinemaModel>>>) {
  if (shared.mode === "synced_primary") {
    const sensitive = sensitiveModelId(shared.model, shared.baseUrl, shared.apiKey, shared.headers);
    return sensitive ? "主机共享模型" : shared.model + " · 主机共享";
  }
  if (shared.fallbackReason === "incompatible_credential") return "Kilo 免费池 · 主机凭据不支持共享";
  if (shared.fallbackReason === "dns_unverified") return "Kilo 免费池 · 暂时无法验证主机模型地址";
  if (shared.fallbackReason === "incompatible_protocol") return "Kilo 免费池 · 主机模型地址不支持共享";
  return shared.fallbackReason === "private_primary_endpoint" ? "Kilo 免费池 · 主机模型仅本机可用" : "Kilo 免费池";
}
