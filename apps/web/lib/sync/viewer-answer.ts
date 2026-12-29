import type { WorkflowRepository } from "@media-track/workflow";
import {
  advanceHlcLocal, CUE_QUERY_PREFIX, cueAnswerKey, cueQueryKey, isHlc, parseCueQuery, readCueAnswer, type SyncEnvelope,
} from "@media-track/workflow/sync";
import { CONFIG_KEY } from "./projection";
import { DRIVE_MODES_KEY, credentialMode, hasUsableCredential, objectValue, portableDriveKey, type DriveModes } from "./drive-policy";
import { commitRuntimeRecord, SyncLocalRaceError } from "./repository-adapter";

// A viewer asks for facts about one movie or episode. This never claims an
// acquisition ticket and only the addressed primary may answer. No polling job
// survives a disconnect. A later query replaces this device's previous slot.
export async function answerCueQueries(ctx: { repo: WorkflowRepository; accountId: string }, config: {
  deviceId: string; hostEpoch: number; peers: string[]; signal?: AbortSignal | undefined;
  now?: (() => number) | undefined;
}) {
  if (config.signal?.aborted) return false;
  const now = () => config.now?.() ?? Date.now();
  const rows = await ctx.repo.listSyncStateRecords!(ctx.accountId);
  const pending = rows.filter(r => r.coll === "setting" && r.logicalKey.startsWith(CUE_QUERY_PREFIX) &&
    r.remoteRev > 0 && r.localHash === r.pushedHash);
  if (!pending.length) return false;
  const peers = new Set(config.peers);
  const read = (json: string): SyncEnvelope<{ value: string }> | null => {
    try { return JSON.parse(json) as SyncEnvelope<{ value: string }>; }
    catch { return null; }
  };
  let changed = false;
  let handled = 0;
  for (const row of pending) {
    if (config.signal?.aborted || handled >= 4) break;
    const envelope = read(row.envelopeJson);
    if (!envelope) continue;
    const sender = envelope.deviceId;
    if (envelope.deleted || !peers.has(sender) || sender === config.deviceId || row.logicalKey !== cueQueryKey(sender)) continue;
    const query = parseCueQuery(envelope.payload?.value, config.deviceId, now(), { strictKeys: true });
    if (!query) continue;
    const logicalKey = cueAnswerKey(sender);
    let prior = rows.find(r => r.coll === "setting" && r.logicalKey === logicalKey);
    let prev = prior ? read(prior.envelopeJson) : undefined;
    if (prev?.deviceId === config.deviceId && readCueAnswer(prev.payload?.value, query)) continue;
    try {
      const [allDrives, rawModes] = await Promise.all([
        ctx.repo.listConnectedStorages(ctx.accountId),
        ctx.repo.getAccountSetting(ctx.accountId, DRIVE_MODES_KEY),
      ]);
      const modes = objectValue(rawModes) as DriveModes;
      const sharedDrives = allDrives.filter(d => {
        if (d.status !== "active") return false;
        const key = portableDriveKey(d.provider, d.providerUid);
        return Boolean(key && credentialMode(modes, d.id, key) !== "local_override" && hasUsableCredential(d.provider, d.payload));
      });
      const sharedIds = new Set(sharedDrives.map(d => d.id));
      const drive = query.driveKey === undefined ? undefined : sharedDrives
        .find(d => portableDriveKey(d.provider, d.providerUid) === query.driveKey);
      const options = { ...ctx, storageId: drive?.id, allowedStorageIds: sharedIds, allowProxyStreams: false, nativePlayback: true, signal: config.signal };
      const checker = query.driveKey !== undefined && !drive ? null : await import("../cue/resource-check");
      const result = !checker ? null : query.mediaType === "movie"
        ? await checker.checkCueMovieResources({ ...options, target: query })
        : await checker.checkCueResources({ ...options, target: query });
      if (config.signal?.aborted) return changed;
      // Re-check TTL after async lookup so an expired query is never answered.
      if (!parseCueQuery(envelope.payload?.value, config.deviceId, now(), { strictKeys: true })) continue;
      const checkedAt = now();
      const matchedResult = result && "checkedAt" in result &&
        (query.driveKey === undefined ? result.driveKey === undefined : result.driveKey === query.driveKey)
        ? result
        : null;
      const wireReply = matchedResult
        ? {
            requestId: query.requestId,
            tmdbId: matchedResult.tmdbId,
            mediaType: matchedResult.mediaType,
            ...(matchedResult.mediaType === "movie" ? { seasonNumber: 0 } : {
              seasonNumber: matchedResult.seasonNumber, episodeNumber: matchedResult.episodeNumber, aired: matchedResult.aired,
            }),
            status: matchedResult.status,
            ...(matchedResult.fourKCount !== undefined ? { fourKCount: matchedResult.fourKCount } : {}),
            obtained: matchedResult.obtained,
            playable: matchedResult.playable,
            busy: matchedResult.busy,
            count: matchedResult.count,
            checkedAt,
            ...(query.driveKey !== undefined ? { driveKey: query.driveKey } : {}),
            ...(matchedResult.partial === true && matchedResult.status === "found" ? { partial: true as const } : {}),
          }
        : {
            requestId: query.requestId,
            tmdbId: query.tmdbId,
            mediaType: query.mediaType,
            seasonNumber: query.seasonNumber,
            ...(query.episodeNumber !== undefined ? { episodeNumber: query.episodeNumber } : {}),
            ...(query.driveKey !== undefined ? { driveKey: query.driveKey } : {}),
            error: result && !("checkedAt" in result) && result.status === "unknown_episode"
              ? "unknown_episode" as const
              : "unavailable" as const,
            checkedAt,
          };
      for (let attempt = 0; attempt < 3; attempt++) {
        if (config.signal?.aborted) return changed;
        const raw = await ctx.repo.getAccountSetting(ctx.accountId, CONFIG_KEY);
        if (!raw) break;
        let live: Record<string, unknown>;
        try { live = JSON.parse(raw) as Record<string, unknown>; }
        catch { break; }
        if (live.deviceId !== config.deviceId || live.configGeneration !== config.hostEpoch) return changed;
        if (attempt > 0) {
          prior = await ctx.repo.getSyncStateRecord?.({ accountId: ctx.accountId, coll: "setting", logicalKey }) ?? undefined;
          prev = prior ? read(prior.envelopeJson) : undefined;
        }
        const liveHlc = isHlc(live.hlc) ? live.hlc : undefined;
        const prevHlc = isHlc(prev?.hlc) ? prev.hlc : undefined;
        const clock = liveHlc && (!prevHlc || liveHlc > prevHlc) ? liveHlc : prevHlc;
        try {
          await commitRuntimeRecord({ ...ctx, expectedConfig: raw, coll: "setting", prior, remoteRev: prior?.remoteRev ?? 0,
            acknowledged: false, envelope: { logicalKey, deviceId: config.deviceId, deleted: false,
              hlc: advanceHlcLocal(clock, now(), config.deviceId), payload: { value: JSON.stringify(wireReply) } } });
          changed = true;
          handled++;
          break;
        } catch (error) {
          if (!(error instanceof SyncLocalRaceError) || attempt === 2) throw error;
        }
      }
    } catch (error) {
      if (error instanceof SyncLocalRaceError) continue;
      // Isolate single-viewer lookup failures so other viewers in the batch still get answered.
    }
  }
  return changed;
}
