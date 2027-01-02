import { brandOfUrl } from "./acquisition-v2/resource-link.js";
import type { PackageTreeFile, ResourceCandidate, TransferAttempt, VerifiedFile } from "./domain.js";
import { episodeCodeFromFileName } from "./episode-code.js";
import { isPikPakAuthError, PikPakApiError, type PikPakClient, type PikPakItem, type PikPakTask } from "./pikpak-client.js";
import { DirectoryCleanupUnavailableError, type StorageExecutor, type UnparsedVideoFile } from "./ports.js";
import { assertSafeExternalHttpUrl } from "./safe-url.js";

type Client = Pick<PikPakClient, "listFiles" | "getFile" | "createFolder" | "renameFile" | "moveFiles" | "trashFiles" |
  "createCloudDownload" | "getTask" | "deleteTasks" | "getDownloadUrl" | "getSpace" | "probeInventoryFile">;
export interface PikPakStorageExecutorOptions {
  client: Client;
  writeScopeDirectoryIds: string[];
  taskPollMaxPolls?: number;
  taskPollIntervalMs?: number;
  settleAttempts?: number;
}

const video = /\.(?:mkv|mp4|avi|ts|m2ts|mov|flv|wmv|webm|m4v|mpg|mpeg)$/i;
const subtitle = /\.(?:srt|ass|ssa|sub|idx|vtt|sup|smi)$/i;
const wait = async (ms: number) => { if (ms > 0) await new Promise(resolve => setTimeout(resolve, ms)); };
type Entry = PikPakItem & { path: string; ancestors: string[] };
const isVideo = (row: PikPakItem) => row.kind === "drive#file" && row.complete && row.sizeBytes > 0 && video.test(row.name);

function downloadTarget(candidate: ResourceCandidate) {
  const raw = candidate.providerPayload["url"];
  const url = typeof raw === "string" ? raw.trim() : "";
  const channel = brandOfUrl(url);
  if (channel === "pikpak") {
    throw new Error("PIKPAK_SHARE_UNAVAILABLE: 当前应用尚未开通 PikPak 分享转存，请使用磁力链接或 HTTP(S) 直链云下载。");
  }
  if (channel === "magnet" && /^magnet:\?[^\s]+$/i.test(url)) return url;
  if (channel || !/^https?:\/\//i.test(url)) {
    throw new Error("PIKPAK_UNSUPPORTED_LINK: 请使用磁力链接或 HTTP(S) 直链。");
  }
  return assertSafeExternalHttpUrl(url, "PIKPAK_UNSUPPORTED_LINK");
}

export class PikPakStorageExecutor implements StorageExecutor {
  private readonly client: Client;
  private readonly roots: Set<string>;
  private readonly pollMs: number;
  private readonly maxPolls: number;
  private readonly settleAttempts: number;
  private sequence = 0;

  constructor(options: PikPakStorageExecutorOptions) {
    this.client = options.client;
    this.roots = new Set(options.writeScopeDirectoryIds.filter(id => id.trim()));
    this.pollMs = options.taskPollIntervalMs ?? 2500;
    this.maxPolls = options.taskPollMaxPolls ?? 24;
    this.settleAttempts = options.settleAttempts ?? 4;
  }

  getSpace() { return this.client.getSpace(); }
  getDownloadUrl(input: { fileId: string; userAgent?: string; signal?: AbortSignal }) { return this.client.getDownloadUrl(input); }
  probeInventoryFile(input: { fileId: string; signal?: AbortSignal }) { return this.client.probeInventoryFile(input); }

  /** Follow BASE metadata, including when a different executor created the
   * directory. Reading arbitrary directories never confers write permission. */
  private async assertDirectory(id: string, roots = this.roots): Promise<void> {
    const seen = new Set<string>();
    while (id && !seen.has(id) && seen.size < 64) {
      if (roots.has(id)) return;
      seen.add(id);
      const parent = await this.client.getFile(id);
      if (parent.trashed || parent.kind !== "drive#folder") break;
      id = parent.parentId;
    }
    throw new Error("WRITE_SCOPE_VIOLATION: PikPak 目录不在媒体库范围内。");
  }

  private async assertFiles(ids: string[], directoryId?: string): Promise<void> {
    if (directoryId !== undefined) await this.assertDirectory(directoryId);
    const checked = new Set<string>();
    for (const id of ids) {
      const source = await this.client.getFile(id);
      if (source.trashed || source.kind !== "drive#file" || this.roots.has(id)) {
        throw new Error("SAFETY_VIOLATION: expected a live PikPak file");
      }
      if (checked.has(source.parentId)) continue;
      await this.assertDirectory(source.parentId, directoryId === undefined ? this.roots : new Set([directoryId]));
      checked.add(source.parentId);
    }
  }

  async createDirectory({ name, parentId }: { name: string; parentId: string }): Promise<string> {
    // No roots exist during find-or-create provisioning. Only this operation
    // is permitted with an empty scope, including the account root ("").
    if (this.roots.size) await this.assertDirectory(parentId);
    const existing = (await this.listChildDirectories(parentId)).find(row => row.name === name);
    if (existing) return existing.id;
    try {
      return await this.client.createFolder(parentId, name);
    } catch (error) {
      if (error instanceof PikPakApiError && error.code === "already_exists") {
        const raced = (await this.listChildDirectories(parentId)).find(row => row.name === name);
        if (raced) return raced.id;
      }
      throw error;
    }
  }

  async listChildDirectories(directoryId: string) {
    return (await this.client.listFiles(directoryId)).filter(row => row.kind === "drive#folder")
      .map(({ id, name }) => ({ id, name }));
  }

  private async walk(directoryId: string, maxDepth = 6, includeIncomplete = false) {
    if (!directoryId.trim()) throw new Error("SAFETY_VIOLATION: refusing recursive account-root listing");
    const entries: Entry[] = [];
    const seen = new Set([directoryId]);
    const visit = async (parent: string, prefix: string, ancestors: string[]) => {
      if (ancestors.length >= maxDepth) return;
      for (const row of await this.client.listFiles(parent, { includeIncomplete })) {
        if (seen.has(row.id) || (row.parentId && row.parentId !== parent)) throw new Error("PIKPAK_TREE_INVALID");
        seen.add(row.id);
        const path = prefix + row.name;
        entries.push({ ...row, path, ancestors });
        if (row.kind === "drive#folder" && row.complete) await visit(row.id, path + "/", [...ancestors, row.id]);
      }
    };
    await visit(directoryId, "", []);
    return entries;
  }

  async listTree({ directoryId, maxDepth }: { directoryId: string; maxDepth?: number }): Promise<PackageTreeFile[]> {
    return (await this.walk(directoryId, maxDepth)).filter(row => row.kind === "drive#file")
      .map(({ id, path, sizeBytes, hash }) => ({ path, providerFileId: id, sizeBytes, ...(hash && { hash }) }));
  }

  async listSubdirectories({ directoryId, maxDepth }: { directoryId: string; maxDepth?: number }) {
    return (await this.walk(directoryId, maxDepth)).filter(row => row.kind === "drive#folder").map(({ id, path }) => ({ id, path }));
  }

  async listVideoFiles(directoryId: string): Promise<VerifiedFile[]> {
    return (await this.walk(directoryId)).filter(isVideo).map(({ id, name, sizeBytes, hash }) => ({
      id, providerFileId: id, name, sizeBytes, storageDirectoryId: directoryId,
      episodeCode: episodeCodeFromFileName(name), ...(hash && { hash }),
    }));
  }

  async listUnparsedVideoFiles(directoryId: string): Promise<UnparsedVideoFile[]> {
    return (await this.listVideoFiles(directoryId)).filter(file => !file.episodeCode)
      .map(({ providerFileId, name, sizeBytes }) => ({ providerFileId, name, sizeBytes }));
  }

  async renameFile(input: { directoryId: string; fileId: string; newName: string }) {
    await this.assertFiles([input.fileId], input.directoryId);
    await this.client.renameFile(input.fileId, input.newName);
  }

  async deleteFiles({ directoryId, fileIds }: { directoryId: string; fileIds: string[] }) {
    if (!fileIds.length) return { deleted: [] };
    await this.assertFiles(fileIds, directoryId);
    await this.client.trashFiles(fileIds);
    return { deleted: fileIds };
  }

  async moveFiles({ targetDirectoryId, fileIds }: { targetDirectoryId: string; fileIds: string[] }) {
    if (!fileIds.length) return { moved: [] };
    await this.assertDirectory(targetDirectoryId);
    await this.assertFiles(fileIds);
    await this.client.moveFiles(fileIds, targetDirectoryId);
    return { moved: fileIds };
  }

  async removeDirectory(directoryId: string) {
    if (!directoryId || this.roots.has(directoryId)) throw new Error("SAFETY_VIOLATION: refusing to remove a PikPak scope root");
    await this.assertDirectory(directoryId);
    try {
      await this.client.trashFiles([directoryId]);
    } catch (error) {
      if (error instanceof PikPakApiError && error.status === 503 && error.code === "service_unavailable") {
        throw new DirectoryCleanupUnavailableError(
          "PikPak 暂时无法回收目录（HTTP 503）。请稍后在网盘检查残留目录，无需重复下载已核实的文件。",
          { cause: error },
        );
      }
      throw error;
    }
    return { removed: true };
  }

  async flattenDirectory(directoryId: string) {
    await this.assertDirectory(directoryId);
    const entries = await this.walk(directoryId);
    const moved = entries.filter(row => row.ancestors.length && (isVideo(row) ||
      (row.kind === "drive#file" && subtitle.test(row.name)))).map(row => row.id);
    if (moved.length) await this.moveFiles({ fileIds: moved, targetDirectoryId: directoryId });
    // Remove empty wrappers bottom-up. Never discard an unlisted, in-progress
    // or over-depth child just because a directory contains no visible video.
    const removed: string[] = [];
    for (const row of entries.reverse()) {
      if (row.kind !== "drive#folder" || this.roots.has(row.id)) continue;
      if ((await this.client.listFiles(row.id, { includeIncomplete: true })).length) continue;
      await this.removeDirectory(row.id);
      removed.push(row.id);
    }
    return { moved, removed };
  }

  private async cleanTask(id: string, deleteFiles: boolean) {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.client.deleteTasks([id], deleteFiles);
        return;
      } catch (error) {
        if (isPikPakAuthError(error)) throw error;
        if (error instanceof PikPakApiError && error.status === 404 && error.code === "not_found") return;
        if (attempt >= 2 || (error instanceof PikPakApiError &&
            (error.status < 500 || error.status === 503 || error.retryAfterSeconds))) {
          const status = error instanceof PikPakApiError ? `HTTP ${error.status} ` : "";
          throw new Error(`PIKPAK_OFFLINE_CLEANUP_FAILED: ${status}无法确认任务已清理，请检查 PikPak 云下载列表后再试。`);
        }
        await wait(Math.min(this.pollMs, 500));
      }
    }
  }

  async transfer({ workflowRunId, directoryId, candidate }: {
    workflowRunId: string; directoryId: string; candidate: ResourceCandidate;
  }): Promise<TransferAttempt> {
    const url = downloadTarget(candidate);
    await this.assertDirectory(directoryId);
    const before = new Set((await this.walk(directoryId, 6, true)).map(row => row.id));
    const attempt: TransferAttempt = { id: `${workflowRunId}_transfer_${++this.sequence}`, workflowRunId,
      candidateId: candidate.id, status: "failed", providerMessage: "", materializedFileIds: [] };
    let task: PikPakTask | undefined;
    let output: string | undefined;
    let conflictingOutput = false;
    let failure: unknown;
    try {
      task = await this.client.createCloudDownload(url, directoryId);
      output = task.fileId;
      for (let poll = 0; poll < this.maxPolls; poll++) {
        if (poll) await wait(this.pollMs);
        try {
          task = await this.client.getTask(task.id);
        } catch (error) {
          // Retrying a read is safe. Never resubmit the download or exceed
          // the poll budget when the gateway specifies a longer cooldown.
          if (error instanceof PikPakApiError && poll + 1 < this.maxPolls &&
              (error.status >= 500 || (error.status === 429 && error.code === "rate_limited")) &&
              (error.retryAfterSeconds ?? 0) * 1000 <= this.pollMs) continue;
          throw error;
        }
        if (output && task.fileId && task.fileId !== output) {
          conflictingOutput = true;
          throw new Error("PIKPAK_TASK_INVALID: 云下载返回的文件标识不一致。");
        }
        output = task.fileId || output;
        if (task.phase === "PHASE_TYPE_COMPLETE") break;
        if (task.phase === "PHASE_TYPE_ERROR" || task.phase === "PHASE_TYPE_PAUSED") {
          throw new Error("PIKPAK_OFFLINE_FAILED: 云下载失败或已暂停，请检查资源有效性及内容限制。");
        }
      }
      if (task.phase !== "PHASE_TYPE_COMPLETE") throw new Error("PIKPAK_OFFLINE_TIMEOUT: 云下载超时。");
      // Completion can precede directory indexing. A task id, a pre-existing
      // file or an unrelated concurrent landing is insufficient evidence.
      if (!output || before.has(output)) throw new Error("PIKPAK_NO_VIDEO: 无法确认本次云下载新增的文件。");
      const outputId = output;
      for (let i = 0; i < this.settleAttempts; i++) {
        if (i) await wait(Math.min(this.pollMs, 750));
        const entries = await this.walk(directoryId);
        const landed = entries.filter(row => isVideo(row) && !before.has(row.id) &&
          (row.id === outputId || row.ancestors.includes(outputId)));
        if (landed.length) {
          attempt.status = "succeeded";
          attempt.materializedFileIds = landed.map(row => row.id);
          attempt.materializedNames = landed.map(row => row.name);
          break;
        }
      }
      if (!attempt.materializedFileIds.length) throw new Error("PIKPAK_NO_VIDEO: 云下载完成，但目标目录没有可确认的新视频。");
    } catch (error) {
      failure = error;
    }
    if (task) {
      try {
        // Delete only this submitted task. Never clear the account task list
        // or remove a pre-existing file on a repeated download.
        let discard = false;
        let unconfirmedCompletedOutput = false;
        if (attempt.status !== "succeeded") {
          if (conflictingOutput) {
            unconfirmedCompletedOutput = true;
          } else if (!output) {
            if (task.phase === "PHASE_TYPE_COMPLETE") unconfirmedCompletedOutput = true;
            else discard = true;
          } else if (!before.has(output)) {
            // Never let a stale result remove an existing file elsewhere.
            const entry = await this.client.getFile(output).catch((err: unknown) => {
              if (isPikPakAuthError(err)) throw err;
              return null;
            });
            discard = !!entry && !entry.trashed && entry.parentId === directoryId;
            if (task.phase === "PHASE_TYPE_COMPLETE" && !discard && !entry?.trashed) {
              unconfirmedCompletedOutput = true;
            }
          }
        }
        await this.cleanTask(task.id, discard);
        if (unconfirmedCompletedOutput) {
          throw new Error("PIKPAK_OFFLINE_CLEANUP_FAILED: 无法确认云下载新产物已清理，请检查 PikPak 目录后再试。");
        }
      } catch (error) {
        if (!isPikPakAuthError(failure)) failure = error;
      }
    }
    if (isPikPakAuthError(failure)) throw failure;
    if (failure) {
      if (!task && !(failure instanceof PikPakApiError && failure.status < 500)) {
        attempt.providerMessage = "PIKPAK_SUBMISSION_UNCONFIRMED: 未能确认云下载提交结果，请先检查任务列表。";
      } else {
        attempt.providerMessage = failure instanceof Error && failure.message.startsWith("PIKPAK_")
          ? failure.message : "PIKPAK_OFFLINE_FAILED: 无法确认云下载结果。";
      }
    }
    return attempt;
  }
}
