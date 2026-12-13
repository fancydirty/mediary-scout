export type CinemaRole = "standalone" | "host" | "standby" | "viewer" | "quarantined";

export type SyncDeviceRole = "primary" | "follower";

export type SyncDriveCredentialMode = "synced" | "local_override";

export type SyncDevicePlatformKind = "server" | "desktop" | "mobile";

export type SyncDevicePresenceTier = "online" | "recent" | "offline" | "unknown";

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

export interface SyncDeviceView {
  deviceId: string;
  label: string;
  platformKind: SyncDevicePlatformKind;
  role: SyncDeviceRole;
  isSelf: boolean;
  canAcquire: boolean;
  holdsPatrol: boolean;
  isPreferredExecutor: boolean;
  presence: SyncDevicePresenceTier;
  lastSeenAt: number | null;
  supportsHandoff?: boolean;
  registered: boolean;
  evicted: boolean;
}

export interface SyncGroupView {
  devices: SyncDeviceView[];
  liveCount: number;
  maxDevices: number;
  full: boolean;
  presenceSupported: boolean;
}

export type SyncOrderViewState =
  | "running"
  | "dispatched"
  | "waiting_for_device"
  | "done"
  | "failed"
  | "cancelled";

export interface SyncOrderView {
  key: string;
  title: string;
  op: "track" | "replace";
  state: SyncOrderViewState;
  executorLabel: string | null;
  requestedByLabel: string | null;
  since: number;
  message?: string;
}

export interface SyncEvictionNotice {
  kind: "evicted";
  byLabel: string | null;
  at: string;
  /** True while autonomous scheduled patrol remains quarantined until user confirms standalone or re-joins. */
  quarantined: boolean;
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
  cinemaRole?: CinemaRole;
  cinema?: { hostId: string; standbyIds: readonly string[]; times: readonly string[]; rev: number };
  hasLocalLibrary?: boolean;
  drives: SyncDrivePolicyItem[];
  group?: SyncGroupView;
  orders?: SyncOrderView[];
  notice?: SyncEvictionNotice | null;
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
