import type { SyncEnvelope } from "./codec.js";
import { canonicalJsonStringify } from "./json.js";

export type SyncDriveProvider = "quark" | "uc" | "tianyi" | "guangya" | "115" | "123";
export interface DrivePayload {
  provider: SyncDriveProvider;
  providerUid: string;
  label: string;
  rootCid: string | null;
  moviesCid: string | null;
  tvCid: string | null;
  animeCid: string | null;
  createdAt: string;
  credentialEpoch: number;
  credential?: string | null;
}

const STREAM_HEADERS = /^(?:headers|(?:stream|streaming|playback|download)(?:request)?headers)$/i;
function stripStreamCookie(cookie: string): string {
  return cookie.replace(/^\s*Cookie:\s*/i, "").split(";").map(pair => pair.trim())
    .filter(pair => pair && !/^__puus\s*=/.test(pair)).join("; ");
}

/** Sanitizes an explicitly opted-in credential. Deciding whether to sync it is the adapter's job. */
export function sanitizeCredentialForSync(provider: SyncDriveProvider, raw: string): string {
  if (provider !== "quark" && provider !== "uc" && provider !== "tianyi") return raw;
  if (provider !== "tianyi" && !/^[{[\"]/.test(raw.trimStart())) return stripStreamCookie(raw);
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new TypeError("Invalid sync credential JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new TypeError("Expected a sync credential object");
  function scrub(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(scrub);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).flatMap(([key, field]) => {
      if (provider === "tianyi" ? /^(?:sessionKey|sessionSecret|familySessionKey|familySessionSecret)$/i.test(key)
        : STREAM_HEADERS.test(key.replace(/[_-]/g, "")) || key === "__puus") return [];
      if (provider !== "tianyi" && key.toLowerCase() === "cookie" && typeof field === "string") return [[key, stripStreamCookie(field)]];
      return [[key, scrub(field)]];
    }));
  }
  return canonicalJsonStringify(scrub(parsed));
}

export function sanitizeDrivePayload(payload: DrivePayload): DrivePayload {
  const { provider, providerUid, label, rootCid, moviesCid, tvCid, animeCid, createdAt, credentialEpoch, credential } = payload;
  return { provider, providerUid, label, rootCid, moviesCid, tvCid, animeCid, createdAt, credentialEpoch,
    ...(credential === undefined ? {} : { credential: credential === null ? null : sanitizeCredentialForSync(provider, credential) }) };
}

export function sanitizeDriveEnvelope({ payload, deleted, mergeState, ...envelope }: SyncEnvelope): SyncEnvelope<DrivePayload> {
  const clean = (value: unknown, tombstone: boolean) =>
    tombstone || value === null ? null : sanitizeDrivePayload(value as DrivePayload);
  return { ...envelope, deleted, payload: clean(payload, deleted),
    ...(mergeState ? { mergeState: mergeState.map(v => ({ ...v, payload: clean(v.payload, v.deleted) })) } : {}) };
}
