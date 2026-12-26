import type { SyncBatchWrite } from "./client.js";
import { sealSyncRecord, type SyncEnvelope } from "./codec.js";
import { advanceHlcLocal, deriveEntityKey, progressLogicalKey, toMediaNamespace, type SyncCollection, type SyncMediaType } from "./identity.js";
import { installationNonce } from "./installation.js";
import type { CinemaKeys } from "./key.js";
import { buildMobileAcquireOrder, type MobileAcquireOrderInput } from "./mobile-helpers.js";

/** Viewer writes live under the authenticated slot. The host can project
 * them into the household progress view without granting cross-slot CAS. */
export type CinemaPreference = "preferred_language" | "quality_preference";
export const cinemaPreferenceKey = (slot: string, preference: CinemaPreference) => `personal:${slot}:${preference}`;
export const cinemaProgressKey = (slot: string, id: {
  mediaType: SyncMediaType; tmdbId: number; seasonNumber: number; episodeNumber: number;
}) => `personal:${slot}:${progressLogicalKey(toMediaNamespace(id.mediaType), id.tmdbId, id.seasonNumber, id.episodeNumber)}`;
export const cinemaRequestKey = (slot: string, requestId: string) => `request:${slot}:${requestId}`;

export async function cinemaRecord(keys: CinemaKeys, coll: SyncCollection, envelope: SyncEnvelope,
  expectedRev = 0): Promise<SyncBatchWrite> {
  const ek = await deriveEntityKey(keys.kId, coll, envelope.logicalKey);
  const ct = await sealSyncRecord(keys, { ...envelope, coll, ek, targetRev: expectedRev + 1 });
  return { coll, ek, expectedRev, deleted: envelope.deleted, hlc: envelope.hlc, device: envelope.deviceId, ct };
}

/** Immutable intent, never a claim or an execution receipt. Reuse the same
 * requestId after transport loss. The host issues its own acquire: ticket. */
export async function cinemaRequest(session: { keys: CinemaKeys; slot: string; hostEpoch: number },
  order: MobileAcquireOrderInput, now: number, requestId = installationNonce()) {
  if (typeof requestId !== "string" || !/^[\w-]{43}$/.test(requestId)) {
    throw new RangeError("Invalid cinema request identifier");
  }
  const built = buildMobileAcquireOrder(order);
  const { target } = built;
  const existingTitleId = order.existingTitleId?.trim();
  const normalizedOrder: MobileAcquireOrderInput = {
    op: built.op,
    driveKey: built.driveKey,
    ...(built.targetMode !== undefined ? { targetMode: built.targetMode } : {}),
    mediaType: target.mediaType,
    tmdbId: target.tmdbId,
    title: target.title,
    ...(target.seasonNumber !== undefined ? { seasonNumber: target.seasonNumber } : {}),
    ...(built.op === "track_series" && order.anchorSeasonNumber !== undefined && order.anchorSeasonNumber !== null
      ? { anchorSeasonNumber: order.anchorSeasonNumber } : {}),
    ...(target.seasonNumbers !== undefined ? { seasonNumbers: target.seasonNumbers } : {}),
    ...(built.op === "replace" && existingTitleId ? { existingTitleId } : {}),
    ...(target.replaceMessageId !== undefined ? { replaceMessageId: target.replaceMessageId } : {}),
    ...(target.episodeTags !== undefined ? { episodeTags: target.episodeTags } : {}),
    ...(built.note !== undefined ? { note: built.note } : {}),
  };
  const { slot, keys, hostEpoch } = session;
  return cinemaRecord(keys, "lease", { logicalKey: cinemaRequestKey(slot, requestId), deviceId: slot,
    hlc: advanceHlcLocal(null, now, slot), deleted: false,
    payload: { v: 1, kind: "request", requestId, requestedBy: slot, hostEpoch, order: normalizedOrder } });
}
