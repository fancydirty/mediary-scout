/**
 * Local persistent-volume external subtitle store ("本地持久化卷多盘统一字幕").
 *
 * Replaces cloud-drive offline subtitle tasks across all 6 drives (115 / 夸克 /
 * UC / 光鸭 / 123 / 天翼):
 *  - Zero drive API calls & zero cloud offline quota consumption
 *  - ~1s direct server-side download with connection-time SSRF protection
 *  - Built-in zip-bomb-guarded `.zip` extraction (assrt packages frequently ship as zip)
 *  - Automatic UTF-16 / GB18030 → UTF-8 normalization (no Mojibake in native players)
 *  - Atomic disk writes + SHA-256 deduplication in `local_subtitles`
 *  - 0ms local disk delivery through Virtual Emby across LAN and remote Connect
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import type * as DnsModule from "node:dns";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import zlib from "node:zlib";
import type { LocalSubtitle, LocalSubtitleSource, MediaType } from "./domain.js";
import { assertSafeExternalHttpUrl, createGuardedDnsLookup } from "./safe-external-url.js";
import type { AssrtSubtitleFile } from "./subtitle-provider.js";
import { subtitleLanguageLabel, subtitleLanguageScore, subtitleMatch } from "./sync/subtitle-display.js";
import { inspectSubtitleText, type SubtitleVariant } from "./subtitle-quality.js";
import { decodeSubtitleBytes } from "./subtitle-encoding.js";
import type { SyncEnvelope } from "./sync/codec.js";
import { subtitleLogicalKey } from "./sync/identity.js";
import type { WorkflowRepository } from "./repository.js";
import {
  MAX_VIRTUAL_EMBY_SUBTITLE_BYTES,
  getSubtitleFormatSpec,
  inferSubtitleEpisodeCode,
  isExtraOrTrailerPath,
  parseSubtitleMetadata,
  type SubtitleFormatSpec,
} from "./virtual-emby-subtitles.js";

import {
  MAX_SUBTITLE_ARCHIVE_BYTES,
  MAX_ZIP_TOTAL_EXTRACTED_BYTES,
} from "./sync/subtitle-limits.js";

export { MAX_SUBTITLE_ARCHIVE_BYTES, MAX_ZIP_TOTAL_EXTRACTED_BYTES };
export const MAX_ZIP_CENTRAL_ENTRIES = 256;
export const MAX_ZIP_SUBTITLE_FILES = 120;
export const MAX_LOCAL_SUBTITLES_PER_EPISODE = 16;
export const SUBTITLE_DEFAULTS_SETTING_PREFIX = "subtitle_defaults:";
const SUBTITLE_DOWNLOAD_TIMEOUT_MS = 20_000;
const MAX_DOWNLOAD_REDIRECT_HOPS = 5;
const DOWNLOAD_CONCURRENCY = 3; // 3 × 20 MiB max per-file cap = 60 MiB <= 64 MiB cumulative cap
const ASSRT_MIN_INTERVAL_MS = 350;
const ASSRT_RETRY_DELAYS_MS = [1_200, 2_800] as const;
const ASSRT_MAX_RETRY_AFTER_MS = 5_000;
const ASSRT_MAX_SHARED_COOLDOWN_MS = 60_000;
const ASSRT_DEFAULT_EXHAUSTED_COOLDOWN_MS = 2_800;

export const ASSRT_DOWNLOAD_RATE_LIMIT_MESSAGE =
  "射手网（Assrt）字幕下载节点触发限流（HTTP 493），请稍等 1–2 分钟后再试，或换用其他字幕来源 / 手动上传本地字幕。";
export const SUBTITLE_DOWNLOAD_RATE_LIMIT_MESSAGE =
  "字幕来源下载过于频繁（HTTP 429），请稍后再试，或换用其他字幕来源 / 手动上传本地字幕。";

export function isSubtitleRateLimitError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return (
    /\bHTTP (?:429|493)\b/i.test(msg) ||
    msg.includes("字幕下载节点触发限流") ||
    msg.includes("字幕来源下载过于频繁")
  );
}

export function describeSubtitleDownloadError(error: unknown, source?: LocalSubtitleSource): string {
  const msg = error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "");
  if (/\bHTTP 493\b/i.test(msg) || msg.includes("字幕下载节点触发限流")) {
    return ASSRT_DOWNLOAD_RATE_LIMIT_MESSAGE;
  }
  if (/\bHTTP 429\b/i.test(msg) || msg.includes("字幕来源下载过于频繁")) {
    return source === "assrt"
      ? "射手网（Assrt）字幕下载节点触发限流（HTTP 429），请稍等 1–2 分钟后再试，或换用其他字幕来源 / 手动上传本地字幕。"
      : SUBTITLE_DOWNLOAD_RATE_LIMIT_MESSAGE;
  }
  return msg;
}

export function isAssrtHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, "");
  return h === "assrt.net" || h.endsWith(".assrt.net");
}

let assrtThrottleChain: Promise<void> = Promise.resolve();
let lastAssrtRequestAt = 0;
let assrtRateLimitCooldownUntilMs = 0;

export function resetAssrtDownloadThrottleForTests(): void {
  assrtThrottleChain = Promise.resolve();
  lastAssrtRequestAt = 0;
  assrtRateLimitCooldownUntilMs = 0;
}

export function getAssrtRateLimitCooldownUntilMsForTests(): number {
  return assrtRateLimitCooldownUntilMs;
}

function sleepBounded(
  ms: number,
  deadlineMs: number,
  signal?: AbortSignal,
  errorPrefix = "LOCAL_SUBTITLE_DOWNLOAD_FAILED",
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error(`${errorPrefix}: download aborted`));
  }
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    return Promise.reject(new Error(`${errorPrefix}: download timed out`));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  const timedOut = ms >= remainingMs;
  const actualMs = Math.max(0, Math.min(ms, remainingMs));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error(`${errorPrefix}: download aborted`));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      if (timedOut) {
        reject(new Error(`${errorPrefix}: download timed out`));
      } else {
        resolve();
      }
    }, actualMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function awaitSlotBounded(
  prev: Promise<void>,
  deadlineMs: number,
  signal: AbortSignal | undefined,
  errorPrefix: string,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error(`${errorPrefix}: download aborted`));
  }
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    return Promise.reject(new Error(`${errorPrefix}: download timed out`));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${errorPrefix}: download aborted`));
    };
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${errorPrefix}: download timed out`));
    }, remainingMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    void prev.then(
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
    );
  });
}

function parseSubtitleRetryAfterMs(raw: string | string[] | undefined): number | undefined {
  const header = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!header) return undefined;
  if (/^\d+$/.test(header)) {
    return Number(header) * 1_000;
  }
  const date = Date.parse(header);
  if (!Number.isFinite(date)) return undefined;
  return Math.max(0, date - Date.now());
}

async function withAssrtHostSlot<T>(
  options: {
    minIntervalMs: number;
    deadlineMs: number;
    signal?: AbortSignal | undefined;
    errorPrefix: string;
  },
  fn: () => Promise<T>,
): Promise<T> {
  if (options.signal?.aborted) {
    throw new Error(`${options.errorPrefix}: download aborted`);
  }
  const entryNow = Date.now();
  if (assrtRateLimitCooldownUntilMs > entryNow && assrtRateLimitCooldownUntilMs > options.deadlineMs) {
    throw new Error(`${options.errorPrefix}: upstream returned HTTP 493`);
  }
  if (entryNow >= options.deadlineMs) {
    throw new Error(`${options.errorPrefix}: download timed out`);
  }

  const prev = assrtThrottleChain;
  let release!: () => void;
  assrtThrottleChain = new Promise<void>((resolve) => {
    release = resolve;
  });

  try {
    await awaitSlotBounded(prev, options.deadlineMs, options.signal, options.errorPrefix);
  } catch (err) {
    // Keep our slot reservation chained behind `prev` so a timed-out or aborted
    // middle waiter never lets a later queued caller overlap with `prev`.
    void prev.finally(() => release());
    throw err;
  }

  try {
    if (options.signal?.aborted) {
      throw new Error(`${options.errorPrefix}: download aborted`);
    }
    const now = Date.now();
    if (assrtRateLimitCooldownUntilMs > now && assrtRateLimitCooldownUntilMs > options.deadlineMs) {
      throw new Error(`${options.errorPrefix}: upstream returned HTTP 493`);
    }
    if (now >= options.deadlineMs) {
      throw new Error(`${options.errorPrefix}: download timed out`);
    }
    const earliestNext = Math.max(
      lastAssrtRequestAt > 0 ? lastAssrtRequestAt + options.minIntervalMs : 0,
      assrtRateLimitCooldownUntilMs,
    );
    const waitMs = Math.max(0, earliestNext - now);
    if (waitMs > 0) {
      if (now + waitMs >= options.deadlineMs) {
        throw new Error(`${options.errorPrefix}: download timed out`);
      }
      await sleepBounded(waitMs, options.deadlineMs, options.signal, options.errorPrefix);
    }
    if (options.signal?.aborted) {
      throw new Error(`${options.errorPrefix}: download aborted`);
    }
    const dispatchNow = Date.now();
    if (assrtRateLimitCooldownUntilMs > dispatchNow && assrtRateLimitCooldownUntilMs > options.deadlineMs) {
      throw new Error(`${options.errorPrefix}: upstream returned HTTP 493`);
    }
    if (dispatchNow >= options.deadlineMs) {
      throw new Error(`${options.errorPrefix}: download timed out`);
    }
    lastAssrtRequestAt = dispatchNow;
    return await fn();
  } finally {
    release();
  }
}

export function cinemaSubtitlePreferenceAt(envelope: SyncEnvelope<Record<string, unknown>>, file: LocalSubtitle) {
  const p = envelope.payload;
  const at = p?.cinema_preferred_at;
  return p?.sha256 === file.sha256 && p.media_type === file.mediaType && Number(p.tmdb_id) === file.tmdbId &&
    Number(p.season_number) === file.seasonNumber && p.episode_code === file.episodeCode &&
    typeof at === "number" && Number.isSafeInteger(at) && at > 0 ? at : 0;
}

/** Virtual Emby also reads the same confirmed preference, without copying
 * per-device primary keys between installations or changing a local default. */
export async function preferredCinemaSubtitleId(repo: Pick<WorkflowRepository, "getSyncStateRecord">,
  files: readonly LocalSubtitle[]) {
  if (!repo.getSyncStateRecord) return undefined;
  let newest = 0, selected: string | undefined;
  for (const file of files) {
    const key = subtitleLogicalKey(file.mediaType, file.tmdbId, file.seasonNumber, file.episodeCode, file.sha256);
    const state = await repo.getSyncStateRecord({ accountId: file.accountId, coll:"subtitle", logicalKey:key });
    if (!state?.remoteRev || !state.localHash || state.localHash !== state.pushedHash) continue;
    const envelope = JSON.parse(state.envelopeJson);
    if (envelope.logicalKey !== key || envelope.deleted !== false || envelope.mergeState) continue;
    const at = cinemaSubtitlePreferenceAt(envelope, file);
    if (at > newest) { newest = at; selected = file.id; }
  }
  return selected;
}

/** Per-title account setting key storing user-selected default subtitle IDs per scope. */
export function subtitleDefaultsSettingKey(mediaType: MediaType, tmdbId: number): string {
  return `${SUBTITLE_DEFAULTS_SETTING_PREFIX}${mediaType}:${Math.trunc(tmdbId)}`;
}

/**
 * Canonicalize a `(seasonNumber, episodeCode)` pair so `S01E01` and `E01` share
 * one scope (`"1:E01"`), while movies stay `"0:MOVIE"` (or `"1:"` for legacy rows).
 */
export function normalizeSubtitleScopeKey(seasonNumber: number, episodeCode: string): string {
  const cleaned = episodeCode.trim().toUpperCase();
  const epMatch = /^(?:S\d{1,3})?E(\d{1,4})$/i.exec(cleaned);
  const normCode = epMatch ? `E${String(Number(epMatch[1])).padStart(2, "0")}` : cleaned;
  return `${Math.trunc(seasonNumber)}:${normCode}`;
}

/** Safely parse a JSON-encoded `scopeKey -> localSubtitleId` default map from account_settings. */
export function parseSubtitleDefaultsMap(raw: string | null | undefined): Record<string, string> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const key = k.trim();
      if (key && typeof v === "string" && v.trim()) {
        out[key] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export type LocalSubtitleStorePort = Pick<
  WorkflowRepository,
  "upsertLocalSubtitle" | "listLocalSubtitles" | "getLocalSubtitleById" | "deleteLocalSubtitle"
>;

export type SubtitleBinaryFetcher = (
  url: string,
  options: { maxBytes: number; timeoutMs: number },
) => Promise<Buffer>;

export interface LocalSubtitleLandResult {
  status: "succeeded" | "failed";
  ambiguous?: Array<{ fileName: string; candidates: string[]; reason: string }>;
  unmatched?: Array<{ fileName: string; reason: string }>;
  landedCount: number;
  deduplicatedCount: number;
  skippedCount: number;
  landedFilenames: string[];
  episodes: string[];
  savedSubtitles: LocalSubtitle[];
  warning?: string;
  error?: string;
}

export interface LocalSubtitleEvidence {
  episodeCode: string;
  fileName: string;
  endSeconds: number;
  variant: SubtitleVariant;
  sourceRef?: string;
}

export interface LocalSubtitleLandingPort {
  /** Verified dialogue on disk for the current account and work, scoped to the requested episodes. */
  inspectAvailable?(episodeCodes: readonly string[], preferredLanguage?: string): Promise<LocalSubtitleEvidence[]>;
  landAssrtFiles(input: {
    candidateId: number;
    files: AssrtSubtitleFile[];
    refreshFiles?: () => Promise<AssrtSubtitleFile[]>;
    source?: LocalSubtitleSource;
    sourceRef?: string;
    preferredLanguage?: string;
    defaultSeasonNumber?: number;
    matchEpisodeCodes?: readonly string[];
  }): Promise<LocalSubtitleLandResult>;
}

// ── Path Resolution & Safety ─────────────────────────────────────────────────

export function resolveLocalSubtitlesRootDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicitDataDir = env.MEDIA_TRACK_DATA_DIR?.trim();
  if (explicitDataDir) {
    return path.resolve(explicitDataDir, "subtitles");
  }
  const sqlitePath = env.MEDIA_TRACK_SQLITE_PATH?.trim();
  if (sqlitePath) {
    return path.resolve(path.dirname(path.resolve(sqlitePath)), "subtitles");
  }
  return path.resolve(process.cwd(), ".mediary-data", "subtitles");
}

export function resolveLocalSubtitleFilePath(rootDir: string, storageKey: string): string {
  if (!storageKey || storageKey.includes("\u0000") || storageKey.includes("\\") || storageKey.startsWith("/")) {
    throw new Error("LOCAL_SUBTITLE_INVALID_KEY: invalid storage key");
  }
  const segments = storageKey.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error("LOCAL_SUBTITLE_INVALID_KEY: path traversal segment rejected");
  }
  const rootAbs = path.resolve(rootDir);
  const resolved = path.resolve(rootAbs, ...segments);
  const prefix = rootAbs.endsWith(path.sep) ? rootAbs : `${rootAbs}${path.sep}`;
  if (!resolved.startsWith(prefix)) {
    throw new Error("LOCAL_SUBTITLE_INVALID_KEY: resolved path escaped subtitles root");
  }
  return resolved;
}

export function sanitizeSubtitleFileName(raw: string): string | null {
  const normalized = raw.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith("._")) {
    return null;
  }
  if (cleaned.length <= 200) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  if (dot > 0 && dot < cleaned.length - 1) {
    const ext = cleaned.slice(dot);
    return `${cleaned.slice(0, Math.max(1, 200 - ext.length))}${ext}`;
  }
  return cleaned.slice(0, 200);
}

// ── Encoding Normalization & HTML Sniffing ───────────────────────────────────

const HTML_ERROR_SNIFF_RE = /^\s*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<title\b)/i;

function looksLikeHtmlError(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 512)))
    .toString("latin1")
    .replace(/^\uFEFF/, "");
  return HTML_ERROR_SNIFF_RE.test(head);
}

/**
 * Validate and normalize a subtitle payload:
 *  - Rejects empty files, oversized files, and upstream HTML error pages.
 *  - Binary formats (`.sup`) pass through untouched.
 *  - Text formats (`.srt`, `.ass`, `.ssa`, `.vtt`) transcode UTF-16LE/BE BOM and
 *    legacy GB18030/GBK Chinese encodings into clean BOM-less UTF-8 so native Emby
 *    players (Infuse / Yamby / VidHub / 爆米花) render without mojibake.
 */
export function normalizeSubtitlePayload(
  rawBytes: Uint8Array,
  spec: SubtitleFormatSpec,
  fileNameHint?: string,
): Buffer {
  if (rawBytes.byteLength === 0) {
    throw new Error("LOCAL_SUBTITLE_EMPTY: subtitle payload is empty");
  }
  if (rawBytes.byteLength > MAX_VIRTUAL_EMBY_SUBTITLE_BYTES) {
    throw new Error(
      `LOCAL_SUBTITLE_TOO_LARGE: subtitle exceeds ${MAX_VIRTUAL_EMBY_SUBTITLE_BYTES} bytes limit`,
    );
  }
  if (!spec.isText) {
    if (looksLikeHtmlError(rawBytes)) {
      throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: upstream returned an HTML page instead of subtitle");
    }
    return Buffer.from(rawBytes);
  }

  const text = decodeSubtitleBytes(rawBytes, fileNameHint);

  const trimmedStart = text.replace(/^\uFEFF/, "");
  if (trimmedStart.trim().length === 0) {
    throw new Error("LOCAL_SUBTITLE_EMPTY: subtitle text content is blank");
  }
  if (HTML_ERROR_SNIFF_RE.test(trimmedStart.slice(0, 512))) {
    throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: upstream returned an HTML page instead of subtitle");
  }
  const encoded = Buffer.from(trimmedStart, "utf8");
  if (encoded.byteLength > MAX_VIRTUAL_EMBY_SUBTITLE_BYTES) {
    throw new Error(
      `LOCAL_SUBTITLE_TOO_LARGE: normalized subtitle exceeds ${MAX_VIRTUAL_EMBY_SUBTITLE_BYTES} bytes limit`,
    );
  }
  return encoded;
}

// ── Zero-Dependency Safe ZIP Extractor ───────────────────────────────────────

export interface ExtractedSubtitleEntry {
  fileName: string;
  archivePath: string;
  data: Buffer;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Buffer(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.byteLength; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function decodeZipEntryName(rawName: Buffer, utf8Flag: boolean): string {
  if (utf8Flag) {
    return new TextDecoder("utf-8").decode(rawName);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(rawName);
  } catch {
    return new TextDecoder("gb18030").decode(rawName);
  }
}

/**
 * Extract supported subtitle files from a standard ZIP archive using Node's
 * built-in `zlib.inflateRawSync` with strict zip-bomb bounds (`maxOutputLength`,
 * entry count cap, and cumulative extracted-bytes cap).
 */
export function extractSubtitlesFromZip(zipBytes: Buffer): ExtractedSubtitleEntry[] {
  if (zipBytes.byteLength < 22) {
    throw new Error("LOCAL_SUBTITLE_INVALID_ZIP: archive is too small");
  }
  if (zipBytes.byteLength > MAX_SUBTITLE_ARCHIVE_BYTES) {
    throw new Error(`LOCAL_SUBTITLE_ZIP_TOO_LARGE: archive exceeds ${MAX_SUBTITLE_ARCHIVE_BYTES} bytes`);
  }

  // Locate End of Central Directory (PK\x05\x06), allowing comments up to 64 KiB.
  const minEocdOffset = Math.max(0, zipBytes.byteLength - 22 - 65535);
  let eocdOffset = -1;
  for (let pos = zipBytes.byteLength - 22; pos >= minEocdOffset; pos -= 1) {
    if (
      zipBytes[pos] === 0x50 &&
      zipBytes[pos + 1] === 0x4b &&
      zipBytes[pos + 2] === 0x05 &&
      zipBytes[pos + 3] === 0x06
    ) {
      const commentLen = zipBytes.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === zipBytes.byteLength) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error("LOCAL_SUBTITLE_INVALID_ZIP: missing ZIP end-of-central-directory record");
  }

  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("LOCAL_SUBTITLE_INVALID_ZIP: ZIP64 archives are not supported");
  }
  if (totalEntries > MAX_ZIP_CENTRAL_ENTRIES) {
    throw new Error(
      `LOCAL_SUBTITLE_ZIP_TOO_MANY_ENTRIES: archive contains ${totalEntries} entries (max ${MAX_ZIP_CENTRAL_ENTRIES})`,
    );
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("LOCAL_SUBTITLE_INVALID_ZIP: central directory out of bounds");
  }

  const out: ExtractedSubtitleEntry[] = [];
  let cursor = cdOffset;
  let totalAttemptedBytes = 0;

  for (let i = 0; i < totalEntries && cursor + 46 <= cdOffset + cdSize; i += 1) {
    if (zipBytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("LOCAL_SUBTITLE_INVALID_ZIP: corrupt central directory header");
    }
    const flags = zipBytes.readUInt16LE(cursor + 8);
    const method = zipBytes.readUInt16LE(cursor + 10);
    const expectedCrc = zipBytes.readUInt32LE(cursor + 16);
    const compressedSize = zipBytes.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBytes.readUInt32LE(cursor + 24);
    const nameLen = zipBytes.readUInt16LE(cursor + 28);
    const extraLen = zipBytes.readUInt16LE(cursor + 30);
    const commentLen = zipBytes.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBytes.readUInt32LE(cursor + 42);

    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdOffset + cdSize) {
      throw new Error("LOCAL_SUBTITLE_INVALID_ZIP: central directory entry truncated");
    }
    const rawName = zipBytes.subarray(cursor + 46, cursor + 46 + nameLen);
    cursor = headerEnd;

    // Encrypted entry or unsupported compression method → skip cleanly.
    if ((flags & 0x0001) !== 0 || (method !== 0 && method !== 8)) continue;

    const entryPath = decodeZipEntryName(rawName, (flags & 0x0800) !== 0).replace(/\\/g, "/");
    if (!entryPath || entryPath.endsWith("/")) continue;
    if (entryPath.split("/").some((seg) => seg === "__MACOSX" || seg === "..")) continue;
    if (isExtraOrTrailerPath(entryPath)) continue;

    const fileName = sanitizeSubtitleFileName(entryPath);
    if (!fileName) continue;
    const spec = getSubtitleFormatSpec(fileName);
    if (!spec) continue;
    if (uncompressedSize > MAX_VIRTUAL_EMBY_SUBTITLE_BYTES) continue;
    if (out.length >= MAX_ZIP_SUBTITLE_FILES) break;

    if (localHeaderOffset + 30 > zipBytes.byteLength) continue;
    if (zipBytes.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const localNameLen = zipBytes.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBytes.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBytes.byteLength || dataEnd < dataStart) continue;

    const remainingTotal = MAX_ZIP_TOTAL_EXTRACTED_BYTES - totalAttemptedBytes;
    if (remainingTotal <= 0) break;
    if (uncompressedSize > remainingTotal) continue;
    const maxEntryOut = Math.min(MAX_VIRTUAL_EMBY_SUBTITLE_BYTES, remainingTotal);

    const compressedSlice = zipBytes.subarray(dataStart, dataEnd);
    let data: Buffer;
    try {
      if (method === 0) {
        if (compressedSlice.byteLength > maxEntryOut) {
          totalAttemptedBytes += maxEntryOut;
          continue;
        }
        data = Buffer.from(compressedSlice);
      } else {
        data = zlib.inflateRawSync(compressedSlice, { maxOutputLength: maxEntryOut });
      }
    } catch {
      // A bounded inflate may have produced up to maxEntryOut before throwing; charge that full allowance.
      totalAttemptedBytes += maxEntryOut;
      continue;
    }

    // Account decompressed work BEFORE integrity rejection so crafted CRC-failing entries cannot
    // bypass the cumulative 64 MiB budget.
    totalAttemptedBytes += Math.max(data.byteLength, uncompressedSize);

    // Verify extracted integrity against central-directory uncompressed size and CRC32.
    if (data.byteLength !== uncompressedSize || crc32Buffer(data) !== expectedCrc) {
      continue;
    }

    out.push({ fileName, archivePath: entryPath, data });
  }

  return out;
}

// ── SSRF-Guarded External Binary Downloader ──────────────────────────────────

function decodeContentEncodingBounded(
  body: Buffer,
  contentEncoding: string | undefined,
  maxBytes: number,
): Buffer {
  const enc = (contentEncoding ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  if (!enc || enc === "identity") return body;
  if (enc === "gzip" || enc === "x-gzip") {
    return zlib.gunzipSync(body, { maxOutputLength: maxBytes });
  }
  if (enc === "deflate") {
    return zlib.inflateSync(body, { maxOutputLength: maxBytes });
  }
  if (enc === "br") {
    return zlib.brotliDecompressSync(body, { maxOutputLength: maxBytes });
  }
  throw new Error(`LOCAL_SUBTITLE_DOWNLOAD_FAILED: unsupported content-encoding ${enc}`);
}

export async function downloadExternalSubtitleBytes(
  rawUrl: string,
  options: {
    maxBytes: number;
    timeoutMs?: number;
    signal?: AbortSignal | undefined;
    source?: LocalSubtitleSource;
    retryDelaysMs?: readonly number[];
    minIntervalMs?: number;
    lookupImpl?: typeof DnsModule.lookup;
  },
): Promise<Buffer> {
  if (options.source === "xunlei") {
    throw new Error("LOCAL_SUBTITLE_DOWNLOAD_DISABLED: legacy subtitle source network download is retired");
  }
  const errorPrefix = "LOCAL_SUBTITLE_DOWNLOAD_FAILED";
  if (options.signal?.aborted) {
    throw new Error(`${errorPrefix}: download aborted`);
  }
  const maxBytes = options.maxBytes;
  const deadlineMs = Date.now() + (options.timeoutMs ?? SUBTITLE_DOWNLOAD_TIMEOUT_MS);
  const retryDelaysMs = options.retryDelaysMs ?? ASSRT_RETRY_DELAYS_MS;
  const minIntervalMs = options.minIntervalMs ?? ASSRT_MIN_INTERVAL_MS;
  const guardedLookup = options.lookupImpl ?? createGuardedDnsLookup(errorPrefix);

  let currentUrl = assertSafeExternalHttpUrl(rawUrl, errorPrefix);

  for (let hop = 0; hop <= MAX_DOWNLOAD_REDIRECT_HOPS; hop += 1) {
    const parsed = new URL(currentUrl);
    const transport = parsed.protocol === "https:" ? https : http;
    const assrtHost = isAssrtHost(parsed.hostname);

    let redirectedLocation: string | null = null;
    for (let attempt = 0; ; attempt += 1) {
      if (options.signal?.aborted) {
        throw new Error(`${errorPrefix}: download aborted`);
      }
      if (Date.now() >= deadlineMs) {
        throw new Error(`${errorPrefix}: download timed out`);
      }

      const doSingleRequest = () => {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          return Promise.reject(new Error(`${errorPrefix}: download timed out`));
        }
        return new Promise<{
          status: number;
          location: string | null;
          contentEncoding: string | undefined;
          retryAfterMs: number | undefined;
          body: Buffer;
        }>((resolve, reject) => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | null = null;
          const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
            fn();
          };

          const req = transport.request(
            parsed,
            {
              method: "GET",
              headers: {
                "User-Agent": "MediaryScout/1.0",
                Accept: "*/*",
                "Accept-Encoding": "gzip, deflate, br",
                ...(assrtHost ? { Referer: "https://assrt.net/" } : {}),
              },
              agent: false,
              lookup: guardedLookup,
              timeout: remainingMs,
              ...(options.signal ? { signal: options.signal } : {}),
            },
            (res) => {
              const status = res.statusCode ?? 0;
              const rawLoc = res.headers["location"];
              const location = Array.isArray(rawLoc) ? (rawLoc[0] ?? null) : (rawLoc ?? null);
              const rawEnc = res.headers["content-encoding"];
              const contentEncoding = Array.isArray(rawEnc) ? rawEnc[0] : rawEnc;

              if (status >= 300 && status < 400 && location) {
                res.destroy();
                finish(() =>
                  resolve({ status, location, contentEncoding: undefined, retryAfterMs: undefined, body: Buffer.alloc(0) }),
                );
                return;
              }
              if (status === 493 || status === 429) {
                const retryAfterMs = parseSubtitleRetryAfterMs(res.headers["retry-after"]);
                res.destroy();
                finish(() =>
                  resolve({ status, location: null, contentEncoding: undefined, retryAfterMs, body: Buffer.alloc(0) }),
                );
                return;
              }
              if (status !== 200) {
                res.destroy();
                finish(() => reject(new Error(`${errorPrefix}: upstream returned HTTP ${status}`)));
                return;
              }
              const declaredLen = Number(res.headers["content-length"] ?? "");
              if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
                res.destroy();
                finish(() => reject(new Error(`${errorPrefix}: payload exceeds ${maxBytes} bytes`)));
                return;
              }

              const chunks: Buffer[] = [];
              let total = 0;
              res.on("data", (chunk: Buffer) => {
                total += chunk.byteLength;
                if (total > maxBytes) {
                  res.destroy();
                  finish(() => reject(new Error(`${errorPrefix}: payload exceeds ${maxBytes} bytes`)));
                  return;
                }
                chunks.push(chunk);
              });
              res.on("end", () => {
                finish(() =>
                  resolve({
                    status,
                    location: null,
                    contentEncoding,
                    retryAfterMs: undefined,
                    body: Buffer.concat(chunks, total),
                  }),
                );
              });
              res.on("error", (err) => finish(() => reject(err)));
            },
          );

          timer = setTimeout(() => {
            req.destroy(new Error(`${errorPrefix}: download timed out`));
          }, remainingMs);

          req.on("timeout", () => {
            req.destroy(new Error(`${errorPrefix}: download timed out`));
          });
          req.on("error", (err) => finish(() => reject(err)));
          req.end();
        });
      };

      const response = assrtHost
        ? await withAssrtHostSlot(
            { minIntervalMs, deadlineMs, signal: options.signal, errorPrefix },
            doSingleRequest,
          )
        : await doSingleRequest();

      if (response.status >= 300 && response.status < 400 && response.location) {
        redirectedLocation = response.location;
        break;
      }

      if (response.status === 493 || response.status === 429) {
        if (assrtHost) {
          const fallbackCooldownMs =
            retryDelaysMs[attempt] ??
            retryDelaysMs[retryDelaysMs.length - 1] ??
            ASSRT_DEFAULT_EXHAUSTED_COOLDOWN_MS;
          const rawCooldownMs =
            response.retryAfterMs !== undefined && (response.retryAfterMs > 0 || attempt < retryDelaysMs.length)
              ? response.retryAfterMs
              : fallbackCooldownMs;
          const cooldownMs = Math.min(ASSRT_MAX_SHARED_COOLDOWN_MS, Math.max(0, rawCooldownMs));
          if (cooldownMs > 0) {
            assrtRateLimitCooldownUntilMs = Math.max(assrtRateLimitCooldownUntilMs, Date.now() + cooldownMs);
          }
        }
        if (attempt >= retryDelaysMs.length) {
          throw new Error(`${errorPrefix}: upstream returned HTTP ${response.status}`);
        }
        const delayMs = response.retryAfterMs ?? retryDelaysMs[attempt]!;
        if (delayMs > ASSRT_MAX_RETRY_AFTER_MS || Date.now() + delayMs >= deadlineMs) {
          throw new Error(`${errorPrefix}: upstream returned HTTP ${response.status}`);
        }
        await sleepBounded(delayMs, deadlineMs, options.signal, errorPrefix);
        continue;
      }

      return decodeContentEncodingBounded(response.body, response.contentEncoding, maxBytes);
    }

    if (redirectedLocation !== null) {
      if (hop === MAX_DOWNLOAD_REDIRECT_HOPS) {
        throw new Error(`${errorPrefix}: too many redirects`);
      }
      currentUrl = assertSafeExternalHttpUrl(new URL(redirectedLocation, currentUrl).toString(), errorPrefix);
      continue;
    }
  }

  throw new Error(`${errorPrefix}: redirect loop exhausted`);
}

// ── Episode Target Matching ──────────────────────────────────────────────────

const EXPLICIT_SEASON_EPISODE_RE = /(?:^|[/\\\s._\-[\]()【（])S0*(\d{1,2})E0*(\d{1,4})(?=$|[/\\\s._\-[\]()】）vV])/i;

function extractExplicitSeasonEpisode(filePathOrName: string): RegExpExecArray | null {
  const basename = path.win32.basename(filePathOrName);
  return EXPLICIT_SEASON_EPISODE_RE.exec(basename) ?? EXPLICIT_SEASON_EPISODE_RE.exec(filePathOrName);
}

export type SubtitleTargetConfidence = "explicit" | "pattern" | "user";

export function resolveSubtitleTargetForFile(input: {
  fileName: string;
  mediaType: MediaType;
  /** Explicit season+episode override (e.g. user picked a specific episode in UI). */
  targetSeasonNumber?: number;
  targetEpisodeCode?: string;
  /** Seasons in scope for automatic package matching (TV/anime). */
  allowedSeasons?: readonly number[];
  /** Fallback season when filename carries only an episode number (e.g. `[03].ass`). */
  defaultSeasonNumber?: number;
}): { seasonNumber: number; episodeCode: string; confidence: SubtitleTargetConfidence } | null {
  if (input.mediaType === "movie") {
    if (isExtraOrTrailerPath(input.fileName)) return null;
    const confidence: SubtitleTargetConfidence =
      input.targetEpisodeCode && input.targetEpisodeCode !== "auto" ? "user" : "explicit";
    return { seasonNumber: 0, episodeCode: "MOVIE", confidence };
  }

  if (input.targetEpisodeCode && input.targetEpisodeCode !== "auto") {
    const m = /^S(\d{2,})E(\d{2,})$/i.exec(input.targetEpisodeCode.trim());
    if (!m) return null;
    const season = input.targetSeasonNumber ?? Number(m[1]);
    const episode = Number(m[2]);
    if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode <= 0) return null;
    // Reject files that explicitly belong to a DIFFERENT episode so multi-episode packs do not
    // pollute or consume the chosen episode's quota with unrelated files.
    const explicit = extractExplicitSeasonEpisode(input.fileName);
    if (explicit && (Number(explicit[1]) !== season || Number(explicit[2]) !== episode)) {
      return null;
    }
    const normalizedCode = `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
    return { seasonNumber: season, episodeCode: normalizedCode, confidence: "user" };
  }

  if (isExtraOrTrailerPath(input.fileName)) return null;

  const allowedSet =
    input.allowedSeasons && input.allowedSeasons.length > 0 ? new Set(input.allowedSeasons) : null;

  // 1. Explicit SxxEyy in basename (preferred) or archive folder path works across multi-season packages.
  const explicit = extractExplicitSeasonEpisode(input.fileName);
  if (explicit) {
    const season = Number(explicit[1]);
    const episode = Number(explicit[2]);
    if (season >= 0 && episode > 0 && (!allowedSet || allowedSet.has(season))) {
      return {
        seasonNumber: season,
        episodeCode: `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`,
        confidence: "explicit",
      };
    }
    return null;
  }

  // 2. Fallback to single-season strong episode patterns on basename ONLY (never folder names like "Volume 2/").
  const fallbackSeason =
    input.defaultSeasonNumber ??
    (input.allowedSeasons && input.allowedSeasons.length === 1 ? input.allowedSeasons[0] : undefined);
  if (fallbackSeason !== undefined && fallbackSeason >= 0) {
    const code = inferSubtitleEpisodeCode(path.win32.basename(input.fileName), fallbackSeason);
    if (code) {
      return { seasonNumber: fallbackSeason, episodeCode: code, confidence: "pattern" };
    }
  }

  return null;
}

function partitionAutoSubtitleTargets<T>(input: {
  entries: ReadonlyArray<{ item: T; cleanName: string; matchName: string }>;
  mediaType: MediaType;
  allowedSeasons?: readonly number[];
  defaultSeasonNumber?: number;
  targetSeasonNumber?: number;
  targetEpisodeCode?: string;
  matchEpisodeCode?: string;
  matchEpisodeCodes?: readonly string[];
}): {
  accepted: Array<{
    item: T;
    cleanName: string;
    target: { seasonNumber: number; episodeCode: string; confidence: SubtitleTargetConfidence };
  }>;
  ambiguous: Array<{ fileName: string; candidates: string[]; reason: string }>;
  unmatched: Array<{ fileName: string; reason: string }>;
  skippedCount: number;
} {
  const isAutoSeries =
    input.mediaType !== "movie" && (!input.targetEpisodeCode || input.targetEpisodeCode === "auto");
  const allowedSet =
    input.allowedSeasons && input.allowedSeasons.length > 0 ? new Set(input.allowedSeasons) : null;

  const prelim: Array<{
    item: T;
    cleanName: string;
    target: { seasonNumber: number; episodeCode: string; confidence: SubtitleTargetConfidence };
  }> = [];
  const unmatched: Array<{ fileName: string; reason: string }> = [];
  let skippedCount = 0;

  for (const entry of input.entries) {
    const target = resolveSubtitleTargetForFile({
      fileName: entry.matchName,
      mediaType: input.mediaType,
      ...(input.targetSeasonNumber !== undefined ? { targetSeasonNumber: input.targetSeasonNumber } : {}),
      ...(input.targetEpisodeCode !== undefined ? { targetEpisodeCode: input.targetEpisodeCode } : {}),
      ...(input.allowedSeasons !== undefined ? { allowedSeasons: input.allowedSeasons } : {}),
      ...(input.defaultSeasonNumber !== undefined ? { defaultSeasonNumber: input.defaultSeasonNumber } : {}),
    });
    if (!target) {
      skippedCount += 1;
      if (isAutoSeries && !isExtraOrTrailerPath(entry.matchName)) {
        const explicit = extractExplicitSeasonEpisode(entry.matchName);
        const isOutOfScopeExplicit =
          explicit !== null &&
          Number(explicit[1]) >= 0 &&
          Number(explicit[2]) > 0 &&
          allowedSet !== null &&
          !allowedSet.has(Number(explicit[1]));
        if (!isOutOfScopeExplicit) {
          unmatched.push({
            fileName: entry.cleanName,
            reason: "无法从文件名确定所属集数",
          });
        }
      }
      continue;
    }
    if ((input.matchEpisodeCode && target.episodeCode !== input.matchEpisodeCode) ||
        (input.matchEpisodeCodes && !input.matchEpisodeCodes.includes(target.episodeCode))) {
      skippedCount += 1;
      continue;
    }
    prelim.push({ item: entry.item, cleanName: entry.cleanName, target });
  }

  const ambiguous: Array<{ fileName: string; candidates: string[]; reason: string }> = [];
  if (!isAutoSeries) {
    return { accepted: prelim, ambiguous, unmatched, skippedCount };
  }

  const patternCounts = new Map<string, number>();
  const keyFor = (entry: (typeof prelim)[number]): string | null => {
    if (entry.target.confidence !== "pattern") return null;
    const spec = getSubtitleFormatSpec(entry.cleanName);
    const meta = parseSubtitleMetadata(entry.cleanName);
    return `${entry.target.seasonNumber}:${entry.target.episodeCode}:${meta.language}:${meta.title}:${spec?.ext ?? ""}`;
  };

  for (const entry of prelim) {
    const k = keyFor(entry);
    if (k !== null) {
      patternCounts.set(k, (patternCounts.get(k) ?? 0) + 1);
    }
  }

  const accepted: typeof prelim = [];
  for (const entry of prelim) {
    const k = keyFor(entry);
    if (k !== null && (patternCounts.get(k) ?? 0) >= 2) {
      skippedCount += 1;
      ambiguous.push({
        fileName: entry.cleanName,
        candidates: [entry.target.episodeCode],
        reason: "同一集存在多个相同语言与格式的候选字幕，已跳过以免挂错",
      });
      continue;
    }
    accepted.push(entry);
  }

  return { accepted, ambiguous, unmatched, skippedCount };
}

// ── Atomic Disk Storage + DB Persistence ─────────────────────────────────────

function accountDirHash(accountId: string): string {
  return createHash("sha256").update(accountId).digest("hex").slice(0, 12);
}

export interface LocalSubtitleWrite {
  repository: LocalSubtitleStorePort;
  rootDir?: string;
  accountId: string;
  tmdbId: number;
  mediaType: MediaType;
  seasonNumber: number;
  episodeCode: string;
  fileName: string;
  rawBytes: Uint8Array;
  source: LocalSubtitleSource;
  sourceRef?: string;
  nowIso?: string;
  requireTimedDialogue?: boolean;
  signal?: AbortSignal | undefined;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
}

function validatePgsTrack(normalized: Buffer): void {
  // Validate Blu-ray PGS framing and require at least one complete display set
  // where a PCS (0x16) references an ODS (0x15) with a complete header and payload.
  let hasCompleteDisplaySet = false;
  let referencedObjects = new Set<number>();
  let definedObjects = new Set<number>();
  let inFlightObjects = new Map<number, { expectedLength: number; receivedLength: number }>();

  const flushDisplaySet = () => {
    for (const objectId of referencedObjects) {
      if (definedObjects.has(objectId)) {
        hasCompleteDisplaySet = true;
        break;
      }
    }
    referencedObjects = new Set<number>();
    definedObjects = new Set<number>();
    inFlightObjects = new Map<number, { expectedLength: number; receivedLength: number }>();
  };

  for (let i = 0; i < normalized.length;) {
    if (i + 13 > normalized.length || normalized.readUInt16BE(i) !== 0x5047) {
      throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: invalid PGS header");
    }
    const type = normalized[i + 10]!;
    const size = normalized.readUInt16BE(i + 11);
    const payloadStart = i + 13;
    const payloadEnd = payloadStart + size;
    if (payloadEnd > normalized.length) {
      throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: truncated PGS segment");
    }

    if (type === 0x16) {
      // PCS: width(2), height(2), frameRate(1), compNum(2), compState(1), paletteUpdate(1), paletteId(1), numObjects(1)
      if (size < 11) {
        throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: invalid PGS presentation segment");
      }
      const numObjects = normalized[payloadStart + 10]!;
      let cursor = payloadStart + 11;
      for (let idx = 0; idx < numObjects; idx += 1) {
        if (cursor + 8 > payloadEnd) {
          throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: truncated PGS composition object");
        }
        const objectId = normalized.readUInt16BE(cursor);
        const croppedFlag = normalized[cursor + 3]!;
        const entrySize = (croppedFlag & 0x80) !== 0 ? 16 : 8;
        if (cursor + entrySize > payloadEnd) {
          throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: truncated PGS composition crop");
        }
        referencedObjects.add(objectId);
        cursor += entrySize;
      }
    } else if (type === 0x15) {
      // ODS: objectId(2), version(1), sequenceFlag(1), [dataLen(3), width(2), height(2), data...]
      if (size < 4) {
        throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: invalid PGS object segment");
      }
      const objectId = normalized.readUInt16BE(payloadStart);
      const seqFlag = normalized[payloadStart + 3]!;
      const isFirst = (seqFlag & 0x80) !== 0;
      const isLast = (seqFlag & 0x40) !== 0;
      if (isFirst) {
        if (size < 11) {
          throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: truncated PGS object header");
        }
        const expectedLength = normalized.readUIntBE(payloadStart + 4, 3);
        const width = normalized.readUInt16BE(payloadStart + 7);
        const height = normalized.readUInt16BE(payloadStart + 9);
        const bodyBytes = size - 7; // includes width(2) + height(2) + RLE bytes
        if (expectedLength < 4 || width === 0 || height === 0 || bodyBytes > expectedLength) {
          throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: invalid PGS object dimensions or length");
        }
        if (isLast) {
          if (bodyBytes !== expectedLength) {
            throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: incomplete PGS object data");
          }
          inFlightObjects.delete(objectId);
          definedObjects.add(objectId);
        } else {
          inFlightObjects.set(objectId, { expectedLength, receivedLength: bodyBytes });
        }
      } else {
        const current = inFlightObjects.get(objectId);
        const receivedLength = (current?.receivedLength ?? 0) + (size - 4);
        if (!current || receivedLength > current.expectedLength) {
          throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: invalid PGS object continuation");
        }
        current.receivedLength = receivedLength;
        if (isLast) {
          if (receivedLength !== current.expectedLength) {
            throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: incomplete PGS object data");
          }
          inFlightObjects.delete(objectId);
          definedObjects.add(objectId);
        }
      }
    } else if (type === 0x80) {
      flushDisplaySet();
    }

    i = payloadEnd;
  }

  flushDisplaySet();
  if (!hasCompleteDisplaySet) {
    throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: empty or incomplete PGS display set");
  }
}

function isKnownNonEnglishForeign(declaredLanguage?: string): "ja" | "other" | null {
  const lang = (declaredLanguage ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (!lang || lang === "und" || lang === "zh" || lang.startsWith("zh-") || lang === "en" || lang.startsWith("en-") || lang === "eng" || lang === "english") {
    return null;
  }
  if (/^(?:ja|jpn|日本語|日语)$/.test(lang)) return "ja";
  if (/^(?:ko|kor|한국어|韩语|fr|fra|fre|de|deu|ger|es|spa|ru|rus|it|ita|pt|por|th|tha|vi|vie|ar|ara)$/.test(lang)) return "other";
  return null;
}

function dialogueTitle(quality: ReturnType<typeof inspectSubtitleText>, hint: string, declaredLanguage?: string) {
  if (quality.variant === "bilingual") {
    const foreign = isKnownNonEnglishForeign(declaredLanguage);
    if (foreign === "ja" || hint === "简日双语" || hint === "繁日双语") {
      return quality.script === "hans" ? "简日双语" : quality.script === "hant" ? "繁日双语" : (hint === "简日双语" || hint === "繁日双语" ? hint : "双语字幕");
    }
    if (foreign === "other") return "双语字幕";
    if (quality.script === "hans") return "简英双语";
    if (quality.script === "hant") return "繁英双语";
    return hint === "简英双语" || hint === "繁英双语" ? hint : "中英双语";
  }
  return quality.variant === "hans" ? "简体中文" : quality.variant === "hant" ? "繁体中文" : "中文";
}

export function prepareLocalSubtitleFile(input: LocalSubtitleWrite) {
  const cleanName = sanitizeSubtitleFileName(input.fileName);
  if (!cleanName) {
    throw new Error(`LOCAL_SUBTITLE_INVALID_NAME: unsupported filename ${input.fileName}`);
  }
  const spec = getSubtitleFormatSpec(cleanName);
  if (!spec) {
    throw new Error(
      `LOCAL_SUBTITLE_UNSUPPORTED_FORMAT: only .srt/.ass/.ssa/.vtt/.sup subtitles are supported (${cleanName})`,
    );
  }
  const normalized = normalizeSubtitlePayload(input.rawBytes, spec, cleanName);
  const parsedMeta = parseSubtitleMetadata(cleanName);
  // A connector may return a perfectly good subtitle named only after the movie.
  // Derive missing metadata from timed dialogue, never from the film's origin.
  const verifyDialogue = input.source === "connector" || input.requireTimedDialogue;
  if (verifyDialogue && spec.ext === "sup") {
    validatePgsTrack(normalized);
  }
  if (spec.isText && (parsedMeta.language === "und" || verifyDialogue)) {
    const quality = inspectSubtitleText(normalized.toString("utf8"), spec.ext);
    if (verifyDialogue && !quality.usable) {
      throw new Error("LOCAL_SUBTITLE_INVALID_CONTENT: no usable timed dialogue");
    }
    if (quality.chinese && (parsedMeta.language === "und" || quality.variant === "bilingual" || parsedMeta.title === "中文")) {
      const nextTitle = dialogueTitle(quality, parsedMeta.title, parsedMeta.language);
      parsedMeta.language = quality.variant === "hans" ? "zh-Hans" : quality.variant === "hant" ? "zh-Hant" : "zh";
      parsedMeta.title = nextTitle;
    }
  }
  const sha256 = createHash("sha256").update(normalized).digest("hex");
  const id = `lsub_${randomBytes(12).toString("hex")}`;
  const seasonSeg = input.mediaType === "movie" ? "movie" : `s${String(input.seasonNumber).padStart(2, "0")}`;
  const storageKey = `${accountDirHash(input.accountId)}/${input.mediaType}_${Math.trunc(input.tmdbId)}/${seasonSeg}/${id}.${spec.ext}`;
  const record: LocalSubtitle = {
    id,
    accountId: input.accountId,
    tmdbId: Math.trunc(input.tmdbId),
    mediaType: input.mediaType,
    seasonNumber: Math.trunc(input.seasonNumber),
    episodeCode: input.episodeCode,
    fileName: cleanName,
    storageKey,
    ext: spec.ext,
    codec: spec.codec,
    language: parsedMeta.language,
    title: parsedMeta.title,
    isForced: parsedMeta.isForced,
    isHearingImpaired: parsedMeta.isHearingImpaired,
    sizeBytes: normalized.byteLength,
    sha256,
    source: input.source,
    ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
    createdAt: input.nowIso ?? new Date().toISOString(),
  };

  return { record, normalized };
}

export async function saveLocalSubtitleFile(input: LocalSubtitleWrite): Promise<{ subtitle: LocalSubtitle; deduplicated: boolean }> {
  if (!input.repository.upsertLocalSubtitle || !input.repository.listLocalSubtitles) {
    throw new Error("LOCAL_SUBTITLE_UNSUPPORTED_REPO: repository does not implement local_subtitles");
  }
  input.signal?.throwIfAborted();
  const { record, normalized } = prepareLocalSubtitleFile(input);
  const { sha256, storageKey } = record;
  const rootDir = input.rootDir ?? resolveLocalSubtitlesRootDir();

  async function ensureFilePresentOnDisk(storageKey: string): Promise<void> {
    const existingPath = resolveLocalSubtitleFilePath(rootDir, storageKey);
    try {
      const info = await stat(existingPath);
      if (info.isFile() && info.size === normalized.byteLength &&
          createHash("sha256").update(await readFile(existingPath)).digest("hex") === sha256) return;
    } catch {
      // Missing on disk (e.g. volume recreated) → self-heal by rewriting atomically.
    }
    const repairTmp = `${existingPath}.${randomBytes(4).toString("hex")}.tmp`;
    await mkdir(path.dirname(existingPath), { recursive: true });
    await writeFile(repairTmp, normalized);
    try {
      input.signal?.throwIfAborted();
      await rename(repairTmp, existingPath);
    } catch (err) {
      await unlink(repairTmp).catch(() => undefined);
      throw err;
    }
  }

  const existingForEp = await input.repository.listLocalSubtitles({
    accountId: input.accountId,
    tmdbId: input.tmdbId,
    mediaType: input.mediaType,
    seasonNumber: input.seasonNumber,
    episodeCode: input.episodeCode,
  });
  input.signal?.throwIfAborted();
  const duplicate = existingForEp.find((row) => row.sha256 === sha256);
  if (duplicate) {
    await ensureFilePresentOnDisk(duplicate.storageKey);
    return { subtitle: duplicate, deduplicated: true };
  }
  if (existingForEp.length >= MAX_LOCAL_SUBTITLES_PER_EPISODE) {
    throw new Error(
      `LOCAL_SUBTITLE_LIMIT_REACHED: ${input.episodeCode} already has ${MAX_LOCAL_SUBTITLES_PER_EPISODE} local subtitles`,
    );
  }

  const destPath = resolveLocalSubtitleFilePath(rootDir, storageKey);
  const tmpPath = `${destPath}.${randomBytes(4).toString("hex")}.tmp`;

  await mkdir(path.dirname(destPath), { recursive: true });
  await writeFile(tmpPath, normalized);
  try {
    await rename(tmpPath, destPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }

  try {
    input.signal?.throwIfAborted();
    const result = await input.repository.upsertLocalSubtitle(record, {
      maxPerEpisode: MAX_LOCAL_SUBTITLES_PER_EPISODE,
    });
    if (result.deduplicated) {
      await unlink(destPath).catch(() => undefined);
      await ensureFilePresentOnDisk(result.subtitle.storageKey);
    }
    return result;
  } catch (err) {
    await unlink(destPath).catch(() => undefined);
    throw err;
  }
}

/** Write already-normalized, authenticated sync bytes without reinterpreting subtitle metadata. */
export async function writeSyncedLocalSubtitleFile(input: {
  rootDir?: string; storageKey: string; sha256: string; bytes: Uint8Array;
}): Promise<void> {
  if (input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_VIRTUAL_EMBY_SUBTITLE_BYTES ||
      createHash("sha256").update(input.bytes).digest("hex") !== input.sha256) {
    throw new Error("Invalid synced subtitle content");
  }
  const pathOnDisk = resolveLocalSubtitleFilePath(input.rootDir ?? resolveLocalSubtitlesRootDir(), input.storageKey);
  const tmp = `${pathOnDisk}.${randomBytes(8).toString("hex")}.tmp`;
  await mkdir(path.dirname(pathOnDisk), { recursive: true });
  try {
    await writeFile(tmp, input.bytes, { flag: "wx" });
    await rename(tmp, pathOnDisk);
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

export async function readLocalSubtitleFile(input: {
  rootDir?: string;
  storageKey: string;
}): Promise<Buffer | null> {
  const rootDir = input.rootDir ?? resolveLocalSubtitlesRootDir();
  const fullPath = resolveLocalSubtitleFilePath(rootDir, input.storageKey);
  try {
    const info = await stat(fullPath);
    if (!info.isFile() || info.size > MAX_VIRTUAL_EMBY_SUBTITLE_BYTES) {
      return null;
    }
    return await readFile(fullPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export async function deleteLocalSubtitleFileAndRecord(input: {
  signal?: AbortSignal | undefined;
  repository: LocalSubtitleStorePort;
  accountId: string;
  id: string;
  rootDir?: string;
}): Promise<LocalSubtitle | null> {
  if (!input.repository.deleteLocalSubtitle) {
    throw new Error("LOCAL_SUBTITLE_UNSUPPORTED_REPO: repository does not implement deleteLocalSubtitle");
  }
  const existing = input.repository.getLocalSubtitleById
    ? await input.repository.getLocalSubtitleById({
        accountId: input.accountId,
        id: input.id,
      })
    : null;
  if (input.repository.getLocalSubtitleById && !existing) {
    return null;
  }

  const rootDir = input.rootDir ?? resolveLocalSubtitlesRootDir();
  // Two-phase deletion on the same filesystem:
  // 1. Stage file aside via atomic rename (verifies disk permissions before DB delete, without destroying bytes).
  // 2. Delete DB row — if DB delete fails, rename restores the file so the row remains readable.
  // 3. Unlink the staged file once DB deletion commits.
  let stagedOriginalPath: string | null = null;
  let stagedTrashPath: string | null = null;
  if (existing) {
    let fullPath: string | null = null;
    try {
      fullPath = resolveLocalSubtitleFilePath(rootDir, existing.storageKey);
    } catch {
      fullPath = null;
    }
    if (fullPath) {
      input.signal?.throwIfAborted();
      const candidateTrash = `${fullPath}.${randomBytes(4).toString("hex")}.del`;
      try {
        await rename(fullPath, candidateTrash);
        stagedOriginalPath = fullPath;
        stagedTrashPath = candidateTrash;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
      }
    }
  }

  let deleted: LocalSubtitle | null;
  try {
    input.signal?.throwIfAborted();
    deleted = await input.repository.deleteLocalSubtitle({
      accountId: input.accountId,
      id: input.id,
    });
  } catch (err) {
    if (stagedOriginalPath && stagedTrashPath) {
      await rename(stagedTrashPath, stagedOriginalPath).catch(() => undefined);
    }
    throw err;
  }

  if (stagedTrashPath) {
    await unlink(stagedTrashPath).catch(() => undefined);
  }
  if (!deleted) return null;

  if (!existing || deleted.storageKey !== existing.storageKey) {
    try {
      const fullPath = resolveLocalSubtitleFilePath(rootDir, deleted.storageKey);
      await unlink(fullPath).catch((err) => {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      });
    } catch {
      // Fallback cleanup when repo did not implement getLocalSubtitleById or key rotated.
    }
  }
  return deleted;
}

// ── High-Level Ingestion (assrt packages + manual uploads) ───────────────────

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

function isZipFilename(name: string): boolean {
  return /\.zip$/i.test(name.trim());
}

function isLikelyExpiredDownloadError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /HTTP (?:401|403|404|410)\b/i.test(msg);
}

export interface SubtitlePackageVersion {
  id: string;
  fileName: string;
  language: string;
  episodeCode: string;
  format: string;
}

type PackageFile = AssrtSubtitleFile & { data?: Buffer };

type SubtitlePackageInput = {
  saveFile?: typeof saveLocalSubtitleFile;
  repository: LocalSubtitleStorePort;
  accountId: string;
  tmdbId: number;
  mediaType: MediaType;
  candidateId: number;
  files: readonly AssrtSubtitleFile[];
  refreshFiles?: () => Promise<AssrtSubtitleFile[]>;
  source?: LocalSubtitleSource;
  sourceRef?: string;
  allowedSeasons?: readonly number[];
  defaultSeasonNumber?: number;
  targetSeasonNumber?: number;
  targetEpisodeCode?: string;
  /** Auto-match a specific episode by filename, including inside archives; never relabel files. */
  matchEpisodeCode?: string;
  matchEpisodeCodes?: readonly string[];
  rootDir?: string;
  fetchBinary?: SubtitleBinaryFetcher;
  signal?: AbortSignal | undefined;
  preferredLanguage?: string | undefined;
  release?: string | undefined;
  version?: string | undefined;
  /** Interactive imports always choose one. Season jobs may cover multiple
   * episodes, but still choose a single translation for each distinct episode. */
  singleSelection?: boolean;
  publishedName?: (fileName: string) => string;
};

function versionOf(file: PackageFile, cleanName: string, episodeCode: string,
  input: Pick<SubtitlePackageInput, "source" | "preferredLanguage" | "release"> & { candidateId?: number },
  candidateIndex?: number) {
  const meta = parseSubtitleMetadata(cleanName);
  const format = getSubtitleFormatSpec(cleanName)!;
  let language = subtitleLanguageLabel(meta.language, meta.title + " " + cleanName) || meta.title;
  const identity = createHash("sha256").update(JSON.stringify([input.source ?? "assrt", input.candidateId, episodeCode, file.filename]));
  const bytes = file.data ?? (file.inlineText === undefined ? undefined : Buffer.from(file.inlineText));
  let usable = true;
  if (bytes) {
    identity.update(bytes);
    // The archive has already been bounded and inflated. Look at timed
    // dialogue without writing any unselected file or requesting more URLs.
    if (format.isText) {
      try {
        const quality = inspectSubtitleText(decodeSubtitleBytes(bytes, cleanName), format.ext);
        usable = quality.usable;
        if (quality.chinese) language = dialogueTitle(quality, language, meta.language);
      } catch { usable = false; }
    }
  } else {
    let urlPathDigest = "";
    if (file.url) {
      try {
        const parsed = new URL(file.url);
        urlPathDigest = createHash("sha256").update(parsed.pathname).digest("hex");
      } catch {
        urlPathDigest = createHash("sha256").update(file.url).digest("hex");
      }
    }
    identity.update(JSON.stringify([candidateIndex ?? -1, urlPathDigest]));
  }
  const score = subtitleLanguageScore(language, input.preferredLanguage) + subtitleMatch(cleanName, input.release).score
    - (meta.isForced ? 100 : 0) - (meta.isHearingImpaired ? 3 : 0) - (format.isText ? 0 : 12);
  const version = { id: identity.digest("hex"), fileName: cleanName, episodeCode, language, format: format.ext };
  return { version, score, usable };
}

export type InspectedPackage = {
  status: "inspected";
  versions: SubtitlePackageVersion[];
  rateLimited?: boolean;
  error?: string;
};
export function ingestAssrtSubtitlePackage(input: SubtitlePackageInput & { inspectOnly: true }): Promise<InspectedPackage>;
export function ingestAssrtSubtitlePackage(input: SubtitlePackageInput): Promise<LocalSubtitleLandResult>;
export async function ingestAssrtSubtitlePackage(input: SubtitlePackageInput & { inspectOnly?: boolean }):
  Promise<LocalSubtitleLandResult | InspectedPackage> {
  const effectiveSource: LocalSubtitleSource = input.source ?? "assrt";
  const effectiveSourceRef = input.sourceRef ?? `${effectiveSource}:${input.candidateId}`;
  const fetcher: SubtitleBinaryFetcher =
    input.fetchBinary ??
    ((url, opts) =>
      downloadExternalSubtitleBytes(url, {
        ...opts,
        ...(input.signal ? { signal: input.signal } : {}),
        source: effectiveSource,
      }));

  const directEntries = input.files.filter((file) => {
    const clean = sanitizeSubtitleFileName(file.filename);
    return clean !== null && getSubtitleFormatSpec(clean) !== null &&
      (file.inlineText !== undefined || (effectiveSource !== "connector" && !!file.url));
  });
  const zipEntries = input.files.filter((file) => effectiveSource !== "connector" && file.inlineText === undefined && isZipFilename(file.filename));

  let entries: readonly PackageFile[] = directEntries;
  if (!entries.length && zipEntries.length) {
    let extracted: ExtractedSubtitleEntry[];
    try {
      let zipBytes: Buffer;
      const primaryEntry = zipEntries[0]!;
      try {
        zipBytes = await fetcher(primaryEntry.url, {
          maxBytes: MAX_SUBTITLE_ARCHIVE_BYTES,
          timeoutMs: SUBTITLE_DOWNLOAD_TIMEOUT_MS,
        });
      } catch (firstErr) {
        if (input.refreshFiles && isLikelyExpiredDownloadError(firstErr)) {
          const refreshed = await input.refreshFiles().catch(() => []);
          const freshZip = refreshed.find(
            (f) => f.url && f.url !== primaryEntry.url && /\.zip$/i.test(f.filename || ""),
          ) ?? refreshed.find((f) => f.url && f.url !== primaryEntry.url);
          if (freshZip?.url) {
            zipBytes = await fetcher(freshZip.url, {
              maxBytes: MAX_SUBTITLE_ARCHIVE_BYTES,
              timeoutMs: SUBTITLE_DOWNLOAD_TIMEOUT_MS,
            });
          } else {
            throw firstErr;
          }
        } else {
          throw firstErr;
        }
      }
      // If a provider gave an extensionless signed URL that defaulted to `.zip`
      // but actually served a single subtitle text file, sniff and ingest directly.
      const isZipMagic =
        zipBytes.length >= 4 &&
        zipBytes[0] === 0x50 &&
        zipBytes[1] === 0x4b &&
        (zipBytes[2] === 0x03 || zipBytes[2] === 0x05 || zipBytes[2] === 0x07);
      if (isZipMagic) {
        extracted = extractSubtitlesFromZip(zipBytes);
      } else {
        const preview = zipBytes.subarray(0, Math.min(zipBytes.length, 4096)).toString("utf8");
        let sniffedExt: string | null = null;
        if (/^\uFEFF?\s*WEBVTT\b/i.test(preview)) {
          sniffedExt = "vtt";
        } else if (/\[Script Info\]|\[V4\+? Styles\]/i.test(preview)) {
          sniffedExt = "ass";
        } else if (/\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}/.test(preview)) {
          sniffedExt = "srt";
        }
        if (sniffedExt) {
          const base = (primaryEntry.filename || `sub-${input.candidateId}`).replace(/\.zip$/i, "");
          const fileName = `${base}.${sniffedExt}`;
          extracted = [{ fileName, archivePath: fileName, data: zipBytes }];
        } else {
          extracted = extractSubtitlesFromZip(zipBytes);
        }
      }
    } catch (err) {
      if (isAbortError(err, input.signal)) throw err;
      const rateLimited = isSubtitleRateLimitError(err);
      if (input.inspectOnly) {
        return rateLimited
          ? {
              status: "inspected",
              versions: [],
              rateLimited: true,
              error: describeSubtitleDownloadError(err, effectiveSource),
            }
          : { status: "inspected", versions: [] };
      }
      return {
        status: "failed",
        landedCount: 0,
        deduplicatedCount: 0,
        skippedCount: 0,
        landedFilenames: [],
        episodes: [],
        savedSubtitles: [],
        error: rateLimited
          ? describeSubtitleDownloadError(err, effectiveSource)
          : `字幕压缩包下载或解压失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    entries = extracted.map(entry => ({ filename: entry.archivePath, url: "", data: entry.data }));
  }
  const entryIndex = new Map<PackageFile, number>(entries.map((item, idx) => [item, idx]));
  const isZipSource = entries !== directEntries;
  const partitionedAll = partitionAutoSubtitleTargets({
    ...input, entries: (isZipSource ? entries.slice(0, MAX_ZIP_SUBTITLE_FILES) : entries).flatMap(item => {
      const cleanName = sanitizeSubtitleFileName(item.filename);
      return cleanName ? [{ item, cleanName, matchName: item.filename }] : [];
    }),
  });
  const overflowCount = isZipSource
    ? Math.max(0, entries.length - MAX_ZIP_SUBTITLE_FILES)
    : Math.max(0, partitionedAll.accepted.length - MAX_ZIP_SUBTITLE_FILES);
  const acceptedLimited = isZipSource
    ? partitionedAll.accepted
    : partitionedAll.accepted.slice(0, MAX_ZIP_SUBTITLE_FILES);
  const partitioned = { ...partitionedAll, accepted: acceptedLimited };
  const ranked = partitioned.accepted.map(({ item: file, cleanName, target }) => ({
    file, cleanName, target, ...versionOf(file, cleanName, target.episodeCode, input, entryIndex.get(file)),
  })).filter(row => row.usable).sort((a, b) => b.score - a.score);
  if (input.inspectOnly) {
    return { status: "inspected", versions: ranked.map(row => row.version) };
  }
  input.signal?.throwIfAborted();
  const explicitVersion = Boolean(input.version);
  const selected = new Set<string>();
  const capped = ranked.filter(({ version, target }) => {
    if (input.version && version.id !== input.version) return false;
    if (((input.singleSelection || input.version) && selected.size > 0) || selected.has(target.episodeCode)) return false;
    selected.add(target.episodeCode);
    return true;
  });
  if (!capped.length) {
    return {
      status: "failed", landedCount: 0, deduplicatedCount: 0, skippedCount: entries.length,
      landedFilenames: [], episodes: [], savedSubtitles: [],
      ...(partitioned.ambiguous.length ? { ambiguous: partitioned.ambiguous } : {}),
      ...(partitioned.unmatched.length ? { unmatched: partitioned.unmatched } : {}),
      error: input.version ? "所选版本已经变化，请重新查看版本。" :
        partitioned.accepted.length ? "LOCAL_SUBTITLE_INVALID_CONTENT: no usable timed dialogue" :
        "该字幕包内没有匹配当前作品或剧集的字幕文件。",
    };
  }
  partitioned.skippedCount += partitioned.accepted.length - ranked.length + overflowCount;
  // Coalesced single-shot URL refresh if signed assrt URLs expire mid-package.
  // Ambiguous duplicate filenames map to "" so retry never substitutes another file's URL.
  let refreshPromise: Promise<Map<string, string>> | null = null;
  const refreshUrlMap = (): Promise<Map<string, string>> => {
    if (!refreshPromise) {
      refreshPromise = (async () => {
        const map = new Map<string, string>();
        if (!input.refreshFiles) return map;
        try {
          const fresh = await input.refreshFiles();
          for (const f of fresh) {
            if (f.filename && f.url) {
              map.set(f.filename, map.has(f.filename) ? "" : f.url);
            }
          }
        } catch {
          // Best-effort refresh only.
        }
        return map;
      })();
    }
    return refreshPromise;
  };

  // Stream the selected files to disk inside the bounded worker pool and reserve
  // budget upfront so concurrent downloads can never exceed the 64 MiB cumulative package cap.
  let committedBytes = 0;
  let reservedBytes = 0;
  const candidatesByEpisode = new Map<string, typeof ranked>();
  if (!explicitVersion) {
    for (const row of ranked) {
      const list = candidatesByEpisode.get(row.target.episodeCode);
      if (list) list.push(row);
      else candidatesByEpisode.set(row.target.episodeCode, [row]);
    }
  }
  let extraSkippedFromRanking = 0;
  const attemptOne = async ({ file, cleanName, target }: typeof ranked[number]) => {
    const availableBudget = MAX_ZIP_TOTAL_EXTRACTED_BYTES - committedBytes - reservedBytes;
    if (availableBudget <= 0) {
      return { kind: "budget" as const, error: "字幕包累计体积超过 64 MB 限制" };
    }
    const perFileCap = Math.min(MAX_VIRTUAL_EMBY_SUBTITLE_BYTES, availableBudget);
    reservedBytes += perFileCap;

    let data: Buffer;
    try {
      input.signal?.throwIfAborted();
      if (file.data) {
        if (file.data.byteLength > perFileCap) return { kind: "budget" as const, error: "字幕文件超过体积限制" };
        data = file.data;
      } else if (file.inlineText !== undefined) {
        if (Buffer.byteLength(file.inlineText) > perFileCap) {
          return { kind: "budget" as const, error: "字幕文件超过体积限制" };
        }
        data = Buffer.from(file.inlineText, "utf8");
      } else {
        // Reuse refreshed URLs for queued files once a refresh has been triggered.
        const initialRefreshedUrl = refreshPromise ? (await refreshPromise).get(file.filename) : undefined;
        const attemptUrl = initialRefreshedUrl || file.url;
        const options = { maxBytes: perFileCap, timeoutMs: SUBTITLE_DOWNLOAD_TIMEOUT_MS };
        try {
          data = await fetcher(attemptUrl, options);
        } catch (firstErr) {
          if (initialRefreshedUrl || !input.refreshFiles || !isLikelyExpiredDownloadError(firstErr)) throw firstErr;
          const freshUrl = (await refreshUrlMap()).get(file.filename);
          if (!freshUrl || freshUrl === attemptUrl) throw firstErr;
          data = await fetcher(freshUrl, options);
        }
      }
    } catch (error) {
      if (isAbortError(error, input.signal)) throw error;
      return { kind: "download_error" as const, error: error instanceof Error ? error.message : String(error) };
    } finally {
      reservedBytes -= perFileCap;
    }

    if (committedBytes + data.byteLength > MAX_ZIP_TOTAL_EXTRACTED_BYTES) {
      return { kind: "budget" as const, error: "字幕包累计体积超过 64 MB 限制" };
    }
    committedBytes += data.byteLength;

    try {
      input.signal?.throwIfAborted();
      const saved = await (input.saveFile ?? saveLocalSubtitleFile)({
        signal: input.signal,
        repository: input.repository,
        ...(input.rootDir !== undefined ? { rootDir: input.rootDir } : {}),
        accountId: input.accountId,
        tmdbId: input.tmdbId,
        mediaType: input.mediaType,
        seasonNumber: target.seasonNumber,
        episodeCode: target.episodeCode,
        fileName: input.publishedName?.(cleanName) ?? cleanName,
        rawBytes: data,
        source: effectiveSource,
        requireTimedDialogue: true,
        sourceRef: effectiveSourceRef,
      });
      return { kind: "saved" as const, saved };
    } catch (err) {
      if (isAbortError(err, input.signal)) throw err;
      return {
        kind: "persist_error" as const,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };
  const concurrency = effectiveSource === "assrt" ? 1 : DOWNLOAD_CONCURRENCY;
  let rateLimitAbortedError: string | undefined;
  const outcomes = await mapWithConcurrency(capped, concurrency, async (primary) => {
    if (rateLimitAbortedError !== undefined) {
      return { kind: "download_error" as const, error: rateLimitAbortedError };
    }
    const queue = explicitVersion
      ? [primary]
      : (candidatesByEpisode.get(primary.target.episodeCode) ?? [primary]).slice(0, 3);
    let lastOutcome = await attemptOne(primary);
    if (lastOutcome.kind === "download_error" && isSubtitleRateLimitError(lastOutcome.error)) {
      rateLimitAbortedError = describeSubtitleDownloadError(lastOutcome.error, effectiveSource);
      return { kind: "download_error" as const, error: rateLimitAbortedError };
    }
    if (lastOutcome.kind === "saved" || explicitVersion) return lastOutcome;
    for (let i = 1; i < queue.length; i += 1) {
      if (rateLimitAbortedError !== undefined) break;
      const next = queue[i]!;
      const retryable = lastOutcome.kind === "download_error" ||
        (lastOutcome.kind === "persist_error" && /LOCAL_SUBTITLE_INVALID_CONTENT|no usable timed dialogue/i.test(lastOutcome.error));
      if (!retryable) break;
      lastOutcome = await attemptOne(next);
      if (lastOutcome.kind === "download_error" && isSubtitleRateLimitError(lastOutcome.error)) {
        rateLimitAbortedError = describeSubtitleDownloadError(lastOutcome.error, effectiveSource);
        return { kind: "download_error" as const, error: rateLimitAbortedError };
      }
      if (lastOutcome.kind === "saved") return lastOutcome;
    }
    return lastOutcome;
  });
  extraSkippedFromRanking = Math.max(0, ranked.length - capped.length);
  partitioned.skippedCount += extraSkippedFromRanking;

  const savedSubtitles: LocalSubtitle[] = [];
  const landedFilenames: string[] = [];
  const episodeSet = new Set<string>();
  let deduplicatedCount = 0;
  let skippedCount = partitioned.skippedCount;
  let failedFileCount = 0;
  let lastError: string | undefined;

  for (const outcome of outcomes) {
    if (outcome.kind === "saved") {
      savedSubtitles.push(outcome.saved.subtitle);
      landedFilenames.push(outcome.saved.subtitle.fileName);
      episodeSet.add(outcome.saved.subtitle.episodeCode);
      if (outcome.saved.deduplicated) deduplicatedCount += 1;
    } else {
      skippedCount += 1;
      failedFileCount += 1;
      lastError = outcome.error;
    }
  }
  if (lastError && isSubtitleRateLimitError(lastError)) {
    lastError = describeSubtitleDownloadError(lastError, effectiveSource);
  }

  const succeeded = savedSubtitles.length > 0;
  const warning =
    succeeded && failedFileCount > 0
      ? `部分字幕文件下载或保存失败（${failedFileCount} 个）：${lastError ?? "请重试或手动补传"}`
      : undefined;
  return {
    status: succeeded ? "succeeded" : "failed",
    ...(partitioned.ambiguous.length > 0 ? { ambiguous: partitioned.ambiguous } : {}),
    ...(partitioned.unmatched.length > 0 ? { unmatched: partitioned.unmatched } : {}),
    landedCount: savedSubtitles.length,
    deduplicatedCount,
    skippedCount,
    landedFilenames,
    episodes: [...episodeSet].sort(),
    savedSubtitles,
    ...(warning ? { warning } : {}),
    ...(!succeeded ? { error: lastError ?? "未能保存任何匹配的字幕文件。" } : {}),
  };
}

/**
 * Ingest a user-uploaded subtitle file (`.srt`/`.ass`/`.ssa`/`.vtt`/`.sup`) OR a
 * `.zip` bundle of subtitles directly into local persistent storage.
 */
export async function ingestUploadedSubtitlePayload(input: {
  signal?: AbortSignal | undefined;
  saveFile?: typeof saveLocalSubtitleFile;
  repository: LocalSubtitleStorePort;
  accountId: string;
  tmdbId: number;
  mediaType: MediaType;
  fileName: string;
  data: Buffer;
  matchEpisodeCodes?: readonly string[];
  allowedSeasons?: readonly number[];
  defaultSeasonNumber?: number;
  targetSeasonNumber?: number;
  targetEpisodeCode?: string;
  rootDir?: string;
  requireTimedDialogue?: boolean;
}): Promise<LocalSubtitleLandResult> {
  const payloads: Array<{ fileName: string; matchName?: string; data: Buffer }> = [];
  if (isZipFilename(input.fileName)) {
    const extracted = extractSubtitlesFromZip(input.data);
    for (const entry of extracted) {
      payloads.push({ fileName: entry.fileName, matchName: entry.archivePath, data: entry.data });
    }
    if (payloads.length === 0) {
      return {
        status: "failed",
        landedCount: 0,
        deduplicatedCount: 0,
        skippedCount: 0,
        landedFilenames: [],
        episodes: [],
        savedSubtitles: [],
        error: "ZIP 压缩包内未找到有效的字幕文件（支持 .srt/.ass/.ssa/.vtt/.sup）。",
      };
    }
  } else {
    const clean = sanitizeSubtitleFileName(input.fileName);
    if (!clean || !getSubtitleFormatSpec(clean)) {
      return {
        status: "failed",
        landedCount: 0,
        deduplicatedCount: 0,
        skippedCount: 1,
        landedFilenames: [],
        episodes: [],
        savedSubtitles: [],
        error: "不支持的字幕格式（支持 .srt / .ass / .ssa / .vtt / .sup 或 .zip 字幕包）。",
      };
    }
    payloads.push({ fileName: clean, data: input.data });
  }

  return persistSubtitlePayloads({
    signal: input.signal,
    ...(input.saveFile ? { saveFile: input.saveFile } : {}),
    ...(input.matchEpisodeCodes ? { matchEpisodeCodes: input.matchEpisodeCodes } : {}),
    repository: input.repository,
    accountId: input.accountId,
    tmdbId: input.tmdbId,
    mediaType: input.mediaType,
    payloads,
    source: "upload",
    ...(input.allowedSeasons !== undefined ? { allowedSeasons: input.allowedSeasons } : {}),
    ...(input.defaultSeasonNumber !== undefined ? { defaultSeasonNumber: input.defaultSeasonNumber } : {}),
    ...(input.targetSeasonNumber !== undefined ? { targetSeasonNumber: input.targetSeasonNumber } : {}),
    ...(input.targetEpisodeCode !== undefined ? { targetEpisodeCode: input.targetEpisodeCode } : {}),
    ...(input.rootDir !== undefined ? { rootDir: input.rootDir } : {}),
    ...(input.requireTimedDialogue !== undefined ? { requireTimedDialogue: input.requireTimedDialogue } : {}),
  });
}

async function persistSubtitlePayloads(input: {
  signal?: AbortSignal | undefined;
  saveFile?: typeof saveLocalSubtitleFile;
  repository: LocalSubtitleStorePort;
  accountId: string;
  tmdbId: number;
  mediaType: MediaType;
  payloads: ReadonlyArray<{ fileName: string; matchName?: string; data: Buffer }>;
  source: LocalSubtitleSource;
  sourceRef?: string;
  allowedSeasons?: readonly number[];
  defaultSeasonNumber?: number;
  targetSeasonNumber?: number;
  targetEpisodeCode?: string;
  rootDir?: string;
  matchEpisodeCode?: string;
  matchEpisodeCodes?: readonly string[];
  fallbackError?: string;
  requireTimedDialogue?: boolean;
}): Promise<LocalSubtitleLandResult> {
  const savedSubtitles: LocalSubtitle[] = [];
  const landedFilenames: string[] = [];
  const episodeSet = new Set<string>();
  let deduplicatedCount = 0;
  let skippedCount = 0;
  let lastError = input.fallbackError;

  const validPayloads: Array<{
    item: { fileName: string; matchName?: string; data: Buffer };
    cleanName: string;
    matchName: string;
  }> = [];
  for (const item of input.payloads) {
    const clean = sanitizeSubtitleFileName(item.fileName);
    if (!clean) {
      skippedCount += 1;
      continue;
    }
    validPayloads.push({ item, cleanName: clean, matchName: item.matchName ?? clean });
  }

  const partitioned = partitionAutoSubtitleTargets({
    entries: validPayloads,
    mediaType: input.mediaType,
    ...(input.matchEpisodeCode ? { matchEpisodeCode: input.matchEpisodeCode } : {}),
    ...(input.matchEpisodeCodes ? { matchEpisodeCodes: input.matchEpisodeCodes } : {}),
    ...(input.targetSeasonNumber !== undefined ? { targetSeasonNumber: input.targetSeasonNumber } : {}),
    ...(input.targetEpisodeCode !== undefined ? { targetEpisodeCode: input.targetEpisodeCode } : {}),
    ...(input.allowedSeasons !== undefined ? { allowedSeasons: input.allowedSeasons } : {}),
    ...(input.defaultSeasonNumber !== undefined ? { defaultSeasonNumber: input.defaultSeasonNumber } : {}),
  });
  skippedCount += partitioned.skippedCount;

  // An uploaded season may contain several translations of every episode.
  // Choose the best within each bucket before calling the persistence port.
  const selected = new Map<string, { score: number; row: typeof partitioned.accepted[number] }>();
  for (const row of partitioned.accepted) {
    const { item, cleanName, target } = row;
    const { score, usable } = versionOf({ filename: item.matchName ?? cleanName, data: item.data, url: "" }, cleanName,
      target.episodeCode, input);
    if (!usable && (input.requireTimedDialogue ?? true)) {
      skippedCount++;
      lastError = "LOCAL_SUBTITLE_INVALID_CONTENT: no usable timed dialogue";
      continue;
    }
    const prev = selected.get(target.episodeCode);
    if (!prev) {
      selected.set(target.episodeCode, { score, row });
    } else if (score > prev.score) {
      skippedCount++;
      selected.set(target.episodeCode, { score, row });
    } else {
      skippedCount++;
    }
  }
  for (const { row: { item, cleanName, target } } of selected.values()) {
    input.signal?.throwIfAborted();
    try {
      const saved = await (input.saveFile ?? saveLocalSubtitleFile)({
        signal: input.signal,
        repository: input.repository,
        ...(input.rootDir !== undefined ? { rootDir: input.rootDir } : {}),
        accountId: input.accountId,
        tmdbId: input.tmdbId,
        mediaType: input.mediaType,
        seasonNumber: target.seasonNumber,
        episodeCode: target.episodeCode,
        fileName: cleanName,
        rawBytes: item.data,
        requireTimedDialogue: input.requireTimedDialogue ?? true,
        source: input.source,
        ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
      });
      savedSubtitles.push(saved.subtitle);
      landedFilenames.push(saved.subtitle.fileName);
      episodeSet.add(saved.subtitle.episodeCode);
      if (saved.deduplicated) deduplicatedCount += 1;
    } catch (err) {
      if (isAbortError(err, input.signal)) throw err;
      skippedCount += 1;
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  const succeeded = savedSubtitles.length > 0;
  return {
    status: succeeded ? "succeeded" : "failed",
    ...(partitioned.ambiguous.length > 0 ? { ambiguous: partitioned.ambiguous } : {}),
    ...(partitioned.unmatched.length > 0 ? { unmatched: partitioned.unmatched } : {}),
    landedCount: savedSubtitles.length,
    deduplicatedCount,
    skippedCount,
    landedFilenames,
    episodes: [...episodeSet].sort(),
    savedSubtitles,
    ...(!succeeded ? { error: lastError ?? "未能保存任何匹配的字幕文件。" } : {}),
  };
}

/** Build the acquisition-agent subtitle landing port backed by local persistent volume + DB. */
export function createLocalSubtitleLandingPort(input: {
  repository: LocalSubtitleStorePort;
  accountId: string;
  tmdbId: number;
  mediaType: MediaType;
  allowedSeasons?: readonly number[];
  defaultSeasonNumber?: number;
  rootDir?: string;
  fetchBinary?: SubtitleBinaryFetcher;
}): LocalSubtitleLandingPort {
  async function inspectRows(rows: LocalSubtitle[], episodeCodes: readonly string[], preferredLanguage?: string): Promise<LocalSubtitleEvidence[]> {
    const wanted = new Set(episodeCodes);
    // Settings language values, matched against stored ISO metadata. Free-form
    // requests are interpreted by the acquisition agent, never parsed here.
    const languages = preferredLanguage === "English" ? ["eng", "en"]
      : preferredLanguage === "日本語" ? ["jpn", "ja"]
        : preferredLanguage === "한국어" ? ["kor", "ko"] : undefined;
    const available: LocalSubtitleEvidence[] = [];
    for (const row of rows) {
      // Match the exact episode scope used by playback, including season.
      const code = row.episodeCode;
      if (!wanted.has(code) || row.isForced || row.ext === "sup") continue;
      if (input.mediaType === "movie" ? row.seasonNumber !== 0
        : !code.startsWith(`S${String(row.seasonNumber).padStart(2, "0")}E`)) continue;
      if (!(languages ?? ["chi", "zho", "zh", "zh-hans", "zh-hant", "und"]).includes(row.language.toLowerCase())) continue;
      try {
        const data = await readLocalSubtitleFile({
          storageKey: row.storageKey, ...(input.rootDir ? { rootDir: input.rootDir } : {}),
        });
        if (!data || createHash("sha256").update(data).digest("hex") !== row.sha256) continue;
        const quality = inspectSubtitleText(data.toString("utf8"), row.ext);
        if (!quality.usable || (!languages && !quality.chinese)) continue;
        available.push({
          episodeCode: code, fileName: row.fileName, endSeconds: quality.endSeconds, variant: quality.variant,
          ...(row.sourceRef ? { sourceRef: row.sourceRef } : {}),
        });
      } catch {
        // A stale row or an unreadable file cannot prove coverage for this episode.
      }
    }
    return available;
  }

  return {
    async inspectAvailable(episodeCodes, preferredLanguage) {
      if (!input.repository.listLocalSubtitles || !episodeCodes.length) return [];
      return inspectRows(await input.repository.listLocalSubtitles({
        accountId: input.accountId, tmdbId: input.tmdbId, mediaType: input.mediaType,
      }), episodeCodes, preferredLanguage);
    },
    async landAssrtFiles({ candidateId, files, refreshFiles, source, sourceRef, matchEpisodeCodes, preferredLanguage, defaultSeasonNumber }) {
      const season = input.defaultSeasonNumber ?? defaultSeasonNumber;
      const result = await ingestAssrtSubtitlePackage({
        repository: input.repository,
        accountId: input.accountId,
        tmdbId: input.tmdbId,
        mediaType: input.mediaType,
        candidateId,
        files,
        preferredLanguage,
        ...(refreshFiles ? { refreshFiles } : {}),
        ...(source ? { source } : {}),
        ...(sourceRef ? { sourceRef } : {}),
        ...(matchEpisodeCodes ? { matchEpisodeCodes } : {}),
        ...(input.allowedSeasons !== undefined ? { allowedSeasons: input.allowedSeasons } : {}),
        ...(season !== undefined ? { defaultSeasonNumber: season } : {}),
        ...(input.rootDir !== undefined ? { rootDir: input.rootDir } : {}),
        ...(input.fetchBinary !== undefined ? { fetchBinary: input.fetchBinary } : {}),
      });
      if (!matchEpisodeCodes || result.status === "failed") return result;
      // A valid archive may contain only signs, foreign tracks, or unusable dialogue.
      // Count coverage only for verified, in-scope dialogue.
      const available = await inspectRows(result.savedSubtitles, matchEpisodeCodes, preferredLanguage);
      const episodes = [...new Set(available.map(row => row.episodeCode))];
      return {
        ...result, episodes,
        ...(episodes.length ? {} : { status: "failed" as const, error: "字幕包没有符合语言偏好的可用对白。" }),
      };
    },
  };
}
