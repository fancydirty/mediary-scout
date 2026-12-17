import { randomUUID } from "node:crypto";
import { SYNC_LOCAL_CONFIG_KEY, type WorkflowRepository } from "@media-track/workflow";
import {
  advanceHlcLocal, CUE_QUERY_TTL, cueAnswerKey, cueQueryKey, isCueDriveKey, isHlc, parseCueQuery, readCueAnswer,
  type CueLookup, type CueLookupResult, type CueQuery, type SyncEnvelope,
} from "@media-track/workflow/sync";
import type { SyncStatusSnapshot } from "../sync-types";
import { cinemaRole, type CinemaMembership } from "./access";
import { portableDriveKey } from "./drive-policy";
import { getSyncStatusSnapshot, runMediarySyncNow, withMediarySyncAccountLock } from "./index";
import { commitRuntimeRecord } from "./repository-adapter";

type Target = Omit<CueLookup, "episodeNumber"> & { episodeNumber?: number | undefined };
interface Input {
  accountId: string;
  repo: WorkflowRepository;
  target: Target;
  storageId?: string | null | undefined;
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  pollIntervalMs?: number;
}
type Outcome = { kind: "local_host" } | { kind: "result"; result: CueLookupResult }
  | { kind: "failure"; status: "offline" | "unknown_episode" | "unavailable"; message: string };
type Session = CinemaMembership & { vaultId: string; configGeneration?: number; hlc?: string };
const fail = (message: string, status: "offline" | "unknown_episode" | "unavailable" = "unavailable"): Outcome =>
  ({ kind: "failure", message, status });
const expired = () => fail("等待影院主机查源超时，请稍后重试。");
const changed = () => fail("影院设备有变化，请重新查询。");

async function cancellable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let cancel: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try { return await Promise.race([work, interrupted]); }
  finally { signal.removeEventListener("abort", cancel!); }
}

// A device owns one replaceable request slot. Cancellation of a queued
// caller must not let its successor jump past the still-active request.
const queues = new WeakMap<WorkflowRepository, Map<string, Promise<Outcome>>>();
export async function lookupCueResourcesViaHost(input: Input): Promise<Outcome> {
  const { repo, accountId, signal } = input;
  signal?.throwIfAborted();
  const queue = queues.get(repo) ?? new Map<string, Promise<Outcome>>();
  queues.set(repo, queue);
  const previous = queue.get(accountId);
  const task = (previous ?? Promise.resolve()).catch(() => undefined).then(async () => {
    signal?.throwIfAborted();
    const deadline = new AbortController();
    const bounded = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(), Math.min(input.timeoutMs ?? 45_000, CUE_QUERY_TTL - 5000));
    try { return await ask(input, bounded); }
    catch (error) {
      signal?.throwIfAborted();
      if (deadline.signal.aborted) return expired();
      throw error;
    } finally { clearTimeout(timer); }
  });
  queue.set(accountId, task);
  const release = () => { if (queue.get(accountId) === task) queue.delete(accountId); };
  void task.then(release, release);
  return signal ? cancellable(task, signal) : task;
}

function hostOf(status: SyncStatusSnapshot) {
  const devices = status.group?.devices.filter(d => !d.isSelf && !d.evicted && d.platformKind !== "mobile" &&
    d.presence === "online" && !d.deviceId.startsWith("slot:")) ?? [];
  if (status.cinema) return devices.find(d => d.deviceId === status.cinema!.hostId);
  return devices.filter(d => d.role === "primary")
    .sort((a,b) => Number(b.canAcquire) - Number(a.canAcquire) || Number(b.holdsPatrol) - Number(a.holdsPatrol))[0];
}

async function membership({ repo, accountId }: Input) {
  const raw = await repo.getAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY);
  return { raw, config: raw ? JSON.parse(raw) as Session : null };
}

async function stage(input: Input, status: SyncStatusSnapshot, query: CueQuery, signal: AbortSignal) {
  const { repo, accountId } = input;
  return withMediarySyncAccountLock(accountId, async () => {
    const { raw, config } = await membership(input);
    if (!raw || !config?.enabled || config.deviceId !== status.deviceId || config.vaultId !== status.vaultId ||
        cinemaRole(config) === "host" || (config.cinema && config.cinema.hostId !== query.hostId)) return null;
    const logicalKey = cueQueryKey(config.deviceId);
    const prior = await repo.getSyncStateRecord?.({ accountId, coll: "setting", logicalKey }) ?? undefined;
    const prev = prior && JSON.parse(prior.envelopeJson) as SyncEnvelope;
    const clock = [config.hlc, prev?.hlc].filter(isHlc).sort().at(-1);
    signal.throwIfAborted();
    await commitRuntimeRecord({ repo, accountId, expectedConfig: raw, coll: "setting", prior,
      remoteRev: prior?.remoteRev ?? 0, acknowledged: false, envelope: {
        logicalKey, deviceId: config.deviceId, deleted: false, hlc: advanceHlcLocal(clock, Date.now(), config.deviceId),
        payload: { value: JSON.stringify(query) },
      } });
    return config;
  });
}

async function resolveDriveKey({ repo, accountId, storageId }: Input): Promise<string | null | undefined> {
  if (!storageId) return undefined;
  const drive = (await repo.listConnectedStorages(accountId)).find(d => d.id === storageId);
  const key = drive ? portableDriveKey(drive.provider, drive.providerUid) : undefined;
  return key && isCueDriveKey(key) ? key : null;
}

async function reply(input: Input, request: CueQuery, expected: Session): Promise<Outcome | null> {
  const { config } = await membership(input);
  if (!config?.enabled || config.vaultId !== expected.vaultId || config.deviceId !== expected.deviceId ||
      config.configGeneration !== expected.configGeneration) return changed();
  if (config.cinema && config.cinema.hostId !== request.hostId) return null;
  const row = await input.repo.getSyncStateRecord?.({ accountId: input.accountId, coll: "setting", logicalKey: cueAnswerKey(config.deviceId) });
  if (!row || Date.now() - request.sentAt > CUE_QUERY_TTL) return null;
  const envelope = JSON.parse(row.envelopeJson) as SyncEnvelope<{ value: string }>;
  if (envelope.deleted || envelope.deviceId !== request.hostId) return null;
  const answer = readCueAnswer(envelope.payload?.value, request);
  if (!answer) {
    if (request.driveKey !== undefined && readCueAnswer(envelope.payload?.value, { ...request, driveKey: undefined })) {
      return fail("影院主机暂不支持按指定网盘核实片源，请升级主机后再试。", "unavailable");
    }
    return null;
  }
  if ("error" in answer) return fail("影院主机无法核实这一集的状态。", answer.error);
  return { kind: "result", result: answer };
}

async function ask(input: Input, signal: AbortSignal): Promise<Outcome> {
  const { accountId, target: { tmdbId, mediaType, seasonNumber, episodeNumber } } = input;
  const role = cinemaRole((await membership(input)).config);
  if (role === "standalone" || role === "host") return { kind: "local_host" };
  if (role === "quarantined") return fail("这台设备已被移出影院。");
  const sync = () => cancellable(runMediarySyncNow(accountId, { replicaOnly: true }), signal);
  let status = await getSyncStatusSnapshot(accountId);
  if (!hostOf(status) || !status.lastSyncResult?.ok || !status.lastSyncAt || Math.abs(Date.now() - Date.parse(status.lastSyncAt)) >= 2000) {
    const fresh = await sync();
    if (!fresh.ok) return fail(fresh.message);
    status = fresh.status;
  }
  // One redirect handles a handoff discovered while publishing the query.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!status.enabled) return changed();
    if (status.cinemaRole === "host") return { kind: "local_host" };
    const driveKey = await resolveDriveKey(input);
    if (driveKey === null) return fail("找不到当前所选网盘，暂时无法核实片源。", "unavailable");
    const hostId = hostOf(status)?.deviceId;
    if (!hostId) return fail("影院主机当前不在线，等它上线后再查。", "offline");
    const sentAt = Date.now();
    const query = parseCueQuery(JSON.stringify({
      tmdbId, mediaType, seasonNumber, episodeNumber, hostId, sentAt, requestId: randomUUID(),
      ...(driveKey !== undefined ? { driveKey } : {}),
    }), hostId, sentAt);
    if (!query) return fail("没有核实到对应的集数。", "unknown_episode");
    const session = await stage(input, status, query, signal);
    if (!session) return changed();
    for (let round = 0; Date.now() - sentAt < CUE_QUERY_TTL; round++) {
      signal.throwIfAborted();
      const result = await sync();
      if (!result.ok) return fail(result.message);
      status = result.status;
      const answer = await reply(input, query, session);
      if (answer) return answer;
      if (hostOf(status)?.deviceId !== hostId) break;
      const interval = input.pollIntervalMs ?? (round < 2 ? 2000 : round < 4 ? 3000 : 5000);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await cancellable(new Promise<void>(resolve => { timer = setTimeout(resolve, interval); }), signal); }
      finally { clearTimeout(timer); }
    }
    if (Date.now() - sentAt >= CUE_QUERY_TTL) return expired();
  }
  return changed();
}
