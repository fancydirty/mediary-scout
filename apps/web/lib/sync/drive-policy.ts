import { SYNC_DRIVE_ALIASES_KEY, syncPortableDriveKey, type ConnectedStorage, type SyncProjectionRow, type WorkflowRepository } from "@media-track/workflow";
import { driveLogicalKey, sanitizeCredentialForSync, type DrivePayload, type SyncDriveProvider } from "@media-track/workflow/sync";
import type { SyncDriveCredentialMode, SyncDrivePolicyItem } from "../sync-types";

export const DRIVE_MODES_KEY = "sync:v1:drive_modes";
export const UNSCOPED_DRIVE_KEY = "unscoped:default";
export type DriveModes = Record<string, SyncDriveCredentialMode>;
export type DbDriveProvider = "pan115" | "quark" | "uc" | "guangya" | "pan123" | "tianyi";
const providers: Record<DbDriveProvider, SyncDriveProvider> = { pan115: "115", quark: "quark", uc: "uc", guangya: "guangya", pan123: "123", tianyi: "tianyi" };
export const toSyncProvider = (provider: string): SyncDriveProvider | undefined => Object.hasOwn(providers, provider) ? providers[provider as DbDriveProvider] : undefined;
export const toDbProvider = (provider: SyncDriveProvider): DbDriveProvider | undefined => (Object.keys(providers) as DbDriveProvider[]).find(p => providers[p] === provider);
export const portableDriveKey = syncPortableDriveKey;
export const isPortableDriveKey = (key: string) => /^(?:115|123|quark|uc|guangya|tianyi):\S(?:.*\S)?$/.test(key);

export async function driveStorageIdForBinding(repo: WorkflowRepository, accountId: string, provider: string, uid: string, fallback: string) {
  const key = portableDriveKey(provider, uid);
  const id = key && objectValue(await repo.getAccountSetting(accountId, SYNC_DRIVE_ALIASES_KEY))[key];
  return typeof id === "string" && id ? id : fallback;
}

export function objectValue(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function credentialEpoch(payload: unknown, fallback = 1): number {
  const epoch = objectValue(objectValue(payload).meta).credentialEpoch;
  return typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : fallback;
}

export function credentialMode(modes: DriveModes, id: string, key?: string): SyncDriveCredentialMode {
  return ((Object.hasOwn(modes, id) && modes[id]) || (key && Object.hasOwn(modes, key) && modes[key])) === "local_override" ? "local_override" : "synced";
}

export function drivePolicy(drive: ConnectedStorage, modes: DriveModes): SyncDrivePolicyItem {
  const key = portableDriveKey(drive.provider, drive.providerUid);
  const epoch = hasUsableCredential(drive.provider, drive.payload) ? credentialEpoch(drive.payload) : credentialEpoch(drive.payload, 0);
  return { storageId: drive.id, provider: drive.provider, providerUid: drive.providerUid, label: drive.label ?? "", status: drive.status,
    credentialEpoch: epoch, credentialMode: credentialMode(modes, drive.id, key),
    credentialModeExplicit: Object.hasOwn(modes, drive.id) || (key !== undefined && Object.hasOwn(modes, key)),
    singleSessionSensitive: drive.provider === "pan123" };
}

export function hasUsableCredential(provider: string, payload: unknown): boolean {
  const blob = objectValue(payload);
  const has = (key: string) => typeof blob[key] === "string" && blob[key].trim().length > 0;
  switch (provider) {
    case "guangya": case "tianyi": return has("accessToken") && has("refreshToken");
    case "pan123": return has("token");
    case "pan115": case "quark": case "uc": return has("cookie");
    default: return false;
  }
}

const sessionFields = ["sessionKey", "sessionSecret", "familySessionKey"] as const;
const tianyiDurable = (blob: Record<string, unknown>) => Object.fromEntries(["accessToken", "refreshToken", "sson", "meta"].flatMap(
  key => blob[key] === undefined ? [] : [[key, blob[key]]],
));

export function exportDrive(row: SyncProjectionRow, modes: DriveModes): DrivePayload | null {
  const provider = toSyncProvider(String(row.provider));
  if (!provider) return null;
  const payload = objectValue(row.payload);
  const override = credentialMode(modes, String(row.id), driveLogicalKey(provider, String(row.provider_uid))) === "local_override";
  const raw = provider === "tianyi" ? tianyiDurable(payload) : payload;
  return {
    provider, providerUid: String(row.provider_uid), label: String(row.label ?? ""), createdAt: String(row.created_at),
    rootCid: row.root_cid as string | null, moviesCid: row.movies_cid as string | null,
    tvCid: row.tv_cid as string | null, animeCid: row.anime_cid as string | null,
    ...(row.status === "frozen" ? { frozen: true } : {}),
    // An override-only refresh must not outrank a synced credential from another device.
    credentialEpoch: override || !hasUsableCredential(String(row.provider), raw) ? 0 : credentialEpoch(payload),
    ...(!override && hasUsableCredential(String(row.provider), raw) ? { credential: sanitizeCredentialForSync(provider, JSON.stringify(raw)) } : {}),
  };
}

export function receiveDriveCredential(provider: DbDriveProvider, incoming: DrivePayload, existing: SyncProjectionRow | undefined) {
  const old = objectValue(existing?.payload);
  const localEpoch = credentialEpoch(old, existing ? 1 : 0);
  if (!incoming.credential || !Number.isSafeInteger(incoming.credentialEpoch) || incoming.credentialEpoch < 0 ||
      (incoming.credentialEpoch < localEpoch && hasUsableCredential(provider, old))) return null;
  const received = objectValue(sanitizeCredentialForSync(incoming.provider, incoming.credential));
  if (!hasUsableCredential(provider, received)) return null;
  const payload = provider === "tianyi" ? tianyiDurable(received) : received;
  if (provider === "tianyi" && old.accessToken === payload.accessToken && old.sessionKey) {
    for (const field of sessionFields) if (old[field] !== undefined) payload[field] = old[field];
  }
  payload.meta = { ...objectValue(payload.meta), credentialEpoch: incoming.credentialEpoch };
  return { payload, unfreeze: existing?.status === "frozen" && incoming.credentialEpoch > localEpoch };
}
