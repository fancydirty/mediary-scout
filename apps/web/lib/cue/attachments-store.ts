import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  detectImageContentType,
  getSubtitleFormatSpec,
  normalizeSubtitlePayload,
  parseSubtitleMetadata,
  sanitizeSubtitleFileName,
} from "@media-track/workflow";
import {
  MUSE_ATTACHMENT_ID_RE,
  MUSE_ATTACHMENT_MAX_BYTES,
  extractLowerExtension,
  isMuseImageMediaType,
  isMuseSubtitleExt,
  subtitleCanonicalMediaType,
  type MuseAttachmentDescriptor,
  type MuseImageMediaType,
  type MuseImageObservation,
  type MuseSubtitleExt,
} from "./attachments-shared";

const DEFAULT_PRUNE_MAX_AGE_DAYS = 30;
const DEFAULT_PRUNE_MAX_FILES = 200;
const DEFAULT_PRUNE_MAX_TOTAL_BYTES = 300 * 1024 * 1024;
const STALE_TMP_MS = 10 * 60 * 1000;

interface StoredMuseAttachmentSidecar {
  v: 1;
  accountId: string;
  createdAt: string;
  descriptor: MuseAttachmentDescriptor;
  observation?: MuseImageObservation | undefined;
}

export interface MuseAttachmentFsHooks {
  writeSidecarFile?: (tmpPath: string, jsonText: string) => Promise<void>;
  renameSidecarFile?: (tmpPath: string, targetPath: string) => Promise<void>;
}

export function resolveMuseAttachmentsRootDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicitDataDir = env.MEDIA_TRACK_DATA_DIR?.trim();
  if (explicitDataDir) {
    return path.resolve(/*turbopackIgnore: true*/ explicitDataDir, "muse-attachments");
  }
  const sqlitePath = env.MEDIA_TRACK_SQLITE_PATH?.trim();
  if (sqlitePath) {
    return path.resolve(
      /*turbopackIgnore: true*/ path.dirname(path.resolve(/*turbopackIgnore: true*/ sqlitePath)),
      "muse-attachments",
    );
  }
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), ".mediary-data", "muse-attachments");
}

function accountBucketHash(accountId: string): string {
  return createHash("sha256").update(accountId, "utf8").digest("hex").slice(0, 16);
}

function isValidAccountId(accountId: string): boolean {
  const trimmed = accountId.trim();
  return Boolean(trimmed && trimmed !== "acct_unauthenticated");
}

function resolveAccountBucketDir(rootDir: string, accountId: string): string {
  if (!isValidAccountId(accountId)) {
    throw new Error("MUSE_ATTACHMENT_INVALID_ACCOUNT: invalid accountId");
  }
  const rootAbs = path.resolve(/*turbopackIgnore: true*/ rootDir);
  const bucket = accountBucketHash(accountId.trim());
  const resolved = path.resolve(/*turbopackIgnore: true*/ rootAbs, bucket);
  const prefix = rootAbs.endsWith(path.sep) ? rootAbs : `${rootAbs}${path.sep}`;
  if (!resolved.startsWith(prefix)) {
    throw new Error("MUSE_ATTACHMENT_INVALID_PATH: account bucket escaped root");
  }
  return resolved;
}

function resolveAttachmentPairPaths(
  rootDir: string,
  accountId: string,
  id: string,
): { bucketDir: string; binPath: string; jsonPath: string } | null {
  if (!isValidAccountId(accountId) || !MUSE_ATTACHMENT_ID_RE.test(id)) {
    return null;
  }
  const bucketDir = resolveAccountBucketDir(rootDir, accountId);
  const prefix = bucketDir.endsWith(path.sep) ? bucketDir : `${bucketDir}${path.sep}`;
  const binPath = path.resolve(/*turbopackIgnore: true*/ bucketDir, `${id}.bin`);
  const jsonPath = path.resolve(/*turbopackIgnore: true*/ bucketDir, `${id}.json`);
  if (!binPath.startsWith(prefix) || !jsonPath.startsWith(prefix)) {
    return null;
  }
  return { bucketDir, binPath, jsonPath };
}

function defaultImageExt(mediaType: MuseImageMediaType): string {
  if (mediaType === "image/png") return "png";
  if (mediaType === "image/webp") return "webp";
  return "jpg";
}

function countSubtitleCues(utf8Text: string, format: MuseSubtitleExt): number {
  if (format === "ass" || format === "ssa") {
    const matches = utf8Text.match(/^\s*Dialogue\s*:/gim);
    return matches ? matches.length : 0;
  }
  const matches = utf8Text.match(
    /(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}\s*-->\s*(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}/g,
  );
  return matches ? matches.length : 0;
}

function parseSidecar(
  raw: string,
  expectedAccountId: string,
  expectedId: string,
): StoredMuseAttachmentSidecar | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Partial<StoredMuseAttachmentSidecar>;
    if (rec.accountId !== expectedAccountId) return null;
    if (!rec.descriptor || typeof rec.descriptor !== "object") return null;
    if (rec.descriptor.id !== expectedId) return null;
    const canonicalUrl = `/api/cue/attachments/${expectedId}` as const;
    const legacyUrl = `/api/muse/attachments/${expectedId}` as const;
    if (rec.descriptor.url !== canonicalUrl && rec.descriptor.url !== legacyUrl) return null;
    if (rec.descriptor.kind !== "image" && rec.descriptor.kind !== "subtitle") return null;
    if (typeof rec.descriptor.mediaType !== "string" || typeof rec.descriptor.filename !== "string") {
      return null;
    }
    if (typeof rec.descriptor.sizeBytes !== "number" || !Number.isFinite(rec.descriptor.sizeBytes)) {
      return null;
    }
    return {
      v: 1,
      accountId: rec.accountId,
      createdAt: typeof rec.createdAt === "string" ? rec.createdAt : "",
      descriptor: {
        ...rec.descriptor,
        url: canonicalUrl,
      },
      ...(rec.observation ? { observation: rec.observation } : {}),
    };
  } catch {
    return null;
  }
}

export async function saveMuseAttachment(input: {
  accountId: string;
  fileName: string;
  bytes: Uint8Array;
  rootDir?: string;
  nowIso?: string;
  fsHooks?: MuseAttachmentFsHooks;
}): Promise<
  | { ok: true; descriptor: MuseAttachmentDescriptor }
  | { ok: false; status: 400 | 413 | 415; error: string }
> {
  const accountId = input.accountId.trim();
  if (!isValidAccountId(accountId)) {
    return { ok: false, status: 400, error: "无效的账号身份" };
  }
  if (input.bytes.byteLength === 0) {
    return { ok: false, status: 400, error: "上传的文件为空" };
  }
  if (input.bytes.byteLength > MUSE_ATTACHMENT_MAX_BYTES) {
    return { ok: false, status: 413, error: "单个文件不能超过 5 MB" };
  }

  const sanitizedName = sanitizeSubtitleFileName(input.fileName);
  const rawExt = sanitizedName ? extractLowerExtension(sanitizedName) : "";
  const sniffedImage = detectImageContentType(input.bytes);

  const id = `matt_${randomBytes(12).toString("hex")}`;
  const url = `/api/cue/attachments/${id}` as const;

  let descriptor: MuseAttachmentDescriptor;
  let payloadToWrite: Buffer;

  if (isMuseSubtitleExt(rawExt) && sanitizedName) {
    // Explicit subtitle extension (.srt / .ass / .ssa / .vtt): validate & UTF-8 normalize
    const spec = getSubtitleFormatSpec(sanitizedName);
    if (!spec) {
      return { ok: false, status: 415, error: "仅支持 .srt / .ass / .ssa / .vtt 字幕文件" };
    }
    let normalized: Buffer;
    try {
      normalized = normalizeSubtitlePayload(input.bytes, spec, sanitizedName);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("LOCAL_SUBTITLE_TOO_LARGE")) {
        return { ok: false, status: 413, error: "单个文件不能超过 5 MB" };
      }
      return { ok: false, status: 400, error: "字幕文件内容无效或为空，请检查文件是否损坏" };
    }
    if (normalized.byteLength > MUSE_ATTACHMENT_MAX_BYTES) {
      return { ok: false, status: 413, error: "单个文件不能超过 5 MB" };
    }
    const utf8Text = normalized.toString("utf8");
    const cueCount = countSubtitleCues(utf8Text, rawExt);
    const meta = parseSubtitleMetadata(sanitizedName);
    const languageHint = meta.language === "und" ? null : meta.title;
    payloadToWrite = normalized;
    descriptor = {
      id,
      kind: "subtitle",
      mediaType: subtitleCanonicalMediaType(rawExt),
      filename: sanitizedName,
      sizeBytes: normalized.byteLength,
      url,
      subtitle: {
        format: rawExt,
        cueCount,
        languageHint,
      },
    };
  } else if (sniffedImage && isMuseImageMediaType(sniffedImage)) {
    const ext = defaultImageExt(sniffedImage);
    const cleanImageName =
      sanitizedName && /\.[a-z0-9]{2,5}$/i.test(sanitizedName)
        ? sanitizedName
        : sanitizedName
          ? `${sanitizedName}.${ext}`
          : `image.${ext}`;
    payloadToWrite = Buffer.from(input.bytes);
    descriptor = {
      id,
      kind: "image",
      mediaType: sniffedImage,
      filename: cleanImageName,
      sizeBytes: payloadToWrite.byteLength,
      url,
    };
  } else {
    // Reject SVG, GIF, HEIC, HTML disguised as .png, or unsupported extensions
    const looksImageAttempt =
      !rawExt ||
      /^(?:jpg|jpeg|png|webp|gif|svg|heic|heif|avif|bmp|ico|tif|tiff)$/i.test(rawExt);
    return {
      ok: false,
      status: 415,
      error: looksImageAttempt
        ? "仅支持 JPG、PNG、WebP 图片"
        : "仅支持 JPG / PNG / WebP 图片和 .srt / .ass / .ssa / .vtt 字幕",
    };
  }

  const rootDir = input.rootDir ?? resolveMuseAttachmentsRootDir();
  const paths = resolveAttachmentPairPaths(rootDir, accountId, id);
  if (!paths) {
    return { ok: false, status: 400, error: "附件存储路径校验失败" };
  }

  const createdAt = input.nowIso ?? new Date().toISOString();
  const sidecar: StoredMuseAttachmentSidecar = {
    v: 1,
    accountId,
    createdAt,
    descriptor,
  };
  const sidecarJson = JSON.stringify(sidecar);
  const randSuffix = randomBytes(6).toString("hex");
  const binTmp = `${paths.binPath}.${randSuffix}.tmp`;
  const jsonTmp = `${paths.jsonPath}.${randSuffix}.tmp`;

  await mkdir(/*turbopackIgnore: true*/ paths.bucketDir, { recursive: true });
  try {
    await writeFile(/*turbopackIgnore: true*/ binTmp, payloadToWrite);
    await rename(/*turbopackIgnore: true*/ binTmp, /*turbopackIgnore: true*/ paths.binPath);
    if (input.fsHooks?.writeSidecarFile) {
      await input.fsHooks.writeSidecarFile(jsonTmp, sidecarJson);
    } else {
      await writeFile(/*turbopackIgnore: true*/ jsonTmp, sidecarJson, "utf8");
    }
    if (input.fsHooks?.renameSidecarFile) {
      await input.fsHooks.renameSidecarFile(jsonTmp, paths.jsonPath);
    } else {
      await rename(/*turbopackIgnore: true*/ jsonTmp, /*turbopackIgnore: true*/ paths.jsonPath);
    }
  } catch (err) {
    await Promise.all([
      unlink(/*turbopackIgnore: true*/ binTmp).catch(() => undefined),
      unlink(/*turbopackIgnore: true*/ jsonTmp).catch(() => undefined),
      unlink(/*turbopackIgnore: true*/ paths.binPath).catch(() => undefined),
      unlink(/*turbopackIgnore: true*/ paths.jsonPath).catch(() => undefined),
    ]);
    throw err;
  }

  const parsedNowMs = input.nowIso ? Date.parse(input.nowIso) : Number.NaN;
  await pruneMuseAttachments({
    accountId,
    rootDir,
    ...(Number.isFinite(parsedNowMs) ? { nowMs: parsedNowMs } : {}),
  }).catch(() => 0);

  return { ok: true, descriptor };
}

export async function readMuseAttachment(input: {
  accountId: string;
  id: string;
  rootDir?: string;
}): Promise<{
  descriptor: MuseAttachmentDescriptor;
  bytes: Buffer;
  observation?: MuseImageObservation;
} | null> {
  const accountId = input.accountId.trim();
  const rootDir = input.rootDir ?? resolveMuseAttachmentsRootDir();
  const paths = resolveAttachmentPairPaths(rootDir, accountId, input.id);
  if (!paths) return null;

  try {
    const [rawSidecar, bytes] = await Promise.all([
      readFile(/*turbopackIgnore: true*/ paths.jsonPath, "utf8"),
      readFile(/*turbopackIgnore: true*/ paths.binPath),
    ]);
    const sidecar = parseSidecar(rawSidecar, accountId, input.id);
    if (!sidecar || bytes.byteLength === 0) return null;
    return {
      descriptor: sidecar.descriptor,
      bytes,
      ...(sidecar.observation ? { observation: sidecar.observation } : {}),
    };
  } catch {
    return null;
  }
}

export async function getMuseAttachmentDescriptor(input: {
  accountId: string;
  id: string;
  rootDir?: string;
}): Promise<MuseAttachmentDescriptor | null> {
  const accountId = input.accountId.trim();
  const rootDir = input.rootDir ?? resolveMuseAttachmentsRootDir();
  const paths = resolveAttachmentPairPaths(rootDir, accountId, input.id);
  if (!paths) return null;

  try {
    const [rawSidecar, binInfo] = await Promise.all([
      readFile(/*turbopackIgnore: true*/ paths.jsonPath, "utf8"),
      stat(/*turbopackIgnore: true*/ paths.binPath),
    ]);
    if (!binInfo.isFile() || binInfo.size <= 0) return null;
    const sidecar = parseSidecar(rawSidecar, accountId, input.id);
    return sidecar?.descriptor ?? null;
  } catch {
    return null;
  }
}

export async function saveMuseImageObservation(input: {
  accountId: string;
  id: string;
  observation: MuseImageObservation;
  rootDir?: string;
}): Promise<void> {
  const accountId = input.accountId.trim();
  const rootDir = input.rootDir ?? resolveMuseAttachmentsRootDir();
  const paths = resolveAttachmentPairPaths(rootDir, accountId, input.id);
  if (!paths) return;

  let rawSidecar: string;
  try {
    rawSidecar = await readFile(/*turbopackIgnore: true*/ paths.jsonPath, "utf8");
  } catch {
    return;
  }
  const sidecar = parseSidecar(rawSidecar, accountId, input.id);
  if (!sidecar || sidecar.descriptor.kind !== "image") return;

  const updated: StoredMuseAttachmentSidecar = {
    ...sidecar,
    observation: input.observation,
  };
  const jsonTmp = `${paths.jsonPath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(/*turbopackIgnore: true*/ jsonTmp, JSON.stringify(updated), "utf8");
    await rename(/*turbopackIgnore: true*/ jsonTmp, /*turbopackIgnore: true*/ paths.jsonPath);
  } catch {
    await unlink(/*turbopackIgnore: true*/ jsonTmp).catch(() => undefined);
  }
}

export async function deleteMuseAttachment(input: {
  accountId: string;
  id: string;
  rootDir?: string;
}): Promise<boolean> {
  const accountId = input.accountId.trim();
  const rootDir = input.rootDir ?? resolveMuseAttachmentsRootDir();
  const paths = resolveAttachmentPairPaths(rootDir, accountId, input.id);
  if (!paths) return false;

  // Confirm ownership in sidecar first when present
  let existed = false;
  try {
    const rawSidecar = await readFile(/*turbopackIgnore: true*/ paths.jsonPath, "utf8");
    const sidecar = parseSidecar(rawSidecar, accountId, input.id);
    if (!sidecar) return false;
    existed = true;
  } catch {
    // Check if an orphaned .bin exists in this account's own bucket
    try {
      const info = await stat(/*turbopackIgnore: true*/ paths.binPath);
      existed = info.isFile();
    } catch {
      existed = false;
    }
  }
  if (!existed) return false;

  await Promise.all([
    unlink(/*turbopackIgnore: true*/ paths.jsonPath).catch(() => undefined),
    unlink(/*turbopackIgnore: true*/ paths.binPath).catch(() => undefined),
  ]);
  return true;
}

export async function deleteAllMuseAttachments(input: {
  accountId: string;
  rootDir?: string;
}): Promise<number> {
  const accountId = input.accountId.trim();
  if (!isValidAccountId(accountId)) return 0;
  const rootDir = input.rootDir ?? resolveMuseAttachmentsRootDir();
  const bucketDir = resolveAccountBucketDir(rootDir, accountId);

  let entries: string[];
  try {
    entries = await readdir(/*turbopackIgnore: true*/ bucketDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  const jsonIds = entries
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .filter((id) => MUSE_ATTACHMENT_ID_RE.test(id));

  await rm(/*turbopackIgnore: true*/ bucketDir, { recursive: true, force: true });
  return jsonIds.length;
}

export async function pruneMuseAttachments(input: {
  accountId: string;
  maxAgeDays?: number;
  maxFiles?: number;
  maxTotalBytes?: number;
  nowMs?: number;
  rootDir?: string;
}): Promise<number> {
  const accountId = input.accountId.trim();
  if (!isValidAccountId(accountId)) return 0;
  const rootDir = input.rootDir ?? resolveMuseAttachmentsRootDir();
  const bucketDir = resolveAccountBucketDir(rootDir, accountId);

  let names: string[];
  try {
    names = await readdir(/*turbopackIgnore: true*/ bucketDir);
  } catch {
    return 0;
  }

  const nowMs = input.nowMs ?? Date.now();
  const maxAgeMs = Math.max(0, (input.maxAgeDays ?? DEFAULT_PRUNE_MAX_AGE_DAYS) * 86_400_000);
  const maxFiles = Math.max(1, input.maxFiles ?? DEFAULT_PRUNE_MAX_FILES);
  const maxTotalBytes = Math.max(1, input.maxTotalBytes ?? DEFAULT_PRUNE_MAX_TOTAL_BYTES);

  const nameSet = new Set(names);
  const items: Array<{
    id: string;
    createdAtMs: number;
    sizeBytes: number;
    binPath: string;
    jsonPath: string;
  }> = [];

  for (const name of names) {
    if (name.endsWith(".tmp")) {
      const fullTmp = path.resolve(/*turbopackIgnore: true*/ bucketDir, name);
      const st = await stat(/*turbopackIgnore: true*/ fullTmp).catch(() => null);
      if (st && nowMs - st.mtimeMs > STALE_TMP_MS) {
        await unlink(/*turbopackIgnore: true*/ fullTmp).catch(() => undefined);
      }
      continue;
    }

    if (name.endsWith(".bin")) {
      const id = name.slice(0, -".bin".length);
      if (MUSE_ATTACHMENT_ID_RE.test(id) && !nameSet.has(`${id}.json`)) {
        await unlink(
          /*turbopackIgnore: true*/ path.resolve(/*turbopackIgnore: true*/ bucketDir, name),
        ).catch(() => undefined);
      }
      continue;
    }

    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    if (!MUSE_ATTACHMENT_ID_RE.test(id)) continue;

    const jsonPath = path.resolve(/*turbopackIgnore: true*/ bucketDir, `${id}.json`);
    const binPath = path.resolve(/*turbopackIgnore: true*/ bucketDir, `${id}.bin`);
    if (!nameSet.has(`${id}.bin`)) {
      await unlink(/*turbopackIgnore: true*/ jsonPath).catch(() => undefined);
      continue;
    }

    try {
      const [rawSidecar, binStat] = await Promise.all([
        readFile(/*turbopackIgnore: true*/ jsonPath, "utf8"),
        stat(/*turbopackIgnore: true*/ binPath),
      ]);
      const sidecar = parseSidecar(rawSidecar, accountId, id);
      if (!sidecar || !binStat.isFile()) {
        await Promise.all([
          unlink(/*turbopackIgnore: true*/ jsonPath).catch(() => undefined),
          unlink(/*turbopackIgnore: true*/ binPath).catch(() => undefined),
        ]);
        continue;
      }
      const parsedTime = Date.parse(sidecar.createdAt);
      const createdAtMs = Number.isFinite(parsedTime) ? parsedTime : binStat.mtimeMs;
      items.push({
        id,
        createdAtMs,
        sizeBytes: binStat.size,
        binPath,
        jsonPath,
      });
    } catch {
      // Concurrent delete or partial write — leave alone
    }
  }

  // Sort oldest-first so oldest items are pruned first
  items.sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));

  let totalBytes = items.reduce((acc, it) => acc + it.sizeBytes, 0);
  let remainingCount = items.length;
  let pruned = 0;

  for (const item of items) {
    const expiredByAge = nowMs - item.createdAtMs > maxAgeMs;
    const overCount = remainingCount > maxFiles;
    const overBytes = totalBytes > maxTotalBytes && remainingCount > 0;
    if (!expiredByAge && !overCount && !overBytes) {
      break;
    }
    await Promise.all([
      unlink(/*turbopackIgnore: true*/ item.jsonPath).catch(() => undefined),
      unlink(/*turbopackIgnore: true*/ item.binPath).catch(() => undefined),
    ]);
    totalBytes -= item.sizeBytes;
    remainingCount -= 1;
    pruned += 1;
  }

  return pruned;
}

export {
  resolveMuseAttachmentsRootDir as resolveCueAttachmentsRootDir,
  saveMuseAttachment as saveCueAttachment,
  readMuseAttachment as readCueAttachment,
  readMuseAttachment as getCueAttachment,
  readMuseAttachment as getMuseAttachment,
  getMuseAttachmentDescriptor as getCueAttachmentDescriptor,
  saveMuseImageObservation as saveCueImageObservation,
  deleteMuseAttachment as deleteCueAttachment,
  deleteAllMuseAttachments as deleteAllCueAttachments,
  pruneMuseAttachments as pruneCueAttachments,
  type MuseAttachmentFsHooks as CueAttachmentFsHooks,
};
