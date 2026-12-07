export type SyncDeviceRole = "primary" | "follower";

export type SyncDriveCredentialMode = "synced" | "local_override";

export interface SyncDrivePolicyItem {
  storageId: string;
  provider: string;
  providerUid: string;
  label: string;
  status: "active" | "frozen";
  credentialMode: SyncDriveCredentialMode;
  /** Distinguishes a saved choice from the service's legacy default. */
  credentialModeExplicit?: boolean;
  credentialEpoch: number;
  /** True for brands sensitive to concurrent multi-IP active sessions (e.g. pan123). */
  singleSessionSensitive: boolean;
}

export interface SyncLeaseView {
  holderDeviceId: string | null;
  holderIsSelf: boolean;
  expiresAtMs: number | null;
  active: boolean;
}

export interface SyncLastCycleSummary {
  ok: boolean;
  pulled: number;
  pushed: number;
  skippedOversized?: number;
  remainingConflicts: number;
  at: string;
  message?: string;
}

export interface SyncRemoteQuotaSummary {
  exists: boolean;
  recordCount: number;
  maxRecords: number;
  blobBytes: number;
  maxBlobBytes: number;
}

export interface SyncStatusSnapshot {
  enabled: boolean;
  serverUrl: string;
  defaultServerUrl: string;
  isCustomServerUrl: boolean;
  deviceId: string;
  deviceLabel: string;
  role: SyncDeviceRole;
  vaultId: string | null;
  maskedKey: string | null;
  cursor: number;
  lastSyncAt: string | null;
  lastSyncResult: SyncLastCycleSummary | null;
  remoteQuota: SyncRemoteQuotaSummary | null;
  patrolLease: SyncLeaseView;
  drives: SyncDrivePolicyItem[];
}

export interface SyncPairingReveal {
  vaultId: string;
  formattedKey: string;
  pairingUri: string;
  qrDataUrl: string;
  serverUrl: string;
}

export type SyncActionResult<T extends object = Record<string, never>> =
  | ({ ok: true; status: SyncStatusSnapshot } & T)
  | { ok: false; code: string; message: string };
