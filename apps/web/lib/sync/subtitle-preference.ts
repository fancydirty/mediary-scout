import { cinemaSubtitlePreferenceAt, normalizeSubtitleScopeKey, type LocalSubtitle, type WorkflowRepository } from "@media-track/workflow";
import {
  advanceHlcLocal, cinemaRecord, deriveBlobId, isHlc, subtitleLogicalKey,
  type CinemaDataClient, type DeviceGrant, type SubtitleTarget, type SyncBatchWrite, type SyncEnvelope,
} from "@media-track/workflow/sync";
import { isConfirmedSubtitleEnvelope, trackedSubtitleTarget } from "../subtitle-service";
import { CinemaError } from "./v2-access";

type HostContext = { repo: WorkflowRepository; accountId: string; grant: DeviceGrant; client: CinemaDataClient };
type SharedTrack = SyncEnvelope<Record<string, unknown>>;

// Only edit metadata on confirmed subtitle records, after verifying the blob.
// A new record or an unacknowledged local row is never a preference receipt.
export async function publishSubtitlePreference(ctx: HostContext, target: SubtitleTarget, hash: string, enabled: boolean,
  now: number, authorized: () => boolean) {
  const { accountId, repo, grant, client } = ctx;
  if (grant.role !== "host" || grant.slot !== grant.ownerSlot || !authorized()) throw new CinemaError("restricted", 403);
  if (!await trackedSubtitleTarget(repo, accountId, target)) return false;
  const { mediaType, tmdbId, seasonNumber, episodeCode } = target;
  const scope = normalizeSubtitleScopeKey(seasonNumber, episodeCode);
  const files = await repo.listLocalSubtitles!({ accountId, mediaType, tmdbId, seasonNumber });
  const rows = await Promise.all(files.filter(file => file.mediaType === mediaType && file.tmdbId === tmdbId &&
    normalizeSubtitleScopeKey(file.seasonNumber, file.episodeCode) === scope).map(async file => {
    const logicalKey = subtitleLogicalKey(mediaType, tmdbId, seasonNumber, file.episodeCode, file.sha256);
    const row = await repo.getSyncStateRecord!({ accountId, coll: "subtitle", logicalKey });
    if (!row || !isConfirmedSubtitleEnvelope(row, logicalKey)) return null;
    const envelope = JSON.parse(row.envelopeJson) as SharedTrack;
    const p = envelope.payload;
    if (!p || p.sha256 !== file.sha256 || p.media_type !== mediaType || Number(p.tmdb_id) !== tmdbId ||
        Number(p.season_number) !== seasonNumber || p.episode_code !== file.episodeCode || !isHlc(envelope.hlc)) return null;
    return { file, envelope, rev: row.remoteRev, at: cinemaSubtitlePreferenceAt(envelope, file) };
  }));
  const chosen = rows.find(row => row?.file.sha256 === hash && row.file.episodeCode === episodeCode);
  if (!chosen || !authorized() || !await client.headBlob(await deriveBlobId(grant.keys.kId, hash))) return false;
  const next = Math.max(now, ...rows.map(row => (row?.at ?? 0) + 1));
  const updates: SyncBatchWrite[] = [];
  for (const row of rows) {
    if (!row || (!enabled && row !== chosen) || (!!row.at === (enabled && row === chosen))) continue;
    const payload = { ...row.envelope.payload };
    if (enabled && row === chosen) payload.cinema_preferred_at = next;
    else delete payload.cinema_preferred_at;
    updates.push(await cinemaRecord(grant.keys, "subtitle", {
      logicalKey: row.envelope.logicalKey, deviceId: grant.slot, deleted: false,
      hlc: advanceHlcLocal(row.envelope.hlc, now, grant.slot), payload,
    }, row.rev));
  }
  if (!authorized()) throw new CinemaError("partition_changed", 403);
  if (!updates.length) return true;
  const reply = await client.pushBatch(updates, grant.incarnation);
  return reply.incarnation === grant.incarnation && reply.results.length === updates.length &&
    reply.results.every((result, i) => result.ok && result.rev === updates[i]!.expectedRev + 1);
}
