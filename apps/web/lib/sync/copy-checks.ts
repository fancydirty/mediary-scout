import {
  loadEpisodeCopies, recheckEpisodeCopy, type ConnectedStorage, type EpisodeCopy, type MediaType,
  type StorageExecutor, type WorkflowRepository,
} from "@media-track/workflow";
import {
  COPY_CHECK_TTL, copyCheckAddress, copyLogicalKey, readCopyCheck, toMediaNamespace,
  type CopyCheckTarget, type SyncEnvelope,
} from "@media-track/workflow/sync";
import { getDownloadLinkCache, getVirtualEmbyCatalogCache } from "../virtual-emby-proxy";
import { createPlaybackExecutorForStorage } from "../workflow-runtime";
import { canManageCinema } from "./access";
import { credentialMode, DRIVE_MODES_KEY, hasUsableCredential, objectValue, portableDriveKey, type DriveModes } from "./drive-policy";
import { managedFor, wakeProgressSync } from "./v2-access";

type Title = { tmdbId: number; mediaType: MediaType };
type Binding = Pick<EpisodeCopy, "trackedSeasonId" | "episodeCode"> & { storage: ConnectedStorage; fileId: string };

function invalidate(repo: WorkflowRepository, accountId: string, copies: EpisodeCopy[]) {
  for (const c of copies) for (const id of c.fileIds) getDownloadLinkCache().invalidateFile(c.storageId, id);
  getVirtualEmbyCatalogCache().invalidate(accountId);
  wakeProgressSync(repo, accountId);
}

/** A viewer reports only a provider verdict for a known, shared binding.
 * Never forward the error, a download URL, a cookie or a directory. */
export async function reportMissingCopy(repo: WorkflowRepository, binding: Binding) {
  const service = managedFor(repo);
  if (!service?.attached || (service.role !== "viewer" && service.role !== "standby")) return false;
  const signal = service.signal;
  const { storage, trackedSeasonId, episodeCode, fileId } = binding;
  const { id, accountId } = storage;
  const key = portableDriveKey(storage.provider, storage.providerUid);
  if (!key || storage.status !== "active" || !hasUsableCredential(storage.provider, storage.payload)) return false;
  const modes = objectValue(await repo.getAccountSetting(accountId, DRIVE_MODES_KEY)) as DriveModes;
  if (credentialMode(modes, id, key) !== "synced") return false;
  const state = await repo.getTrackedSeasonState(trackedSeasonId, { accountId, connectedStorageId: id });
  if (!state || signal.aborted) return false;
  const copyKey = copyLogicalKey(toMediaNamespace(state.title.type), state.title.tmdbId, state.season.seasonNumber, key, episodeCode);
  return service.sendCopyCheck({ copyKey, fileId }, signal);
}

export async function recheckTitleFiles(repo: WorkflowRepository, accountId: string, target: Title) {
  const manager = await canManageCinema(accountId, repo);
  const service = managedFor(repo), signal = service?.signal;
  const states = (await repo.listTrackedSeasonStates(accountId)).filter(s => s.title.tmdbId === target.tmdbId &&
    (s.title.type === "movie") === (target.mediaType === "movie"));
  const storages = new Map((await repo.listConnectedStorages(accountId)).map(s => [s.id, s]));
  const copies = (await loadEpisodeCopies(repo, states.map(s => s.season.id))).filter(copy =>
    copy.fileStatus === "missing_on_drive" && storages.has(copy.storageId));
  const restored: EpisodeCopy[] = [];
  const executors = new Map<string, StorageExecutor>();
  let uncertain = 0, sent = 0;
  for (const copy of copies) {
    signal?.throwIfAborted();
    const storage = storages.get(copy.storageId);
    const fileId = copy.fileIds[0];
    if (!storage || !fileId || storage.status !== "active" || !hasUsableCredential(storage.provider, storage.payload)) {
      uncertain++;
      continue;
    }
    if (!manager) {
      if (await reportMissingCopy(repo, { ...copy, fileId, storage }).catch(() => false)) sent++;
      continue;
    }
    let executor = executors.get(storage.id);
    if (!executor) {
      executor = createPlaybackExecutorForStorage(storage);
      executors.set(storage.id, executor);
    }
    const result = await recheckEpisodeCopy({ repository: repo, storage: executor, copy, ...(signal && { signal }),
      canWrite: () => service ? service.gate() : canManageCinema(accountId, repo) });
    if (result === "restored") restored.push(copy);
    else if (result !== "missing") uncertain++;
  }
  if (restored.length) invalidate(repo, accountId, restored);
  return { changed: restored.length > 0,
    message: !copies.length ? "没有可核对的失效文件，请查看当前版本。" : !manager
      ? sent ? `已请影院主机核对 ${sent} 个版本。` : "暂时无法提交核对，请稍后再试。"
      : restored.length ? `已恢复 ${restored.length} 个可播版本。${uncertain ? "部分文件暂时无法核实。" : ""}`
        : uncertain ? "暂时无法核实全部文件，已保留原记录。" : "原文件仍不可用，可以立即补齐。" };
}

type Review = {
  repo: WorkflowRepository; accountId: string; hostId: string; hostEpoch: number;
  peers: ReadonlySet<string>; signal: AbortSignal; now: () => number;
  canWrite: () => Promise<boolean>;
  executor?: (drive: ConnectedStorage) => Pick<StorageExecutor, "probeInventoryFile">;
};

/** Bound both work and retention. One report per provider/seat is enough
 * to recheck a whole multipart copy. Repeated hints do not re-probe it. */
export class HostCopyChecks {
  private readonly recent = new Map<string, number>();
  async review(ctx: Review, rows: readonly { logicalKey: string; envelopeJson: string }[]) {
    const { repo, accountId, signal } = ctx;
    const now = ctx.now();
    for (const [key, until] of this.recent) if (until <= now) this.recent.delete(key);
    let count = 0;
    for (const row of rows) {
      if (signal.aborted || count >= 4) break;
      let envelope: SyncEnvelope;
      try { envelope = JSON.parse(row.envelopeJson); } catch { continue; }
      if (!envelope || envelope.deleted || envelope.logicalKey !== row.logicalKey ||
          !ctx.peers.has(envelope.deviceId) || envelope.mergeState) continue;
      const hint = readCopyCheck(envelope.payload, row.logicalKey, envelope.deviceId, ctx.hostId, ctx.hostEpoch, now);
      if (!hint) continue;
      const key = JSON.stringify([ctx.hostEpoch, hint.copyKey, hint.fileId]);
      if (this.recent.has(key) || this.recent.size >= 128) continue;
      this.recent.set(key, now + COPY_CHECK_TTL);
      count++;
      const item = await this.lookup(ctx, hint);
      if (!item || signal.aborted || !await ctx.canWrite()) continue;
      const result = await recheckEpisodeCopy({ repository: repo, copy: item.copy, signal,
        storage: (ctx.executor ?? createPlaybackExecutorForStorage)(item.drive), canWrite: ctx.canWrite });
      if (!signal.aborted && (result === "lost" || result === "restored")) invalidate(repo, accountId, [item.copy]);
    }
  }

  private async lookup({ repo, accountId }: Review, hint: CopyCheckTarget) {
    const a = copyCheckAddress(hint.copyKey);
    if (!a) return;
    const drive = (await repo.listConnectedStorages(accountId)).find(d => portableDriveKey(d.provider, d.providerUid) === a.driveKey);
    if (!drive || drive.status !== "active" || !hasUsableCredential(drive.provider, drive.payload)) return;
    const modes = objectValue(await repo.getAccountSetting(accountId, DRIVE_MODES_KEY)) as DriveModes;
    if (credentialMode(modes, drive.id, a.driveKey) !== "synced") return;
    const state = (await repo.listTrackedSeasonStates({ accountId, connectedStorageId: drive.id })).find(s =>
      toMediaNamespace(s.title.type) === a.type && s.title.tmdbId === a.tmdbId && s.season.seasonNumber === a.seasonNumber);
    if (!state) return;
    const copy = (await loadEpisodeCopies(repo, [state.season.id])).find(c => c.storageId === drive.id &&
      c.episodeCode === a.episodeCode && c.fileIds.includes(hint.fileId));
    if (copy) return { copy, drive };
  }
}
