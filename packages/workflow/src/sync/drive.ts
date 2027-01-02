import type { SyncEnvelope, SyncVersion } from "./codec.js";
import { canonicalJsonStringify } from "./json.js";

const SYNC_DRIVE_PROVIDERS = ["115", "123", "quark", "uc", "guangya", "tianyi", "pikpak"] as const;
export type SyncDriveProvider = typeof SYNC_DRIVE_PROVIDERS[number];
export const isSyncDriveProvider = (provider: string): provider is SyncDriveProvider =>
  (SYNC_DRIVE_PROVIDERS as readonly string[]).includes(provider);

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
  frozen?: boolean;
}

function stripStreamCookie(cookie: string): string {
  const pairs = cookie.replace(/^\s*Cookie:\s*/i, "").split(";").map(pair => pair.trim()).filter(Boolean);
  if (/[\r\n]/.test(cookie) || pairs.some(pair => !/^[\w!#$%&'*+.^`|~\-]+[ \t]*=/.test(pair))) {
    throw new TypeError("Expected a sync Cookie header");
  }
  return pairs.filter(pair => !/^__puus\s*=/.test(pair)).join("; ");
}

function cookieCredentialForSync(parsed: object): string {
  const { cookie, meta } = parsed as { cookie?: unknown; meta?: unknown };
  if (typeof cookie !== "string" || !Object.prototype.hasOwnProperty.call(parsed, "cookie")) throw new TypeError("Expected a sync cookie credential");
  // Quark/UC bindings use only a Cookie header. Do not sync alternate or
  // streaming credentials hidden among arbitrary JSON fields or metadata.
  const metadata = meta && typeof meta === "object" ? meta as Record<string, unknown> : {};
  const connectedAt = typeof metadata.connectedAt === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(metadata.connectedAt) ? metadata.connectedAt : undefined;
  const credentialEpoch = typeof metadata.credentialEpoch === "number" &&
    Number.isSafeInteger(metadata.credentialEpoch) && metadata.credentialEpoch >= 0 ? metadata.credentialEpoch : undefined;
  return canonicalJsonStringify({ cookie: stripStreamCookie(cookie),
    ...(connectedAt !== undefined || credentialEpoch !== undefined ? { meta: { connectedAt, credentialEpoch } } : {}),
  });
}

/** Sanitizes an explicitly opted-in credential. Deciding whether to sync it is the adapter's job. */
export function sanitizeCredentialForSync(provider: SyncDriveProvider, raw: string): string {
  if (provider !== "quark" && provider !== "uc" && provider !== "tianyi" && provider !== "pikpak") return raw;
  if ((provider === "quark" || provider === "uc") && !/^[{[\"]/.test(raw.trimStart())) return stripStreamCookie(raw);
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new TypeError("Invalid sync credential JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new TypeError("Expected a sync credential object");
  if (provider === "pikpak") {
    // Only the encrypted drive record carries the pair for a host handoff.
    // Never copy a device grant, verifier, id_token or incidental login data.
    const { accessToken, refreshToken, meta } = parsed as { accessToken?: unknown; refreshToken?: unknown; meta?: { credentialEpoch?: unknown } };
    if (typeof accessToken !== "string" || typeof refreshToken !== "string" ||
        !accessToken.trim() || !refreshToken.trim() || /[\r\n\0]/.test(accessToken + refreshToken)) {
      throw new TypeError("Invalid PikPak credential");
    }
    const epoch = meta?.credentialEpoch;
    return canonicalJsonStringify({ accessToken, refreshToken,
      ...(typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0 && { meta: { credentialEpoch: epoch } }) });
  }
  if (provider !== "tianyi") return cookieCredentialForSync(parsed);
  function scrub(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(scrub);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).flatMap(([key, field]) => {
      if (/^(?:sessionKey|sessionSecret|familySessionKey|familySessionSecret)$/i.test(key)) return [];
      return [[key, scrub(field)]];
    }));
  }
  return canonicalJsonStringify(scrub(parsed));
}

export function sanitizeDrivePayload(payload: DrivePayload): DrivePayload {
  if (!payload || typeof payload !== "object" || !isSyncDriveProvider((payload as { provider?: string }).provider ?? "")) {
    return payload;
  }
  const { provider, providerUid, label, rootCid, moviesCid, tvCid, animeCid, createdAt, credentialEpoch, credential } = payload;
  return { provider, providerUid, label, rootCid, moviesCid, tvCid, animeCid, createdAt, credentialEpoch,
    ...(payload.frozen === true ? { frozen: true } : {}),
    ...(credential === undefined ? {} : { credential: credential === null ? null : sanitizeCredentialForSync(provider, credential) }) };
}

export function sanitizeDriveEnvelope(envelope: SyncEnvelope): SyncEnvelope<DrivePayload> {
  const { payload, deleted, mergeState, ...rest } = envelope;
  const clean = (value: unknown, tombstone: boolean) =>
    tombstone || value === null ? null : sanitizeDrivePayload(value as DrivePayload);
  const nextPayload = clean(payload, deleted);
  const nextMerge = mergeState?.map((v): SyncVersion<DrivePayload> => {
    const p = clean(v.payload, v.deleted);
    return p === v.payload ? (v as SyncVersion<DrivePayload>) : { ...v, payload: p };
  });
  if (nextPayload === payload && (!nextMerge || nextMerge.every((v, i) => v === mergeState![i]))) {
    return envelope as SyncEnvelope<DrivePayload>;
  }
  return { ...rest, deleted, payload: nextPayload, ...(nextMerge ? { mergeState: nextMerge } : {}) };
}
