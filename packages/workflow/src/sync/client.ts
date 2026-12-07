import type { Hlc, SyncCollection } from "./identity.js";
import { validateSyncServerUrl, type VaultKeys } from "./key.js";

export const SYNC_BATCH_LIMIT = 200;

export interface SyncHello {
  protocol: 1;
  serverTime: number;
  maxRecordBytes: number;
  maxBlobBytes: number;
  maxBatchSize: number;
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
  constructor(readonly status: number, readonly retryAfter: string | null) {
    // Do not include a response body, vault identifiers, or secrets in errors/logs.
    super(`Sync server returned HTTP ${status}`);
  }
}

type AuthKeys = Pick<VaultKeys, "vaultId" | "authToken">;

export class MediarySyncHttpClient {
  private readonly server: string;
  readonly vaultId: string;
  readonly #authToken: string;

  constructor(serverUrl: string, keys: AuthKeys, private readonly transport: typeof fetch = globalThis.fetch.bind(globalThis)) {
    const url = validateSyncServerUrl(serverUrl);
    url.search = "";
    url.hash = "";
    this.server = url.href.replace(/\/+$/, "");
    this.vaultId = keys.vaultId;
    this.#authToken = keys.authToken;
  }

  private request(path: string, method: string, config?: { json?: unknown; bytes?: Uint8Array }, authenticated = true) {
    const headers: Record<string, string> = {};
    if (authenticated) headers.Authorization = `Bearer ${this.#authToken}`;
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

  private check(response: Response, allowed?: number): void {
    if (!response.ok && response.status !== allowed) throw new SyncHttpError(response.status, response.headers.get("Retry-After"));
  }

  private async json<T>(response: Promise<Response>, allowed?: number): Promise<T> {
    const received = await response;
    this.check(received, allowed);
    return await received.json() as T;
  }

  hello() { return this.json<SyncHello>(this.request("/v1/hello", "GET", undefined, false)); }
  status() { return this.json<SyncVaultStatus>(this.request(this.vaultPath("/status"), "GET")); }
  changes(since = 0, limit = SYNC_BATCH_LIMIT) {
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isInteger(limit) || limit < 1 || limit > SYNC_BATCH_LIMIT) {
      throw new RangeError("Invalid sync page parameters");
    }
    return this.json<SyncChangesPage>(this.request(this.vaultPath(`/changes?since=${since}&limit=${limit}`), "GET"));
  }
  pushBatch(items: readonly SyncBatchWrite[], expectedIncarnation?: string | null) {
    if (!items.length || items.length > SYNC_BATCH_LIMIT) throw new RangeError("Invalid sync batch size");
    return this.json<SyncBatchResult>(this.request(this.vaultPath("/records:batch"), "POST",
      { json: { items, ...(expectedIncarnation ? { expectedIncarnation } : {}) } }));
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
  async headBlob(blobId: string): Promise<boolean> {
    const response = await this.request(this.blobPath(blobId), "HEAD");
    this.check(response, 404);
    return response.status !== 404;
  }
  async getBlob(blobId: string) {
    const response = await this.request(this.blobPath(blobId), "GET");
    this.check(response);
    return response.bytes();
  }
  putBlob(blobId: string, bytes: Uint8Array) {
    return this.json<{ ok: true; sizeBytes: number; serverTime: number }>(this.request(this.blobPath(blobId), "PUT", { bytes }));
  }
  deleteBlob(blobId: string) {
    return this.json<{ ok: true; deleted: boolean; serverTime: number }>(this.request(this.blobPath(blobId), "DELETE"));
  }
}
