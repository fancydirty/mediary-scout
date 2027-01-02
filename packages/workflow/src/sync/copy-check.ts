import { cinemaRecord } from "./cinema-records.js";
import { advanceHlcLocal } from "./identity.js";
import { openSyncRecord } from "./codec.js";
import type { CinemaDataClient, DeviceGrant } from "./v2-client.js";

// At most one small, replaceable hint per provider per seat. A viewer never
// supplies a URL, credentials, a status transition or a directory to scan.
export const COPY_CHECK_PREFIX = "copy-check:v1:";
export const COPY_CHECK_TTL = 600_000;
export const copyCheckKey = (slot: string, provider: string) => COPY_CHECK_PREFIX + slot + ":" + provider;
export type CopyCheckTarget = { copyKey: string; fileId: string };
export type CopyCheck = CopyCheckTarget & { v: 1; hostId: string; hostEpoch: number; sentAt: number };

export function copyCheckAddress(key: string) {
  const match = /^(movie|tv):([1-9]\d{0,14}):s(\d{1,4}):((115|123|uc|quark|tianyi|guangya|pikpak):[\w.@+-]{1,180}):((?:S\d{1,4})?E\d{1,5}|MOVIE)$/.exec(key);
  if (!match) return null;
  const [, type, id, season, driveKey, provider, episodeCode] = match;
  return { type, tmdbId: Number(id), seasonNumber: Number(season), driveKey: driveKey!, provider: provider!, episodeCode: episodeCode! };
}

export function readCopyCheck(value: unknown, key: string, slot: string, hostId: string | null, hostEpoch: number, now: number): CopyCheck | null {
  if (!hostId || hostId === slot || !value || typeof value !== "object" || Array.isArray(value)) return null;
  const p = value as CopyCheck;
  if (p.v !== 1 || p.hostId !== hostId || p.hostEpoch !== hostEpoch || !Number.isSafeInteger(p.sentAt) ||
      p.sentAt > now + 5000 || p.sentAt <= now - COPY_CHECK_TTL || typeof p.copyKey !== "string" || p.copyKey.length > 256 ||
      typeof p.fileId !== "string" || !/^[\w.-]{1,160}$/.test(p.fileId) || Object.keys(p).length !== 6) return null;
  const address = copyCheckAddress(p.copyKey);
  return address && key === copyCheckKey(slot, address.provider) ? p : null;
}

/** Best effort only. Deduplicate before the network, including concurrent
 * opens. One CAS retry may supersede an older hint but never a newer one. */
export class CopyCheckSender {
  private readonly recent = new Map<string, CopyCheck>();
  async send(grant: Pick<DeviceGrant, "slot" | "ownerSlot" | "hostEpoch" | "keys" | "incarnation">,
    client: Pick<CinemaDataClient, "putRecord">, target: CopyCheckTarget, now: number, guard: () => void) {
    const { slot, ownerSlot, hostEpoch, keys, incarnation } = grant;
    const address = copyCheckAddress(target.copyKey);
    if (!address || !ownerSlot) return false;
    const logicalKey = copyCheckKey(slot, address.provider);
    const pending = readCopyCheck({ v: 1, hostId: ownerSlot, hostEpoch, sentAt: now, ...target },
      logicalKey, slot, ownerSlot, hostEpoch, now);
    if (!pending) return false;
    const prior = this.recent.get(address.provider);
    const limited = (p: CopyCheck) => p.hostId === ownerSlot && p.hostEpoch === hostEpoch &&
      (now - p.sentAt < 15_000 || (p.fileId === pending.fileId && p.copyKey === pending.copyKey && now - p.sentAt < COPY_CHECK_TTL));
    if (prior && limited(prior)) return false;
    this.recent.set(address.provider, pending);
    let rev = 0, hlc = advanceHlcLocal(null, now, slot);
    let delivered = false;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const row = await cinemaRecord(keys, "setting", { deviceId: slot, logicalKey, deleted: false, hlc, payload: pending }, rev);
        guard();
        const ack = await client.putRecord("setting", row.ek, row, incarnation);
        if (ack.ok) {
          delivered = true;
          return true;
        }
        if (!ack.conflict || ack.conflict.device !== slot) return false;
        const previous = await openSyncRecord(keys, { ...ack.conflict, coll: "setting", ek: row.ek });
        const last = readCopyCheck(previous.payload, logicalKey, slot, ownerSlot, hostEpoch, now);
        if (last && (last.sentAt >= now || limited(last))) return false;
        rev = ack.conflict.rev;
        hlc = advanceHlcLocal(previous.hlc, now, slot);
      }
      return false;
    } finally {
      if (!delivered && this.recent.get(address.provider) === pending) {
        this.recent.delete(address.provider);
      }
    }
  }
}
