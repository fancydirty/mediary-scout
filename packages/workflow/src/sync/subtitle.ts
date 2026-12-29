import type { SyncBatchWrite } from "./client.js";
import { openSyncBlob, sealSyncBlob, SYNC_ENVELOPE_OVERHEAD } from "./codec.js";
import type { SyncMediaType } from "./identity.js";
import { canonicalJsonStringify } from "./json.js";
import { bytesToBase64Url, sha256Hex, type CinemaKeys } from "./key.js";
import { MAX_SINGLE_SUBTITLE_BYTES, MAX_SUBTITLE_ARCHIVE_BYTES } from "./subtitle-limits.js";

// One replaceable pair per viewer. Never put file bytes or a provider's
// download reference into a setting, even though the setting is encrypted.
export const SUBTITLE_CAPABILITY_KEY = "subtitle:capabilities:v1";
export const subtitleQueryKey = (slot: string) => "subtitle:query:v1:" + slot;
export const subtitleActivityKey = (slot: string) => "subtitle:activity:v1:" + slot;
export const subtitleAnswerKey = (slot: string) => "subtitle:answer:v1:" + slot;
export const SUBTITLE_ACTIVE_MS = 120_000;
export const SUBTITLE_TICK_MS = 1_500;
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
export type SubtitleHints = { release?: string; preference?: "hans" | "hant" | "bilingual" | "en" };
export type SubtitleQuery = (SubtitleRequest & (
  | { op: "wake" }
  | ({ op: "search"; query: string; progressive?: true } & SubtitleHints)
  | { op: "versions"; ref: string }
  | { op: "import"; ref: string }
  | { op: "prefer"; sha256: string; enabled: boolean }
)) | SubtitleUpload;
export type SubtitleHit = {
  ref: string; source: "assrt" | "subdl" | "connector"; lang: string; title: string;
  format?: "srt" | "ass" | "ssa" | "sup" | "vtt" | "zip";
  versions?: number; matched?: true;
};
const failures = ["not_in_library", "unconfigured", "timeout", "rate_limited", "source_failed",
  "candidate_expired", "invalid_file", "quota", "unavailable"] as const;
export type SubtitleFailure = typeof failures[number];
export type SubtitleResult =
  | { status: "candidates"; candidates: SubtitleHit[]; expiresAt: number; partial?: true; pending?: number }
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
  if (v.op === "wake") {
    if (!only(v, [...requestFields, "op"])) return null;
  } else if (v.op === "prefer") {
    if (!only(v, [...requestFields, "op", "sha256", "enabled"]) || !hash(v.sha256) || typeof v.enabled !== "boolean") return null;
  } else if (v.op === "search") {
    if (!only(v, [...requestFields, "op", "query", "progressive", "release", "preference"]) || !text(v.query, 200) ||
        (v.progressive !== undefined && v.progressive !== true) ||
        (v.release !== undefined && !safeSubtitleLabel(v.release, 96)) ||
        (v.preference !== undefined && !["hans", "hant", "bilingual", "en"].some(p => p === v.preference))) return null;
  } else if (v.op === "import" || v.op === "versions") {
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

// Check complete, untruncated source labels. A token split by release-name
// punctuation must still be rejected. Ampersands are valid language joiners.
export function safeSubtitleLabel(s: unknown, max: number): s is string {
  if (!text(s, max)) return false;
  const value = s.normalize("NFKC");
  if (/[\\/@?=:]|\.\.|%[a-f0-9]{2}|[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f]|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[\w-]+\.(?:local|lan|internal)\b|\b(?:bearer|authorization|cookie|api[_ -]?key|token)\s+\S/i.test(value)) return false;
  if (/[a-f0-9]{32,}/i.test(value)) return false;
  for (const word of value.match(/[A-Za-z0-9_+-]{40,}/g) ?? []) {
    // Long, delimited English words and CamelCase release names are common.
    // Never exempt an arbitrary base64url run just because it contains a dash.
    if (word.split(/[-_]/).every(part => /^[A-Za-z]{2,24}\d{0,4}$/.test(part)) && /[-_]/.test(word) &&
        !/[a-z][A-Z]/.test(word) && !/(.)\1{5}/.test(word)) continue;
    if (/^(?:[A-Z][a-z]{1,18}){4,}(?:19|20)?\d{0,2}$/.test(word)) continue;
    return false;
  }
  return true;
}
function hit(v: unknown): v is SubtitleHit {
  return object(v) && only(v, ["ref", "source", "lang", "title", "format", "versions", "matched"]) && opaque(v.ref) &&
    (v.source === "connector" || v.source === "assrt" || v.source === "subdl") &&
    safeSubtitleLabel(v.lang, 64) && safeSubtitleLabel(v.title, 160) &&
    (v.versions === undefined || integer(v.versions, 1, 120)) && (v.matched === undefined || v.matched === true) &&
    (v.format === undefined || (typeof v.format === "string" && /^(srt|ass|ssa|vtt|sup|zip)$/.test(v.format)));
}

export function parseSubtitleAnswer(payload: unknown, q: SubtitleQuery, now: number): SubtitleAnswer | null {
  const v = unpack(payload);
  if (!v || now >= q.deadline || !Object.entries(subtitleRequest(q)).every(([k, value]) => v[k] === value)) return null;
  if (v.status === "error") {
    if (!only(v, [...requestFields, "status", "code"]) || !failures.some(code => code === v.code)) return null;
  } else if (v.status === "candidates" && (q.op === "search" || q.op === "versions")) {
    if (!only(v, [...requestFields, "status", "candidates", "expiresAt", "partial", "pending"]) ||
        (v.pending !== undefined && (q.op !== "search" || !q.progressive || !integer(v.pending, 1, 10))) ||
        !integer(v.expiresAt, now + 1, now + SUBTITLE_CANDIDATE_TTL) || (v.partial !== undefined && v.partial !== true) ||
        !Array.isArray(v.candidates) || v.candidates.length > (q.op === "versions" ? 120 : 30) || !v.candidates.every(hit) ||
        new Set(v.candidates.map(c => c.ref)).size !== v.candidates.length) return null;
  } else if (v.status === "published" && (q.op === "import" || q.op === "upload" || q.op === "prefer")) {
    if (!only(v, [...requestFields, "status", "hashes", "deduplicatedCount", "skippedCount"]) ||
        !Array.isArray(v.hashes) || !integer(v.hashes.length, 1, 16) || !v.hashes.every(hash) ||
        (q.op === "prefer" && (v.hashes.length !== 1 || v.hashes[0] !== q.sha256)) ||
        new Set(v.hashes).size !== v.hashes.length || !integer(v.deduplicatedCount, 0, 120) || !integer(v.skippedCount, 0, 1024)) return null;
  } else return null;
  return v as SubtitleAnswer;
}

// This datagram is just a hint to pull the signed mailbox. The viewer slot,
// household and host generation are authenticated but never sent to the endpoint.
export async function subtitlePokeProof(keys: CinemaKeys, host: SubtitleHost, slot: string, requestId: string, now: number) {
  const seconds = Math.floor(now / 1000);
  const data = JSON.stringify(["mediary-subtitle-poke-v1", keys.vaultId, host.incarnation, host.hostId,
    host.hostEpoch, slot, requestId, seconds]);
  const tag = await globalThis.crypto.subtle.sign("HMAC", keys.kId, new TextEncoder().encode(data));
  return [requestId, seconds, bytesToBase64Url(new Uint8Array(tag))] as const;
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
