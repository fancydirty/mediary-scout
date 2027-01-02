import type {
  PackageTreeFile,
  ResourceCandidate,
  ResourceSnapshot,
  TransferAttempt,
  VerifiedFile,
} from "./domain.js";

import type { ConnectorChannel, VerifiedMediaContext } from "./connector-protocol.js";

/** Lookup-local handles only. Neither page bodies nor page URLs are durable
 * workflow fields or arguments accepted from an agent. */
export interface WebResourceQuery {
  channel?: ConnectorChannel | undefined;
  pageIds?: number[] | undefined;
}
export interface WebResourceAccess {
  only: boolean;
  titles: readonly string[];
  channels: readonly ConnectorChannel[];
  pages(): Array<{ id: number; title: string }>;
}

export interface ResourceSearchInput {
  keyword: string;
  workflowRunId?: string;
  mediaContext?: VerifiedMediaContext;
  episode?: number;
  web?: WebResourceQuery;
  originalTitle?: string;
}

export interface MetadataProvider {
  getExternalIds?(mediaType: "movie" | "tv", tmdbId: number): Promise<{ imdbId?: string | null }>;
}

export interface ResourceProvider {
  readonly web?: WebResourceAccess;
  /**
   * `workflowRunId`, when given, namespaces the returned snapshot/candidate ids
   * to that run. Content-hashing providers otherwise yield the SAME id
   * for identical results across runs, so a re-acquisition collides on the
   * global resource_snapshots primary key and the second run's snapshot is lost
   * — the same reason transfer-attempt ids are run-scoped.
   */
  search(input: ResourceSearchInput): Promise<ResourceSnapshot>;
}

/** A video file whose name exposes no episode identity — invisible to verification until rescued. */
export interface UnparsedVideoFile {
  providerFileId: string;
  name: string;
  sizeBytes: number;
}

export interface DriveSpaceInfo {
  /** -1 denotes an explicitly unlimited quota. */
  totalBytes: number;
  usedBytes: number;
}

/** Playable direct download link resolved from a cloud drive for a single file id. */
export interface DriveDownloadLink {
  /** Final CDN URL (HTTP 302 target when supportsRedirect=true, or upstream proxy URL when false). */
  url: string;
  /** HTTP headers required to fetch `url` (e.g. Cookie/Referer/User-Agent for Quark/UC, or User-Agent for 115). */
  headers: Record<string, string>;
  /** True when the player can follow an HTTP 302 redirect directly to `url` (115/123/光鸭/天翼).
   *  False when the CDN requires drive cookies/referer/UA and must be streamed via Range proxy (夸克/UC). */
  supportsRedirect: boolean;
  /** True when `url` is cryptographically bound to the caller's User-Agent (115). */
  userAgentBound?: boolean;
  /** Optional file name reported by the drive. */
  fileName?: string;
  /** Optional file size in bytes reported by the drive. */
  fileSize?: number;
  /** Optional media duration in seconds reported by the drive (e.g. 115 play_long). */
  durationSeconds?: number;
  /** Recommended cache TTL in milliseconds for this resolved link. */
  ttlMs?: number;
}

/**
 * Thrown when a previously recorded file_id no longer exists on its cloud drive
 * (deleted or moved to recycle bin by the user). Distinct from transient errors
 * and brand auth errors so playback can lazily mark ONLY that drive copy as
 * `missing_on_drive` and automatically fail over to a sibling drive copy.
 */
export class DriveFileNotFoundError extends Error {
  readonly provider: string;
  readonly fileId: string;
  constructor(provider: string, fileId: string, detail?: string, readonly confirmedAbsent = true) {
    super(`DRIVE_FILE_NOT_FOUND(${provider} fileId=${fileId})${detail ? `: ${detail}` : ""}`);
    this.name = "DriveFileNotFoundError";
    this.provider = provider;
    this.fileId = fileId;
  }
}

export function isDriveFileNotFoundError(error: unknown): error is DriveFileNotFoundError {
  return error instanceof DriveFileNotFoundError;
}

/** A provider explicitly refused the final directory cleanup. Never use this
 * for a failed scope check, move, readback or explicit file deletion. */
export class DirectoryCleanupUnavailableError extends Error {
  override name = "DirectoryCleanupUnavailableError";
}

/** A transport message or part of a sentence is not a file verdict. Only
 * compare complete provider messages, after checking the API envelope. */
export function confirmsFileAbsence(message: string): boolean {
  const normalized = message.trim().toLowerCase().replace(/[.!。！]+$/, "");
  return ["文件不存在", "文件已删除", "文件已被删除", "该文件不存在", "找不到文件",
    "file not found", "file does not exist", "file not exist", "file deleted",
    "file was deleted", "file has been deleted"].includes(normalized);
}

/** One active drive available to a unified multi-drive acquisition run, ordered by
 *  the user's preference (`drive_order` setting, falling back to `created_at`). */
export interface AcquisitionDriveContext {
  storageId: string;
  provider: string;
  label: string;
  storage: StorageExecutor;
  parents: {
    tv: string;
    anime: string;
    movies: string;
  };
  /** Cached or freshly-probed drive capacity at run start. Null when unknown. */
  space: DriveSpaceInfo | null;
}

export interface StorageExecutor {
  /** Query the drive's total and used space in bytes. `totalBytes - usedBytes` may
   *  be negative when a drive is over-quota (e.g. expired SVIP). Returns null on a
   *  non-auth failure or when the fake/simulator does not implement it. */
  getSpace?(): Promise<DriveSpaceInfo | null>;
  /** nameCheckedAbsent is valid only immediately after a complete listing of this parent. */
  createDirectory(input: { name: string; parentId: string }, options?: { nameCheckedAbsent: true }): Promise<string>;
  listVideoFiles(directoryId: string): Promise<VerifiedFile[]>;
  /** Video files in the directory whose names expose no parseable episode code. */
  listUnparsedVideoFiles(directoryId: string): Promise<UnparsedVideoFile[]>;
  /** Rename a single file in place (same directory). */
  renameFile(input: { directoryId: string; fileId: string; newName: string }): Promise<void>;
  transfer(input: {
    workflowRunId: string;
    directoryId: string;
    candidate: ResourceCandidate;
  }): Promise<TransferAttempt>;
  flattenDirectory(directoryId: string): Promise<{ moved: string[]; removed: string[] }>;
  deleteFiles(input: { directoryId: string; fileIds: string[] }): Promise<{ deleted: string[] }>;
  /** Remove an ephemeral directory (e.g. a staging dir) and everything under it.
   *  Refuses protected/root/parent directories — only sub-directories inside the
   *  write scope may be removed. */
  removeDirectory(directoryId: string): Promise<{ removed: boolean }>;
  /** Path-preserving recursive snapshot of a staging directory (all files, not just videos). */
  listTree(input: { directoryId: string; maxDepth?: number }): Promise<PackageTreeFile[]>;
  /** Recursive subdirectories under a directory (path relative to it) — the source
   *  of the wrapper-dir handle the flatten step removes. */
  listSubdirectories(input: { directoryId: string; maxDepth?: number }): Promise<Array<{ id: string; path: string }>>;
  /** Immediate child directories (one level, NOT recursive) — safe on root/parent
   *  dirs (single listing, no rate-limit fan-out). Used by find-or-create dir
   *  provisioning, which must read the children of an account root. */
  listChildDirectories(directoryId: string): Promise<Array<{ id: string; name: string }>>;
  /** Move files (by provider file id) into a target directory inside the write scope. */
  moveFiles(input: { fileIds: string[]; targetDirectoryId: string }): Promise<{ moved: string[] }>;
  /** Cumulative 115 API calls made so far — feeds the per-step trace AND the agent
   *  loop's budget soft-warning. Optional: only the real 115 executor implements it;
   *  fakes/sims omit it. */
  apiCallCount?(): number;
  /** The agent-facing 115 call budget (hard limit minus the harness cleanup
   *  reserve). The agent loop derives its SOFT warning from this. Optional
   *  (real 115 executor only). */
  apiCallBudget?(): number;
  /** Run `fn` on the harness cleanup reserve. Executors without a per-run budget
   *  omit it; withStagingCleanup uses it when present. */
  withCleanupBudget?<T>(fn: () => Promise<T>): Promise<T>;
  /** Resolve a playable direct download URL for a single file id on this drive.
   *  Throws DriveFileNotFoundError if the file was deleted/trashed on the drive,
   *  and the brand's auth error if the credential expired. */
  getDownloadUrl?(input: {
    fileId: string;
    userAgent?: string;
    signal?: AbortSignal;
  }): Promise<DriveDownloadLink>;
  /** Read-only single-file inventory check when directory listing missed a known fileId. */
  probeInventoryFile?(input: { fileId: string; signal?: AbortSignal; requireDeletionEvidence?: boolean }): Promise<"present" | "missing" | "unknown">;
}
