import { sanitizeDriveEnvelope } from "./drive.js";
import { deriveEntityKey, isHlc, isJoinedSyncCollection, isSyncCollection, type Hlc, type SyncCollection } from "./identity.js";
import { base64UrlToBytes, bytesToBase64Url, importHkdf, sha256Hex, type CinemaKeys } from "./key.js";
import { canonicalJsonStringify } from "./json.js";
export { canonicalJsonStringify } from "./json.js";

export interface SyncVersion<T> {
  hlc: Hlc;
  deviceId: string;
  deleted: boolean;
  payload: T | null;
}

export interface SyncEnvelope<T = unknown> extends SyncVersion<T> {
  logicalKey: string;
  /** Encrypted merge evidence. Persist it on replicas; never use it as application data. */
  mergeState?: readonly SyncVersion<T>[];
}

export interface OpenedSyncRecord<T = unknown> extends SyncEnvelope<T> {
  v: 1;
  coll: SyncCollection;
}

export class SyncCryptoError extends Error {
  override name = "SyncCryptoError";
}

export function assertDeviceNotTombstoned({ deleted, payload, mergeState }: SyncEnvelope): void {
  if (deleted || payload === null || mergeState?.some(version => version.deleted || version.payload === null)) {
    throw new SyncCryptoError("Device records cannot be tombstoned");
  }
}

// This field is reserved within the encrypted payload. The v1 outer and inner record
// framing do not change for merged records; the Worker never sees merge evidence.
const EVIDENCE = "$mediarySyncV1";
const utf8 = new TextEncoder();
const utf8Decode = new TextDecoder("utf-8", { fatal: true });
const VERSION = 1;
const HEADER_BYTES = 29;
export const SYNC_ENVELOPE_OVERHEAD = HEADER_BYTES + 16;

async function sealKey(root: Uint8Array, salt: Uint8Array, kind: "record" | "blob", usage: "encrypt" | "decrypt") {
  return globalThis.crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(salt), info: utf8.encode(`mediary-sync/v1/${kind}-seal`) },
    await importHkdf(root), { name: "AES-GCM", length: 256 }, false, [usage],
  );
}

async function seal(root: Uint8Array, kind: "record" | "blob", bytes: Uint8Array, aad: string) {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await sealKey(root, salt, kind, "encrypt");
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8.encode(aad), tagLength: 128 }, key, new Uint8Array(bytes),
  ));
  const out = new Uint8Array(HEADER_BYTES + ct.byteLength);
  out[0] = VERSION;
  out.set(salt, 1);
  out.set(iv, 17);
  out.set(ct, HEADER_BYTES);
  return out;
}

async function open(root: Uint8Array, kind: "record" | "blob", envelope: Uint8Array, aad: string) {
  if (envelope[0] !== VERSION || envelope.byteLength < SYNC_ENVELOPE_OVERHEAD) throw new SyncCryptoError("Invalid sync seal");
  const salt = envelope.slice(1, 17);
  const iv = new Uint8Array(envelope.slice(17, HEADER_BYTES));
  const key = await sealKey(root, salt, kind, "decrypt");
  return new Uint8Array(await globalThis.crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: utf8.encode(aad), tagLength: 128 }, key,
    new Uint8Array(envelope.subarray(HEADER_BYTES)),
  ));
}

const recordAad = (vaultId: string, coll: SyncCollection, ek: string, rev: number, deleted: boolean) =>
  `mediary-sync/v1/record|${vaultId}|${coll}|${ek}|${rev}|${deleted ? 1 : 0}`;
const blobAad = (vaultId: string, blobId: string, len: number) => `mediary-sync/v1/blob|${vaultId}|${blobId}|${len}`;

interface RecordAddress {
  coll: SyncCollection;
  ek: string;
}

export interface SealSyncRecordInput<T> extends RecordAddress, SyncEnvelope<T> {
  /** Stored revision, i.e. the CAS expected revision plus one. */
  targetRev: number;
}

export interface OpenSyncRecordInput extends RecordAddress {
  rev: number;
  deleted: boolean;
  ct: string;
  hlc?: Hlc;
  device?: string;
}

function checkAddress(coll: SyncCollection, ek: string, rev: number, deleted: boolean): void {
  if (!isSyncCollection(coll) || !/^[A-Za-z0-9_-]{43}$/.test(ek) ||
      !Number.isSafeInteger(rev) || rev < 1 || typeof deleted !== "boolean") {
    throw new SyncCryptoError("Invalid sync record address or revision");
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isVersion(value: unknown): value is SyncVersion<unknown> {
  return isObject(value) && isHlc(value.hlc) && typeof value.deviceId === "string" &&
    value.deviceId.length > 0 && value.deviceId.length <= 64 && typeof value.deleted === "boolean" &&
    Object.prototype.hasOwnProperty.call(value, "payload") && (value.deleted ? value.payload === null : value.payload !== null && value.payload !== undefined);
}

function hasMergeMarker(payload: unknown): boolean {
  return isObject(payload) && Object.prototype.hasOwnProperty.call(payload, EVIDENCE);
}

function assertMergeState(coll: SyncCollection, deleted: boolean, payload: unknown, state: unknown): asserts state is SyncVersion<unknown>[] {
  if (!isJoinedSyncCollection(coll) || deleted || !isObject(payload) || !Array.isArray(state) || state.length < 2) {
    throw new SyncCryptoError("Invalid merge evidence");
  }
  for (const version of state) {
    if (!isVersion(version) || hasMergeMarker(version.payload)) throw new SyncCryptoError("Invalid merge evidence");
  }
}

export async function sealSyncRecord<T>(keys: Pick<CinemaKeys, "vaultId" | "kRecord">, input: SealSyncRecordInput<T>): Promise<string> {
  const { coll, ek, targetRev } = input;
  checkAddress(coll, ek, targetRev, input.deleted);
  if (input.mergeState !== undefined) assertMergeState(coll, input.deleted, input.payload, input.mergeState);
  if (coll === "device") assertDeviceNotTombstoned(input);
  if (typeof input.logicalKey !== "string" || !input.logicalKey || !isVersion(input) || hasMergeMarker(input.payload)) {
    throw new SyncCryptoError("Invalid sync record envelope");
  }
  const { logicalKey, hlc, deviceId, deleted, mergeState, payload } = coll === "drive" ? sanitizeDriveEnvelope(input) : input;
  const wirePayload = mergeState === undefined ? payload : { ...(payload as object), [EVIDENCE]: mergeState };
  const bytes = utf8.encode(canonicalJsonStringify({ v: 1, coll, logicalKey, hlc, deviceId, deleted, payload: wirePayload }));
  return bytesToBase64Url(await seal(keys.kRecord, "record", bytes, recordAad(keys.vaultId, coll, ek, targetRev, deleted)));
}

export async function openSyncRecord<T = unknown>(keys: Pick<CinemaKeys, "vaultId" | "kRecord" | "kId">, input: OpenSyncRecordInput): Promise<OpenedSyncRecord<T>> {
  const { coll, ek, rev, deleted, ct } = input;
  try {
    checkAddress(coll, ek, rev, deleted);
    if (coll === "device" && deleted) throw new SyncCryptoError("Device records cannot be tombstoned");
    const bytes = await open(keys.kRecord, "record", base64UrlToBytes(ct), recordAad(keys.vaultId, coll, ek, rev, deleted));
    const inner: unknown = JSON.parse(utf8Decode.decode(bytes));
    if (!isObject(inner) || !isVersion(inner) || Object.prototype.hasOwnProperty.call(inner, "mergeState") || inner.v !== 1 || inner.coll !== coll ||
        Boolean(inner.deleted) !== Boolean(deleted) || typeof inner.logicalKey !== "string" || !inner.logicalKey ||
        (input.hlc !== undefined && inner.hlc !== input.hlc) || (input.device !== undefined && inner.deviceId !== input.device) ||
        await deriveEntityKey(keys.kId, coll, inner.logicalKey) !== ek) {
      throw new SyncCryptoError("Sync record identity mismatch");
    }
    // A peer must not be able to introduce lossy numbers after successful authentication.
    canonicalJsonStringify(inner);
    let payload = inner.payload;
    let mergeState: readonly SyncVersion<T>[] | undefined;
    if (isObject(payload) && Object.prototype.hasOwnProperty.call(payload, EVIDENCE)) {
      const { [EVIDENCE]: state, ...projected } = payload;
      assertMergeState(coll, inner.deleted, projected, state);
      payload = projected;
      mergeState = state as SyncVersion<T>[];
    }
    const record: OpenedSyncRecord<T> = { v: 1, coll, logicalKey: inner.logicalKey, hlc: inner.hlc, deviceId: inner.deviceId,
      deleted: inner.deleted, payload: payload as T | null, ...(mergeState ? { mergeState } : {}) };
    if (coll === "device") assertDeviceNotTombstoned(record);
    return record;
  } catch (error) {
    if (error instanceof SyncCryptoError) throw error;
    throw new SyncCryptoError("Could not authenticate sync record", { cause: error });
  }
}

export function sealSyncBlob(keys: Pick<CinemaKeys, "vaultId" | "kBlob">, blobId: string, bytes: Uint8Array) {
  return seal(keys.kBlob, "blob", bytes, blobAad(keys.vaultId, blobId, bytes.byteLength));
}

export async function openSyncBlob(
  keys: Pick<CinemaKeys, "vaultId" | "kBlob">, blobId: string, envelope: Uint8Array, expectedSha256Hex?: string,
) {
  try {
    if (envelope.byteLength < SYNC_ENVELOPE_OVERHEAD) throw new SyncCryptoError("Invalid sync blob length");
    const bytes = await open(keys.kBlob, "blob", envelope,
      blobAad(keys.vaultId, blobId, envelope.byteLength - SYNC_ENVELOPE_OVERHEAD));
    if (expectedSha256Hex !== undefined && await sha256Hex(bytes) !== expectedSha256Hex) {
      throw new SyncCryptoError("Sync blob digest mismatch");
    }
    return bytes;
  } catch (error) {
    if (error instanceof SyncCryptoError) throw error;
    throw new SyncCryptoError("Could not authenticate sync blob", { cause: error });
  }
}
