import type { SyncBatchWrite } from "./client.js";
import { openSyncBlob, sealSyncBlob, SYNC_ENVELOPE_OVERHEAD } from "./codec.js";
import type { SyncMediaType } from "./identity.js";
import { canonicalJsonStringify } from "./json.js";
import { sha256Hex, type CinemaKeys } from "./key.js";
import { MAX_SINGLE_SUBTITLE_BYTES, MAX_SUBTITLE_ARCHIVE_BYTES } from "./subtitle-limits.js";

// One replaceable pair per viewer. Never put file bytes or a provider's
// download reference into a setting, even though the setting is encrypted.
export const SUBTITLE_CAPABILITY_KEY = "subtitle:capabilities:v1";
export const subtitleQueryKey = (slot: string) => "subtitle:query:v1:" + slot;
export const subtitleAnswerKey = (slot: string) => "subtitle:answer:v1:" + slot;
export const SUBTITLE_REQUEST_TTL = 75_000;
export const SUBTITLE_CANDIDATE_TTL = 5 * 60_000;
export const SUBTITLE_CAPABILITY_TTL = 5 * 60_000;
export const SUBTITLE_INBOX_MAX = MAX_SUBTITLE_ARCHIVE_BYTES + SYNC_ENVELOPE_OVERHEAD;
const HEADER_MAX = 8192;
export const SUBTITLE_INBOX_BODY_MAX = 4 + HEADER_MAX + SUBTITLE_INBOX_MAX;

export type SubtitleHost = { v: 1; hostId: string; incarnation: string; hostEpoch: number };
export type SubtitleDeclaration = SubtitleHost & { mediaTypes: SyncMediaType[]; inbox: boolean; expiresAt: number };
export type SubtitleTarget = { tmdbId: number; mediaType: SyncMediaType; seasonNumber: number; episodeCode: string };
export type SubtitleRequest = SubtitleTarget & SubtitleHost & { slot: string; requestId: string; deadline: number };
export type SubtitleUpload = SubtitleRequest & { op: "upload"; fileName: string; sizeBytes: number; sha256: string };
export type SubtitleQuery = (SubtitleRequest & ({ op: "search"; query: string } | { op: "import"; ref: string })) | SubtitleUpload;
export type SubtitleHit = {
  ref: string; source: "assrt" | "subdl" | "connector"; lang: string; title: string;
  format?: "srt" | "ass" | "ssa" | "sup" | "vtt" | "zip";
};
const failures = ["not_in_library", "unconfigured", "timeout", "rate_limited", "source_failed",
  "candidate_expired", "invalid_file", "quota", "unavailable"] as const;
export type SubtitleFailure = typeof failures[number];
export type SubtitleResult =
  | { status: "candidates"; candidates: SubtitleHit[]; expiresAt: number; partial?: true }
  | { status: "published"; hashes: string[]; deduplicatedCount: number; skippedCount: number }
  | { status: "error"; code: SubtitleFailure };
export type SubtitleAnswer = SubtitleRequest & SubtitleResult;

type Fields = Record<string, unknown>;
const object = (v: unknown): v is Fields => v !== null && typeof v === "object" && !Array.isArray(v);
const only = (v: Fields, keys: string[]) => Object.keys(v).every(k => keys.includes(k));
const integer = (n: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= min && n <= max;
const text = (s: unknown, max: number): s is string =>
  typeof s === "string" && !!s && s === s.trim() && s.length <= max && !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(s);
const opaque = (s: unknown) => typeof s === "string" && /^[\w-]{43}$/.test(s);
const hash = (s: unknown) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const media = (v: unknown) => v === "movie" || v === "tv" || v === "anime";
const hostFields = ["v", "hostId", "incarnation", "hostEpoch"];
const requestFields = [...hostFields, "slot", "requestId", "deadline", "tmdbId", "mediaType", "seasonNumber", "episodeCode"];

export function validSubtitleTarget(v: unknown): v is SubtitleTarget {
  if (!object(v) || !integer(v.tmdbId, 1) || !media(v.mediaType) || !integer(v.seasonNumber, 0, 999)) return false;
  if (v.mediaType === "movie") return v.seasonNumber === 0 && v.episodeCode === "MOVIE";
  const match = typeof v.episodeCode === "string" && /^S(\d{2,3})E(\d{2,4})$/.exec(v.episodeCode);
  return !!match && match[1] === String(v.seasonNumber).padStart(2, "0") && Number(match[2]) > 0 &&
    match[2] === String(Number(match[2])).padStart(2, "0");
}

function unpack(payload: unknown): Fields | null {
  if (!object(payload) || !only(payload, ["value"]) || !text(payload.value, 32_768)) return null;
  try {
    const v: unknown = JSON.parse(payload.value);
    return object(v) ? v : null;
  } catch { return null; }
}

function addressed(v: Fields, host: SubtitleHost) {
  return v.v === 1 && opaque(v.hostId) && v.hostId === host.hostId && text(v.incarnation, 64) &&
    v.incarnation === host.incarnation && integer(v.hostEpoch, 1) && v.hostEpoch === host.hostEpoch;
}

export function parseSubtitleDeclaration(payload: unknown, host: SubtitleHost, now: number): SubtitleDeclaration | null {
  const v = unpack(payload);
  if (!v || !addressed(v, host) || !only(v, [...hostFields, "mediaTypes", "inbox", "expiresAt"]) ||
      typeof v.inbox !== "boolean" || !integer(v.expiresAt, now + 1, now + SUBTITLE_CAPABILITY_TTL) ||
      !Array.isArray(v.mediaTypes) || v.mediaTypes.length > 3 || !v.mediaTypes.every(media) ||
      new Set(v.mediaTypes).size !== v.mediaTypes.length) return null;
  return v as SubtitleDeclaration;
}

export function parseSubtitleQuery(payload: unknown, host: SubtitleHost, slot: string, now: number): SubtitleQuery | null {
  const v = unpack(payload);
  if (!v || !addressed(v, host) || !opaque(slot) || slot === host.hostId || v.slot !== slot ||
      !opaque(v.requestId) || !integer(v.deadline, now + 1, now + SUBTITLE_REQUEST_TTL)) return null;
  if (v.op === "search") {
    if (!only(v, [...requestFields, "op", "query"]) || !text(v.query, 200)) return null;
  } else if (v.op === "import") {
    if (!only(v, [...requestFields, "op", "ref"]) || !opaque(v.ref)) return null;
  } else if (v.op === "upload") {
    if (!only(v, [...requestFields, "op", "fileName", "sizeBytes", "sha256"]) || !hash(v.sha256) ||
        !text(v.fileName, 200) || /[\\/:]|^\._/.test(v.fileName) || !/\.(srt|ass|ssa|vtt|sup|zip)$/i.test(v.fileName) ||
        !integer(v.sizeBytes, 1, /\.zip$/i.test(v.fileName) ? MAX_SUBTITLE_ARCHIVE_BYTES : MAX_SINGLE_SUBTITLE_BYTES)) return null;
  } else return null;
  return validSubtitleTarget(v) ? v as SubtitleQuery : null;
}

export function subtitleRequest(q: SubtitleRequest): SubtitleRequest {
  const { slot, requestId, hostId, incarnation, hostEpoch, tmdbId, mediaType, seasonNumber, episodeCode, deadline } = q;
  return { v: 1, slot, requestId, hostId, incarnation, hostEpoch, tmdbId, mediaType, seasonNumber, episodeCode, deadline };
}

// Labels may be supplied by a private source. Reject network addresses,
// paths, query strings and long opaque credentials even inside display text.
export const safeSubtitleLabel = (s: unknown, max: number): s is string => text(s, max) &&
  !/(?:[\\/@?&=]|:\d+|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[\w-]+\.(?:local|lan|internal)\b|[A-Za-z0-9_-]{40,})/i.test(s);
function hit(v: unknown): v is SubtitleHit {
  return object(v) && only(v, ["ref", "source", "lang", "title", "format"]) && opaque(v.ref) &&
    (v.source === "connector" || v.source === "assrt" || v.source === "subdl") &&
    safeSubtitleLabel(v.lang, 64) && safeSubtitleLabel(v.title, 160) &&
    (v.format === undefined || (typeof v.format === "string" && /^(srt|ass|ssa|vtt|sup|zip)$/.test(v.format)));
}

export function parseSubtitleAnswer(payload: unknown, q: SubtitleQuery, now: number): SubtitleAnswer | null {
  const v = unpack(payload);
  if (!v || now >= q.deadline || !Object.entries(subtitleRequest(q)).every(([k, value]) => v[k] === value)) return null;
  if (v.status === "error") {
    if (!only(v, [...requestFields, "status", "code"]) || !failures.some(code => code === v.code)) return null;
  } else if (v.status === "candidates" && q.op === "search") {
    if (!only(v, [...requestFields, "status", "candidates", "expiresAt", "partial"]) ||
        !integer(v.expiresAt, now + 1, now + SUBTITLE_CANDIDATE_TTL) || (v.partial !== undefined && v.partial !== true) ||
        !Array.isArray(v.candidates) || v.candidates.length > 30 || !v.candidates.every(hit) ||
        new Set(v.candidates.map(c => c.ref)).size !== v.candidates.length) return null;
  } else if (v.status === "published" && q.op !== "search") {
    if (!only(v, [...requestFields, "status", "hashes", "deduplicatedCount", "skippedCount"]) ||
        !Array.isArray(v.hashes) || !integer(v.hashes.length, 1, 16) || !v.hashes.every(hash) ||
        new Set(v.hashes).size !== v.hashes.length || !integer(v.deduplicatedCount, 0, 120) || !integer(v.skippedCount, 0, 1024)) return null;
  } else return null;
  return v as SubtitleAnswer;
}

// A distinct AAD domain also binds the full target, sender, host epoch, digest
// and expiry. A household blob cannot be substituted for a temporary upload.
const inboxAddress = (q: SubtitleUpload) => "subtitle-inbox:v1:" + canonicalJsonStringify(q);
export async function sealSubtitleUpload(keys: CinemaKeys, query: SubtitleUpload, bytes: Uint8Array) {
  if (bytes.length !== query.sizeBytes || await sha256Hex(bytes) !== query.sha256) throw new Error("Invalid subtitle upload");
  return sealSyncBlob(keys, inboxAddress(query), bytes);
}
export async function openSubtitleUpload(keys: CinemaKeys, query: SubtitleUpload, ciphertext: Uint8Array) {
  if (ciphertext.byteLength !== query.sizeBytes + SYNC_ENVELOPE_OVERHEAD) throw new Error("Invalid subtitle size");
  return openSyncBlob(keys, inboxAddress(query), ciphertext, query.sha256);
}

// Frame one ordinary encrypted CAS and a binary envelope in the same signed PUT.
// The Worker publishes the query only after the corresponding object is ready.
export function frameSubtitleUpload(record: SyncBatchWrite, ciphertext: Uint8Array) {
  const header = new TextEncoder().encode(JSON.stringify(record));
  if (header.length > HEADER_MAX || ciphertext.length > SUBTITLE_INBOX_MAX) throw new RangeError("Subtitle upload too large");
  const frame = new Uint8Array(4 + header.length + ciphertext.length);
  new DataView(frame.buffer).setUint32(0, header.length);
  frame.set(header, 4);
  frame.set(ciphertext, 4 + header.length);
  return frame;
}
export function readSubtitleUploadFrame(frame: Uint8Array) {
  if (frame.length < 5 || frame.length > SUBTITLE_INBOX_BODY_MAX) return null;
  const length = new DataView(frame.buffer, frame.byteOffset).getUint32(0);
  const ciphertextLength = frame.length - 4 - length;
  if (length > HEADER_MAX || ciphertextLength <= SYNC_ENVELOPE_OVERHEAD || ciphertextLength > SUBTITLE_INBOX_MAX) return null;
  try {
    const record: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(4, 4 + length)));
    if (
      !object(record) ||
      !only(record, ["coll", "ek", "expectedRev", "deleted", "device", "hlc", "ct"]) ||
      record.coll !== "setting" ||
      record.deleted !== false ||
      !opaque(record.ek) ||
      !integer(record.expectedRev) ||
      !opaque(record.device) ||
      !text(record.hlc, 64) ||
      typeof record.ct !== "string" || !record.ct
    ) return null;
    return { record: record as unknown as SyncBatchWrite, ciphertext: frame.subarray(4 + length) };
  } catch { return null; }
}
