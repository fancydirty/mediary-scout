import type { Hlc, SyncCollection } from "./identity.js";
export const SYNC_BATCH_LIMIT = 200;
export const SYNC_READ_PAGE_LIMIT = 500;
export const MAX_READ_PAGE_BYTES = 2 * 1024 * 1024;
export const SYNC_ERROR_CODES = [
  "not_vault_owner", "assignment_changed", "unauthorized", "bad_request", "not_found", "conflict", "vault_reset",
  "device_limit_reached", "device_evicted", "device_unregistered", "payment_required",
  "rate_limited", "busy", "at_capacity", "mailbox_full", "internal_error",
  "forbidden", "needs_host", "release_host_first", "cinema_wiping", "cinema_not_ready",
  "ticket_expired", "otp_expired", "invalid_code", "intent_expired", "unavailable", "blob_size_mismatch",
  "invalid_email", "mail_unavailable", "json_required", "too_large",
  "invalid_signature", "method_not_allowed", "client_upgrade_required",
] as const;
export type SyncErrorCode = typeof SYNC_ERROR_CODES[number];

export interface DevicePresence {
  slot: string;
  createdAt: number;
  lastSeenAt: number;
  evictedAt: number | null;
}

export interface SyncVaultStatus {
  subtitleVersion?: 1;
  subtitleInteractionVersion?: 1;
  orderScopeVersion?: 1;
  cueMovieVersion?: 1;
  copyRepairVersion?: 1;
  cuePreferenceVersion?: 1;
  exists: boolean;
  incarnation?: string | null;
  serverTime: number;
  nextSeq: number;
  recordCount: number;
  blobBytes: number;
  quota: { maxRecords: number; maxBlobBytes: number };
}
export interface SyncStoredRecord {
  rev: number;
  seq: number;
  deleted: boolean;
  hlc: Hlc;
  device: string;
  ct: string;
}
export interface SyncChange extends SyncStoredRecord { coll: SyncCollection; ek: string; }
export interface SyncChangesPage {
  exists: boolean;
  incarnation?: string | null;
  changes: SyncChange[];
  nextSeq: number;
  hasMore: boolean;
  nextChallenge?: string;
  serverTime: number;
  device?: "live" | "evicted" | "unknown";
  devices?: readonly DevicePresence[];
}
export interface SyncWrite {
  expectedRev: number;
  deleted: boolean;
  hlc: Hlc;
  device: string;
  ct: string;
}
export interface SyncBatchWrite extends SyncWrite { coll: SyncCollection; ek: string; }
export type SyncWriteResult = { ok: true; rev: number; seq: number } | { ok: false; conflict: SyncStoredRecord | null };
export type SyncSingleWriteResult = SyncWriteResult & { serverTime: number; incarnation?: string };
export interface SyncBatchResult { serverTime: number; incarnation?: string; results: SyncWriteResult[]; }

export class SyncHttpError extends Error {
  override name = "SyncHttpError";
  constructor(readonly status: number, readonly retryAfter: string | null, readonly code: SyncErrorCode | null = null) {
    // Do not include a response body, vault identifiers, or secrets in errors/logs.
    super(`Sync server returned HTTP ${status}`);
  }
}

export function isClientUpgradeRequired(error: unknown) {
  return error instanceof SyncHttpError && (error.status === 426 || error.code === "client_upgrade_required");
}

export const MAX_ENCRYPTED_BLOB_BYTES = 20 * 1024 * 1024 + 64;
