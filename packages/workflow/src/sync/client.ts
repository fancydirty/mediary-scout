import { withRequestTimeout } from "../fetch-with-timeout.js";
import { readResponseBytes } from "../web-response.js";
import type { Hlc, SyncCollection } from "./identity.js";
import { validateSyncServerUrl, type VaultKeys } from "./key.js";

export const SYNC_BATCH_LIMIT = 200;
export const SYNC_ERROR_CODES = [
  "not_vault_owner", "assignment_changed", "unauthorized", "bad_request", "not_found", "conflict", "vault_reset",
  "device_limit_reached", "device_evicted", "device_unregistered", "payment_required",
  "rate_limited", "busy", "at_capacity", "mailbox_full", "internal_error",
  "forbidden", "needs_host", "release_host_first", "cinema_wiping", "cinema_not_ready",
  "ticket_expired", "otp_expired", "invalid_code", "intent_expired", "unavailable", "blob_size_mismatch",
  "invalid_email", "mail_unavailable", "json_required", "too_large",
] as const;
export type SyncErrorCode = typeof SYNC_ERROR_CODES[number];

export interface DevicePresence {
  slot: string;
  createdAt: number;
  lastSeenAt: number;
  evictedAt: number | null;
}

export interface SyncHello {
  protocol: 1;
  serverTime: number;
  maxRecordBytes: number;
  maxBlobBytes: number;
  maxBatchSize: number;
  features?: readonly string[];
  maxDevices?: number;
}
export interface SyncVaultStatus {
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

type AuthKeys = Pick<VaultKeys, "vaultId" | "authToken">;
type DeviceSlotOptions = { deviceSlot?: string };

export interface SyncHttpClientOptions extends DeviceSlotOptions {
  /** For explicitly trusted deployments only. Never opt in based on a pairing URL. */
  allowInsecureHttp?: boolean;
  /** Only for a legacy transport that enforces its own size limit before it
   * buffers control responses. Subtitle downloads always require streaming. */
  trustSizedControlResponses?: boolean;
}
const ERROR_BODY_LIMIT = 1024;
// A legitimate CAS conflict can carry an entire maximum-sized encrypted record.
const CONFLICT_BODY_LIMIT = 262_144 + 4_096;
export const MAX_ENCRYPTED_BLOB_BYTES = 20 * 1024 * 1024 + 64;
const BLOB_DOWNLOAD_TIMEOUT_MS = 60_000;
const knownErrorCode = (value: unknown): SyncErrorCode | null =>
  (SYNC_ERROR_CODES as readonly unknown[]).includes(value) ? value as SyncErrorCode : null;
const headerErrorCode = (response: Response) => knownErrorCode(response.headers.get("X-Mediary-Sync-Error"));

async function readBoundedJson(response: Response, maxBytes: number, allowSizedControl: boolean, signal?: AbortSignal): Promise<unknown> {
  try {
    const bytes = await readResponseBytes(response, maxBytes, { allowSizedControl, ...(signal ? { signal } : {}) });
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

function bodyErrorCode(body: unknown): SyncErrorCode | null {
  return body && typeof body === "object" && "error" in body ? knownErrorCode(body.error) : null;
}

async function readErrorCode(response: Response, allowSizedControl: boolean, signal?: AbortSignal): Promise<SyncErrorCode | null> {
  const header = response.headers.get("X-Mediary-Sync-Error");
  return header === null ? bodyErrorCode(await readBoundedJson(response, ERROR_BODY_LIMIT, allowSizedControl, signal)) : knownErrorCode(header);
}

function validateDeviceSlot(slot: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(slot)) throw new TypeError("Invalid sync device slot");
  return slot;
}

export class MediarySyncHttpClient {
  private readonly server: string;
  readonly vaultId: string;
  readonly #authToken: string;
  private readonly deviceSlot: string | undefined;
  private readonly allowSizedControl: boolean;

  constructor(serverUrl: string, keys: AuthKeys, private readonly transport: typeof fetch = globalThis.fetch.bind(globalThis), options?: SyncHttpClientOptions) {
    const url = validateSyncServerUrl(serverUrl);
    if (url.protocol === "http:" && options?.allowInsecureHttp !== true) {
      throw new TypeError("Sync transport requires HTTPS unless explicitly allowed by the operator");
    }
    url.search = "";
    url.hash = "";
    this.server = url.href.replace(/\/+$/, "");
    this.vaultId = keys.vaultId;
    this.#authToken = keys.authToken;
    this.allowSizedControl = options?.trustSizedControlResponses === true;
    this.deviceSlot = options?.deviceSlot === undefined ? undefined : validateDeviceSlot(options.deviceSlot);
  }

  private request(path: string, method: string, config?: DeviceSlotOptions & { json?: unknown; bytes?: Uint8Array; signal?: AbortSignal }, authenticated = true) {
    const headers: Record<string, string> = {};
    if (authenticated) {
      headers.Authorization = `Bearer ${this.#authToken}`;
      const slot = config?.deviceSlot === undefined ? this.deviceSlot : validateDeviceSlot(config.deviceSlot);
      if (slot !== undefined) headers["X-Mediary-Device"] = slot;
    }
    let body: RequestInit["body"] = null;
    if (config?.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(config.json);
    } else if (config?.bytes !== undefined) {
      headers["Content-Type"] = "application/octet-stream";
      body = new Uint8Array(config.bytes);
    }
    return this.transport(`${this.server}${path}`, { method, headers, body, redirect: "error", credentials: "omit",
      ...(config?.signal ? { signal: config.signal } : {}),
    });
  }

  private vaultPath(suffix = ""): string { return `/v1/vaults/${encodeURIComponent(this.vaultId)}${suffix}`; }
  private recordPath(coll: SyncCollection, ek: string): string { return this.vaultPath(`/records/${coll}/${encodeURIComponent(ek)}`); }
  private blobPath(blobId: string): string { return this.vaultPath(`/blobs/${encodeURIComponent(blobId)}`); }

  private async check(response: Response, allowed?: number, signal?: AbortSignal): Promise<void> {
    if (!response.ok && response.status !== allowed) {
      throw new SyncHttpError(response.status, response.headers.get("Retry-After"), await readErrorCode(response, this.allowSizedControl, signal));
    }
  }

  private async json<T>(response: Promise<Response>, allowed?: number): Promise<T> {
    const received = await response;
    await this.check(received, allowed);
    if (!received.ok && received.status === 409) {
      // Read exactly once: a revision conflict is a CAS reply, not an HTTP error
      // envelope. Native fetch doesn't always implement Response.clone().
      const header = headerErrorCode(received);
      const retryAfter = received.headers.get("Retry-After");
      if (header && header !== "conflict") {
        void received.body?.cancel?.().catch(() => undefined);
        throw new SyncHttpError(409, retryAfter, header);
      }
      const result = await readBoundedJson(received, CONFLICT_BODY_LIMIT, this.allowSizedControl);
      const code = bodyErrorCode(result) ?? header;
      if ((code && code !== "conflict") || !result || typeof result !== "object" || !("ok" in result) || result.ok !== false ||
          !("conflict" in result) || !("serverTime" in result) || !Number.isSafeInteger(result.serverTime)) {
        throw new SyncHttpError(409, retryAfter, code);
      }
      return result as T;
    }
    return await received.json() as T;
  }

  hello() { return this.json<SyncHello>(this.request("/v1/hello", "GET", undefined, false)); }
  status() { return this.json<SyncVaultStatus>(this.request(this.vaultPath("/status"), "GET")); }
  changes(since = 0, limit = SYNC_BATCH_LIMIT, options?: DeviceSlotOptions) {
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isInteger(limit) || limit < 1 || limit > SYNC_BATCH_LIMIT) {
      throw new RangeError("Invalid sync page parameters");
    }
    return this.json<SyncChangesPage>(this.request(this.vaultPath(`/changes?since=${since}&limit=${limit}`), "GET", options));
  }
  claimDevice(slot: string, expectedIncarnation?: string | null) {
    return this.json<{ ok: true; device: DevicePresence; liveCount: number; maxDevices: number; incarnation: string; serverTime: number }>(
      this.request(this.vaultPath(`/devices/${validateDeviceSlot(slot)}`), "PUT",
        { json: expectedIncarnation ? { expectedIncarnation } : {} }));
  }
  evictDevice(slot: string) {
    return this.json<{ ok: true; evicted: true; serverTime: number }>(
      this.request(this.vaultPath(`/devices/${validateDeviceSlot(slot)}`), "DELETE"));
  }
  listDevices() {
    return this.json<{ serverTime: number; maxDevices: number; devices: DevicePresence[] }>(
      this.request(this.vaultPath("/devices"), "GET"));
  }
  pushBatch(items: readonly SyncBatchWrite[], expectedIncarnation?: string | null, options?: DeviceSlotOptions & { requireCinemaOwner?: boolean }) {
    if (!items.length || items.length > SYNC_BATCH_LIMIT) throw new RangeError("Invalid sync batch size");
    return this.json<SyncBatchResult>(this.request(this.vaultPath("/records:batch"), "POST",
      { ...options, json: { items, ...(options?.requireCinemaOwner ? { requireCinemaOwner: true } : {}),
        ...(expectedIncarnation ? { expectedIncarnation } : {}) } }));
  }
  putRecord(coll: SyncCollection, ek: string, write: SyncWrite & { initializeCinema?: boolean }, expectedIncarnation?: string | null) {
    const { expectedRev, deleted, hlc, device, ct } = write;
    return this.json<SyncSingleWriteResult>(this.request(this.recordPath(coll, ek), "PUT",
      { json: { expectedRev, deleted, hlc, device, ct, ...(write.initializeCinema ? { initializeCinema: true } : {}), ...(expectedIncarnation ? { expectedIncarnation } : {}) } }), 409);
  }
  deleteRecord(coll: SyncCollection, ek: string, write: Omit<SyncWrite, "deleted">) {
    const { expectedRev, hlc, device, ct } = write;
    return this.json<SyncSingleWriteResult>(this.request(this.recordPath(coll, ek), "DELETE",
      { json: { expectedRev, hlc, device, ct } }), 409);
  }
  handoff(record: SyncBatchWrite, previousSlot: string, nextSlot: string, expectedIncarnation: string) {
    return this.json<Extract<SyncSingleWriteResult, { ok: true }>>(this.request(this.vaultPath("/handoff"), "POST",
      { json: { record, previousSlot: validateDeviceSlot(previousSlot), nextSlot: validateDeviceSlot(nextSlot), expectedIncarnation } }));
  }
  offerCinemaLink(id: string, sealed: string, expiresAt: number, expectedIncarnation: string) {
    return this.json<{ ok: true }>(this.request(this.vaultPath("/links"), "POST",
      { json: { id, sealed, expiresAt, expectedIncarnation } }));
  }
  destroyVault() {
    return this.json<{ ok: true; deleted: true; serverTime: number }>(this.request(this.vaultPath(), "DELETE"));
  }
  async headBlob(blobId: string, options?: DeviceSlotOptions): Promise<boolean> {
    const response = await this.request(this.blobPath(blobId), "HEAD", options);
    await this.check(response, 404);
    return response.status !== 404;
  }
  async getBlob(blobId: string, options?: DeviceSlotOptions) {
    return withRequestTimeout(BLOB_DOWNLOAD_TIMEOUT_MS, undefined, async signal => {
      const response = await this.request(this.blobPath(blobId), "GET", { ...options, signal });
      if (signal.aborted) {
        void response.body?.cancel().catch(() => undefined);
        throw signal.reason;
      }
      await this.check(response, undefined, signal);
      return readResponseBytes(response, MAX_ENCRYPTED_BLOB_BYTES, { signal });
    });
  }
  putBlob(blobId: string, bytes: Uint8Array, options?: DeviceSlotOptions) {
    return this.json<{ ok: true; sizeBytes: number; serverTime: number }>(this.request(this.blobPath(blobId), "PUT", { ...options, bytes }));
  }
  deleteBlob(blobId: string, options?: DeviceSlotOptions) {
    return this.json<{ ok: true; deleted: boolean; serverTime: number }>(this.request(this.blobPath(blobId), "DELETE", options));
  }
}
