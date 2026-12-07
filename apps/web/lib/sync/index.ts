import type {
  SyncActionResult,
  SyncDeviceRole,
  SyncDriveCredentialMode,
  SyncPairingReveal,
  SyncStatusSnapshot,
} from "../sync-types";

export const DEFAULT_MEDIARY_SYNC_URL = "https://sync.mediaryscout.app";

export async function getSyncStatusSnapshot(
  _accountId?: string,
  _options?: { probeRemote?: boolean },
): Promise<SyncStatusSnapshot> {
  return {
    enabled: false,
    serverUrl: process.env.MEDIARY_SYNC_URL?.trim() || DEFAULT_MEDIARY_SYNC_URL,
    defaultServerUrl: process.env.MEDIARY_SYNC_URL?.trim() || DEFAULT_MEDIARY_SYNC_URL,
    isCustomServerUrl: false,
    deviceId: "",
    deviceLabel: "",
    role: "primary",
    vaultId: null,
    maskedKey: null,
    cursor: 0,
    lastSyncAt: null,
    lastSyncResult: null,
    remoteQuota: null,
    patrolLease: { holderDeviceId: null, holderIsSelf: false, expiresAtMs: null, active: false },
    drives: [],
  };
}

export async function enableMediarySync(_input?: {
  accountId?: string;
  serverUrl?: string;
  deviceLabel?: string;
  role?: SyncDeviceRole;
}): Promise<SyncActionResult<{ reveal: SyncPairingReveal }>> {
  return { ok: false, code: "not_wired", message: "Mediary Sync service is not wired yet." };
}

export async function pairMediarySync(_input: {
  keyOrUri: string;
  accountId?: string;
  serverUrl?: string;
  deviceLabel?: string;
  role?: SyncDeviceRole;
}): Promise<SyncActionResult> {
  return { ok: false, code: "not_wired", message: "Mediary Sync service is not wired yet." };
}

export async function revealMediarySyncPairing(
  _accountId?: string,
): Promise<SyncActionResult<{ reveal: SyncPairingReveal }>> {
  return { ok: false, code: "not_wired", message: "Mediary Sync service is not wired yet." };
}

export async function runMediarySyncNow(_accountId?: string): Promise<SyncActionResult> {
  return { ok: false, code: "not_wired", message: "Mediary Sync service is not wired yet." };
}

export async function updateMediarySyncRole(_input: {
  role?: SyncDeviceRole;
  deviceLabel?: string;
  serverUrl?: string;
  accountId?: string;
}): Promise<SyncActionResult> {
  return { ok: false, code: "not_wired", message: "Mediary Sync service is not wired yet." };
}

export async function setMediarySyncDriveMode(_input: {
  storageId: string;
  credentialMode: SyncDriveCredentialMode;
  accountId?: string;
}): Promise<SyncActionResult> {
  return { ok: false, code: "not_wired", message: "Mediary Sync service is not wired yet." };
}

export async function unlinkMediarySync(_input?: {
  wipeRemoteVault?: boolean;
  accountId?: string;
}): Promise<SyncActionResult> {
  return { ok: false, code: "not_wired", message: "Mediary Sync service is not wired yet." };
}

export async function rotateMediarySyncKey(_input?: {
  wipePreviousRemoteVault?: boolean;
  accountId?: string;
}): Promise<SyncActionResult<{ reveal: SyncPairingReveal }>> {
  return { ok: false, code: "not_wired", message: "Mediary Sync service is not wired yet." };
}
