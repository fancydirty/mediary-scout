import { bytesToBase64Url } from "./key.js";

export const SYNC_COLLECTIONS = [
  "title", "season", "episode", "copy", "progress", "subtitle", "workspace", "muse_msg", "muse_thread",
  "muse_space", "memory", "user_memory", "rejected", "source", "dead_link", "msg", "connector",
  "connector_secret", "drive", "setting", "lease", "device",
] as const;
export const MAX_GROUP_DEVICES = 5;
export type SyncCollection = typeof SYNC_COLLECTIONS[number];
export type MediaNamespace = "movie" | "tv";
export type SyncMediaType = MediaNamespace | "anime";

export function isSyncCollection(value: unknown): value is SyncCollection {
  return typeof value === "string" && (SYNC_COLLECTIONS as readonly string[]).includes(value);
}

const JOINED = new Set<SyncCollection>(["title", "season", "episode", "copy", "progress", "workspace", "drive", "msg", "device"]);
export const isJoinedSyncCollection = (coll: SyncCollection) => JOINED.has(coll);

export function toMediaNamespace(mediaType: SyncMediaType): MediaNamespace {
  return mediaType === "anime" ? "tv" : mediaType;
}

export function driveLogicalKey(provider: string, providerUid: string): string {
  if (!provider.trim() || !providerUid.trim()) throw new TypeError("Empty drive identity");
  return `${provider.trim()}:${providerUid.trim()}`;
}
export const titleLogicalKey = (ns: MediaNamespace, tmdbId: number | string) => `${ns}:${tmdbId}`;
export const seasonLogicalKey = (ns: MediaNamespace, tmdbId: number | string, seasonNumber: number, driveKey: string) =>
  `${titleLogicalKey(ns, tmdbId)}:s${seasonNumber}:${driveKey}`;
export const episodeLogicalKey = seasonLogicalKey;
export const copyLogicalKey = (ns: MediaNamespace, tmdbId: number | string, seasonNumber: number, driveKey: string, episodeCode: string) =>
  `${seasonLogicalKey(ns, tmdbId, seasonNumber, driveKey)}:${episodeCode}`;
export const progressLogicalKey = (ns: MediaNamespace, tmdbId: number | string, seasonNumber: number, episodeNumber: number) =>
  `${titleLogicalKey(ns, tmdbId)}:s${seasonNumber}:e${episodeNumber}`;
export const subtitleLogicalKey = (mediaType: SyncMediaType, tmdbId: number | string, seasonNumber: number, episodeCode: string, sha256Lower: string) =>
  `${mediaType}:${tmdbId}:s${mediaType === "movie" ? 0 : seasonNumber}:${mediaType === "movie" ? "MOVIE" : episodeCode}:${sha256Lower}`;

export const workspaceLogicalKey = (path: string) => path;
export const museMsgLogicalKey = (id: string) => id;
export const museThreadLogicalKey = () => "default" as const;
export const museSpaceLogicalKey = (slug: string) => slug;
export const memoryLogicalKey = (scope: string, titleKey: string, name: string) => `${scope}:${titleKey}:${name}`;
export const userMemoryLogicalKey = (key: string) => key;
export const rejectedLogicalKey = (id: string) => id;
export const sourceLogicalKey = (driveKey: string | null | undefined, titleKey: string, episode: number | string) => `${driveKey || "unbound"}:${titleKey}:${episode}`;
export const deadLinkLogicalKey = (key: string) => key;
export const msgLogicalKey = (id: string) => id;
export const connectorLogicalKey = (id: string) => id;
export const connectorSecretLogicalKey = (id: string) => id;
export const settingLogicalKey = (key: string) => key;
export const leaseLogicalKey = (purpose: string) => purpose;
export const deviceLogicalKey = (deviceId: string) => deviceId;

export function acquireTicketLogicalKey(driveKey: string, titleKey: string): string {
  if (typeof driveKey !== "string" || !driveKey || /[\s\0]/.test(driveKey) ||
      typeof titleKey !== "string" || /[\s\0]/.test(titleKey) || !/^(?:movie|tv):[1-9]\d*$/.test(titleKey)) {
    throw new TypeError("Invalid acquisition ticket identity");
  }
  return `acquire:${driveKey}:${titleKey}`;
}

const utf8 = new TextEncoder();
async function opaqueId(kId: CryptoKey, text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.sign("HMAC", kId, utf8.encode(text));
  return bytesToBase64Url(new Uint8Array(digest));
}
export const deriveEntityKey = (kId: CryptoKey, coll: SyncCollection, logicalKey: string) => opaqueId(kId, `${coll}:${logicalKey}`);
export const deriveBlobId = (kId: CryptoKey, sha256Lower: string) => opaqueId(kId, `blob:${sha256Lower}`);
export const deriveDeviceSlot = (kId: CryptoKey, deviceId: string): Promise<string> => opaqueId(kId, `slot:${deviceId}`);

export type Hlc = string;
const HLC = /^(\d{15})-([0-9a-f]{4})-([0-9a-z]{8})$/;
const MAX_WALL = 999_999_999_999_999;

export function isHlc(value: unknown): value is Hlc {
  return typeof value === "string" && HLC.test(value);
}

export function deviceShortId(deviceId: string): string {
  return deviceId.toLowerCase().replace(/[^0-9a-z]/g, "").slice(0, 8).padEnd(8, "0");
}

function parseHlc(hlc: Hlc | null | undefined): [number, number] {
  if (hlc == null) return [-1, -1];
  const match = HLC.exec(hlc);
  if (!match) throw new TypeError("Invalid hybrid logical clock");
  return [Number(match[1]), Number.parseInt(match[2]!, 16)];
}

export function compareHlc(a: Hlc, b: Hlc): -1 | 0 | 1 {
  return a < b ? -1 : a > b ? 1 : 0;
}

function tick(local: Hlc | null | undefined, remote: Hlc | null, nowMs: number, deviceId: string): Hlc {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > MAX_WALL) throw new RangeError("Invalid clock time");
  const [localWall, localCount] = parseHlc(local);
  const [remoteWall, remoteCount] = parseHlc(remote);
  let wall = Math.max(nowMs, localWall, remoteWall);
  let counter = 1 + Math.max(wall === localWall ? localCount : -1, wall === remoteWall ? remoteCount : -1);
  if (counter > 0xffff) {
    wall++;
    counter = 0;
  }
  if (wall > MAX_WALL) throw new RangeError("Hybrid logical clock exhausted");
  return `${String(wall).padStart(15, "0")}-${counter.toString(16).padStart(4, "0")}-${deviceShortId(deviceId)}`;
}

export const advanceHlcLocal = (prevHlc: Hlc | null | undefined, nowMs: number, deviceId: string) =>
  tick(prevHlc, null, nowMs, deviceId);
export const receiveHlcRemote = (localHlc: Hlc | null | undefined, remoteHlc: Hlc, nowMs: number, deviceId: string) =>
  tick(localHlc, remoteHlc, nowMs, deviceId);
