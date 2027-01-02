import { parsePikPakUid } from "../pikpak-portable.js";
import { sanitizeCredentialForSync, type DrivePayload } from "./drive.js";
import { driveLogicalKey } from "./identity.js";
import { canonicalJsonStringify } from "./json.js";
import { authorReplicaRecordInTransaction, type ReplicaStore } from "./replica.js";

export type SyncedDriveCredential = { credentialEpoch: number } & (
  | { provider: "115" | "quark" | "uc"; cookie: string }
  | { provider: "123"; token: string }
  | { provider: "pikpak"; accessToken: string }
  | { provider: "guangya"; accessToken: string; refreshToken: string; deviceId?: string }
  | { provider: "tianyi"; accessToken: string; refreshToken?: string }
);

type Fields = Record<string, unknown>;
const asObject = (value: unknown): Fields | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : null;
const credentialString = (value: unknown): string => typeof value === "string" && !/[\r\n\0]/.test(value) ? value.trim() : "";
const validEpoch = (value: number) => Number.isSafeInteger(value) && value >= 0;
const cookieOnly = (raw: string) => credentialString(raw.replace(/^\s*Cookie:\s*/i, ""));

/** Return only what the playback client may use. In particular, a session
 * signed for a different Tianyi device/network and stream cookies never enter
 * this credential, even if a legacy peer put them in the wire payload. */
export function parseSyncedDriveCredential(payload: DrivePayload): SyncedDriveCredential | null {
  const { provider, credential: raw, credentialEpoch } = payload;
  if (typeof raw !== "string" || !raw.trim() || !validEpoch(credentialEpoch)) return null;
  const identity = { credentialEpoch };
  let parsed: Fields;
  try {
    const clean = sanitizeCredentialForSync(provider, raw);
    const cookieProvider = provider === "115" || provider === "quark" || provider === "uc";
    parsed = cookieProvider && !/^[{[\"]/.test(clean.trimStart()) ? { cookie: clean } : asObject(JSON.parse(clean)) ?? {};
  } catch {
    return null;
  }
  switch (provider) {
    case "115": case "quark": case "uc": {
      const cookie = typeof parsed.cookie === "string" ? cookieOnly(parsed.cookie) : "";
      return cookie ? { ...identity, provider, cookie } : null;
    }
    case "123": {
      const token = credentialString(parsed.token);
      return token ? { ...identity, provider, token } : null;
    }
    case "pikpak": {
      // The host alone consumes the rotating grant. On 401 the player asks
      // for a newer replica before attempting playback again.
      const accessToken = credentialString(parsed.accessToken);
      return accessToken && parsePikPakUid(accessToken) === payload.providerUid ? { ...identity, provider, accessToken } : null;
    }
    case "guangya": case "tianyi": {
      const accessToken = credentialString(parsed.accessToken);
      const refreshToken = credentialString(parsed.refreshToken);
      if (!accessToken) return null;
      if (provider === "tianyi") return { ...identity, provider, accessToken, ...(refreshToken ? { refreshToken } : {}) };
      const deviceId = credentialString(parsed.deviceId);
      return refreshToken ? { ...identity, provider, accessToken, refreshToken, ...(deviceId ? { deviceId } : {}) } : null;
    }
  }
  return null;
}

export interface DriveTokenRotation { accessToken: string; refreshToken?: string; }
export type DriveRotationResult = { status: "rotated"; epoch: number } | { status: "superseded"; epoch: number | null };

/** The outer epoch decides CRDT precedence. Web also reads the inner epoch
 * when it projects credentials back into its local drive table. Update both
 * and advance the replica clock under the same write lock. */
export function authorDriveCredentialRotation(input: {
  store: ReplicaStore; driveKey: string; expectedEpoch: number; deviceId: string; nowMs?: number; rotated: DriveTokenRotation;
  /** Check the initiating credential as well: concurrent peers can tie on epoch. */
  expectedCredential: SyncedDriveCredential;
}): Promise<DriveRotationResult> {
  const { store, driveKey, expectedEpoch, expectedCredential, rotated, ...author } = input;
  if (!validEpoch(expectedEpoch) || expectedEpoch === Number.MAX_SAFE_INTEGER) throw new RangeError("Invalid drive rotation epoch");
  if (!expectedCredential) throw new TypeError("Drive rotation needs its initiating credential");
  return store.write(async writer => {
    const row = await writer.getRecord("drive", driveKey);
    const payload = row?.envelope.payload;
    if (!payload || row.envelope.deleted || payload.credentialEpoch !== expectedEpoch) {
      return { status: "superseded", epoch: payload?.credentialEpoch ?? null };
    }
    const current = parseSyncedDriveCredential(payload);
    if (canonicalJsonStringify(current) !== canonicalJsonStringify(expectedCredential)) {
      return { status: "superseded", epoch: payload.credentialEpoch };
    }
    if (!current || (current.provider !== "guangya" && current.provider !== "tianyi") ||
        driveLogicalKey(payload.provider, payload.providerUid) !== driveKey) throw new TypeError("Drive cannot rotate synced tokens");
    const accessToken = credentialString(rotated.accessToken);
    const refreshToken = rotated.refreshToken !== undefined ? credentialString(rotated.refreshToken) : current.refreshToken;
    if (!accessToken || (rotated.refreshToken !== undefined && !refreshToken) ||
        (current.provider === "guangya" && !refreshToken)) throw new TypeError("Invalid rotated drive tokens");
    const raw = asObject(JSON.parse(payload.credential!))!;
    const epoch = expectedEpoch + 1;
    const credential = canonicalJsonStringify({ ...raw, accessToken, ...(refreshToken ? { refreshToken } : {}),
      meta: { ...asObject(raw.meta), credentialEpoch: epoch },
    });
    // Successful rotation replaces the credential that was frozen.
    const { frozen: _priorHealth, ...drive } = payload;
    await authorReplicaRecordInTransaction(writer, {
      ...author, coll: "drive", logicalKey: driveKey, payload: { ...drive, credentialEpoch: epoch, credential },
    });
    return { status: "rotated", epoch };
  });
}
