import { readResponseBytes } from "../web-response.js";
import type { Hlc, SyncCollection } from "./identity.js";
import { validateSyncServerUrl, type VaultKeys } from "./key.js";

export const SYNC_BATCH_LIMIT = 200;
export const SYNC_ERROR_CODES = [
  "unauthorized", "bad_request", "not_found", "conflict", "vault_reset",
  "device_limit_reached", "device_evicted", "device_unregistered", "payment_required",
  "rate_limited", "busy", "at_capacity", "mailbox_full", "internal_error",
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
}
const ERROR_BODY_LIMIT = 1024;
const knownErrorCode = (value: unknown): SyncErrorCode | null =>
  (SYNC_ERROR_CODES as readonly unknown[]).includes(value) ? value as SyncErrorCode : null;

async function readErrorCode(response: Response): Promise<SyncErrorCode | null> {
  const header = response.headers.get("X-Mediary-Sync-Error");
  if (header !== null) return knownErrorCode(header);
  if (!response.body) return null;
  const reader = response.body.getReader();
  try {
    const bytes = new Uint8Array(ERROR_BODY_LIMIT);
    let offset = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.length - offset) return null;
      bytes.set(value, offset);
      offset += value.byteLength;
    }
    const body = JSON.parse(new TextDecoder().decode(bytes.subarray(0, offset))) as { error?: unknown } | null;
    return knownErrorCode(body?.error);
  } catch {
    return null;
  } finally {
    // Do not block on cancelling a branch of a cloned response stream.
    void reader.cancel().catch(() => undefined);
  }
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
    this.deviceSlot = options?.deviceSlot === undefined ? undefined : validateDeviceSlot(options.deviceSlot);
  }

  private request(path: string, method: string, config?: DeviceSlotOptions & { json?: unknown; bytes?: Uint8Array }, authenticated = true) {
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
    return this.transport(`${this.server}${path}`, { method, headers, body, redirect: "error", credentials: "omit" });
  }

  private vaultPath(suffix = ""): string { return `/v1/vaults/${encodeURIComponent(this.vaultId)}${suffix}`; }
  private recordPath(coll: SyncCollection, ek: string): string { return this.vaultPath(`/records/${coll}/${encodeURIComponent(ek)}`); }
  private blobPath(blobId: string): string { return this.vaultPath(`/blobs/${encodeURIComponent(blobId)}`); }

  private async check(response: Response, allowed?: number): Promise<void> {
    if (!response.ok && response.status !== allowed) {
      throw new SyncHttpError(response.status, response.headers.get("Retry-After"), await readErrorCode(response));
    }
  }

  private async json<T>(response: Promise<Response>, allowed?: number): Promise<T> {
    const received = await response;
    await this.check(received, allowed);
    if (!received.ok && received.status === 409) {
      // A revision conflict is a normal CAS reply; a coded 409 (e.g. vault_reset) is not.
      const code = await readErrorCode(received.clone());
      const error = new SyncHttpError(received.status, received.headers.get("Retry-After"), code);
      if (code && code !== "conflict") {
        void received.body?.cancel().catch(() => undefined);
        throw error;
      }
      const result: unknown = await received.json().catch(() => { throw error; });
      if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== false || !("conflict" in result)) throw error;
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
  pushBatch(items: readonly SyncBatchWrite[], expectedIncarnation?: string | null, options?: DeviceSlotOptions) {
    if (!items.length || items.length > SYNC_BATCH_LIMIT) throw new RangeError("Invalid sync batch size");
    return this.json<SyncBatchResult>(this.request(this.vaultPath("/records:batch"), "POST",
      { ...options, json: { items, ...(expectedIncarnation ? { expectedIncarnation } : {}) } }));
  }
  putRecord(coll: SyncCollection, ek: string, write: SyncWrite, expectedIncarnation?: string | null) {
    const { expectedRev, deleted, hlc, device, ct } = write;
    return this.json<SyncSingleWriteResult>(this.request(this.recordPath(coll, ek), "PUT",
      { json: { expectedRev, deleted, hlc, device, ct, ...(expectedIncarnation ? { expectedIncarnation } : {}) } }), 409);
  }
  deleteRecord(coll: SyncCollection, ek: string, write: Omit<SyncWrite, "deleted">) {
    const { expectedRev, hlc, device, ct } = write;
    return this.json<SyncSingleWriteResult>(this.request(this.recordPath(coll, ek), "DELETE",
      { json: { expectedRev, hlc, device, ct } }), 409);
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
    const response = await this.request(this.blobPath(blobId), "GET", options);
    await this.check(response);
    return readResponseBytes(response);
  }
  putBlob(blobId: string, bytes: Uint8Array, options?: DeviceSlotOptions) {
    return this.json<{ ok: true; sizeBytes: number; serverTime: number }>(this.request(this.blobPath(blobId), "PUT", { ...options, bytes }));
  }
  deleteBlob(blobId: string, options?: DeviceSlotOptions) {
    return this.json<{ ok: true; deleted: boolean; serverTime: number }>(this.request(this.blobPath(blobId), "DELETE", options));
  }
}
