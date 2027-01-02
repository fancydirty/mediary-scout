import { withRequestTimeout } from "../fetch-with-timeout.js";
import { frameSubtitleUpload, SUBTITLE_INBOX_MAX } from "./subtitle.js";
import { readResponseBytes } from "../web-response.js";
import { MAX_GROUP_DEVICES, type SyncCollection } from "./identity.js";
import type { Surface } from "./access.js";
import {
  MAX_ENCRYPTED_BLOB_BYTES, MAX_READ_PAGE_BYTES, SYNC_BATCH_LIMIT, SYNC_READ_PAGE_LIMIT, SYNC_ERROR_CODES, SyncHttpError, type SyncWrite, type SyncVaultStatus,
  type SyncBatchResult, type SyncBatchWrite, type SyncChangesPage, type SyncErrorCode, type SyncSingleWriteResult,
} from "./client.js";
import {
  startLeaseClock, verifyDeviceLease, type LeaseAnchor, type LeaseBinding, type LeaseClock, type LeasePublicKeys,
  type SignedDeviceLease, type VerifiedDeviceLease,
} from "./device-lease.js";
import {
  bindInstallation, cinemaProofFields, installationNonce, type CinemaIdentity, type InstallationProof, type NativeInstallationSigner,
} from "./installation.js";
import { base64UrlToBytes, deriveCinemaKeys, sha256Hex, type CinemaKeys } from "./key.js";

export const MEDIARY_CLIENT_PROTOCOL = 1;
type NativeSurface = Exclude<Surface, "portal">;
type Purpose = "login" | "switch_host" | "wipe_cinema" | "delete_account";
export interface CinemaSnapshot {
  accountId: string; incarnation: string; hostEpoch: number; ownerSlot: string | null; ready: boolean;
}
export interface CinemaAccount {
  surface: NativeSurface; accountState: string; serverTime: number; passEnd: number;
  /** Optional display metadata on desktop/NAS control sessions. Never a lease. */
  trialEndsAt?: number;
  rights: { mayBill: boolean; mayRequestOwnDeletion: boolean };
  email?: string; sessionExpiresAt?: number; purgeAt?: number | null;
  sessionToken?: string; actionChallenge?: string; revision?: number; cinema?: CinemaSnapshot;
}
export interface OtpChallenge { challengeId: string; expiresAt: number; resendAt: number; scope?: string }
export interface CinemaIntent { cinemaIntent: string; expiresAt: number; purpose: "switch_host" | "wipe_cinema" }
export interface AccountDeletionIntent {
  deletionIntent: string; operationId: string; receipt: string; revision: number; expiresAt: number;
}
interface Grant extends CinemaIdentity {
  vaultId: string; deviceId: string; role: LeaseBinding["role"]; generation: string; ownerSlot: string; ready: boolean;
  deviceSessionToken: string; sessionEnd: number; serverTime: number; lease: SignedDeviceLease; masterKey: string;
}
export interface DeviceGrant extends Grant {
  account?: CinemaAccount;
  keys: CinemaKeys; verifiedLease: VerifiedDeviceLease; anchor: LeaseAnchor | null;
}
export interface DeviceStatus {
  passEnd?: number;
  accountState: "needs_host" | "expired" | "preparing"; role: LeaseBinding["role"]; hostEpoch: number;
  ownerSlot: string | null; incarnation: string; ready: boolean; serverTime: number;
}
export type Kind = NativeSurface | "tv";
export interface CinemaRoster {
  serverTime: number; hostEpoch: number; ownerSlot: string | null; maxDevices: number;
  devices: { slot: string; kind: Kind; role: LeaseBinding["role"]; createdAt: number; lastSeenAt: number; ownerVerified?: boolean }[];
}
export type TvPairingLookup = { userCode: string; pairId?: never } | { pairId: string; userCode?: never };
export interface TvPairingPreview {
  pairId: string; deviceName: string; checkDigits: string; expiresAt: number; serverTime: number;
  reviewTag: string; maxDevices: typeof MAX_GROUP_DEVICES; existingSlot: string | null;
  devices: (Omit<CinemaRoster["devices"][number], "ownerVerified"> & { replaceable: boolean })[];
}
export interface TvPairingDecision {
  pairId: string; reviewTag: string; decision: "approve" | "deny"; replaceSlot: string | null;
}
type Existing = CinemaSnapshot & { existing: true };
export interface V2Options {
  installation: InstallationProof | NativeInstallationSigner;
  surface: NativeSurface;
  audience: "sync-test" | "sync";
  publicKeys: LeasePublicKeys;
  transport?: typeof fetch;
  /** Native distribution channel, independent of the installed device role. */
  platform?: "ios" | "android";
  scope?: string;
  clock?: () => LeaseClock;
  timeFloor?: () => number;
}
export interface CinemaDataClient {
  readonly vaultId: string;
  readonly managedDevice: string;
  status(): Promise<SyncVaultStatus>;
  changes(since?: number, limit?: number): Promise<SyncChangesPage>;
  pushBatch(items: readonly SyncBatchWrite[], expectedIncarnation?: string | null): Promise<SyncBatchResult>;
  putRecord(coll: SyncCollection, ek: string, write: SyncWrite, expectedIncarnation?: string | null): Promise<SyncSingleWriteResult>;
  deleteRecord(coll: SyncCollection, ek: string, write: Omit<SyncWrite, "deleted">, expectedIncarnation?: string | null): Promise<SyncSingleWriteResult>;
  request(item: SyncBatchWrite): Promise<SyncSingleWriteResult>;
  headBlob(id: string): Promise<boolean>;
  getBlob(id: string): Promise<Uint8Array>;
  putBlob(id: string, bytes: Uint8Array): Promise<{ ok: true; sizeBytes: number; serverTime: number }>;
  deleteBlob(id: string): Promise<{ ok: true; deleted: boolean; serverTime: number }>;
}
export interface CinemaSubtitleInbox {
  putSubtitleUpload(id: string, record: SyncBatchWrite, ciphertext: Uint8Array): Promise<SyncSingleWriteResult>;
  takeSubtitleUpload(id: string): Promise<Uint8Array>;
}
type Action = {
  token?: string; identity?: CinemaIdentity; body?: unknown; binary?: Uint8Array; cas?: boolean;
  challenge?: string; nextNonce?: string;
};
const matchesNonce = (challenge: unknown, nonce: string): challenge is string =>
  typeof challenge === "string" && challenge.length <= 220 && /^[\w.-]+$/.test(challenge) && challenge.split(".")[1] === nonce;
const text = new TextDecoder("utf-8", { fatal: true });
const opaque = (value: string) => {
  if (!/^[\w-]{43}$/.test(value)) throw new TypeError("Invalid opaque identifier");
  return value;
};
const malformed = () => new TypeError("Invalid cinema response");
const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isDeviceState = (value: unknown): value is DeviceStatus["accountState"] =>
  value === "needs_host" || value === "expired" || value === "preparing";
const isRole = (value: unknown): value is LeaseBinding["role"] =>
  value === "host" || value === "viewer" || value === "standby";

export function resolveSyncOrigin(audience: "sync-test" | "sync"): string {
  if (audience !== "sync-test" && audience !== "sync") throw new TypeError("Missing sync environment");
  return audience === "sync-test" ? "https://sync-test.mediaryscout.app" : "https://sync.mediaryscout.app";
}

function assertCinemaSnapshot(value: unknown): asserts value is Existing {
  if (!value || typeof value !== "object") throw malformed();
  const s = value as Record<string, unknown>;
  if (s.existing !== true || !nonEmptyString(s.accountId) || !nonEmptyString(s.incarnation) ||
      typeof s.hostEpoch !== "number" || !Number.isSafeInteger(s.hostEpoch) || s.hostEpoch <= 0 ||
      (s.ownerSlot !== null && !nonEmptyString(s.ownerSlot)) || typeof s.ready !== "boolean") {
    throw malformed();
  }
}

function assertDeviceStatus(value: unknown): asserts value is DeviceStatus {
  if (!value || typeof value !== "object") throw malformed();
  const s = value as Record<string, unknown>;
  if (!isDeviceState(s.accountState) || !isRole(s.role) ||
      typeof s.hostEpoch !== "number" || !Number.isSafeInteger(s.hostEpoch) || s.hostEpoch < 0 ||
      (s.ownerSlot !== null && !nonEmptyString(s.ownerSlot)) ||
      !nonEmptyString(s.incarnation) || typeof s.ready !== "boolean" ||
      typeof s.serverTime !== "number" || !Number.isSafeInteger(s.serverTime) ||
      (s.passEnd !== undefined && (typeof s.passEnd !== "number" || !Number.isSafeInteger(s.passEnd)))) {
    throw malformed();
  }
}

export const NATIVE_CONTROL_SESSION_MS = 30 * 86_400_000;

const isControlToken = (value: unknown): value is string => typeof value === "string" && /^ms2_[\w-]{43}$/.test(value);

function controlAccount(account: CinemaAccount, surface: NativeSurface) {
  if (surface === "mobile" || !Number.isSafeInteger(account.trialEndsAt) || account.trialEndsAt! <= 0) {
    delete account.trialEndsAt;
  }
  return account;
}

function assertGrantAccount(value: unknown, surface: NativeSurface, grant: Grant, lease: VerifiedDeviceLease): asserts value is CinemaAccount {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw malformed();
  const a = value as CinemaAccount;
  if (a.surface !== surface || !isControlToken(a.sessionToken) || !nonEmptyString(a.email) || !a.email.trim() ||
      typeof grant.ready !== "boolean" || !nonEmptyString(grant.ownerSlot) ||
      a.accountState !== (grant.ready ? "active" : "preparing") || a.passEnd !== lease.passEnd ||
      !Number.isSafeInteger(a.serverTime) || a.serverTime < 0 || a.serverTime > lease.iat ||
      typeof a.sessionExpiresAt !== "number" || !Number.isSafeInteger(a.sessionExpiresAt) || a.sessionExpiresAt <= lease.iat ||
      a.sessionExpiresAt - a.serverTime > NATIVE_CONTROL_SESSION_MS ||
      a.rights?.mayRequestOwnDeletion !== true || a.rights.mayBill !== (surface !== "mobile") ||
      (a.revision !== undefined && (!Number.isSafeInteger(a.revision) || a.revision < 0)) ||
      (a.purgeAt !== undefined && a.purgeAt !== null && (!Number.isSafeInteger(a.purgeAt) || a.purgeAt < a.passEnd)) ||
      (a.actionChallenge !== undefined && !nonEmptyString(a.actionChallenge)) ||
      !a.cinema || typeof a.cinema.ready !== "boolean" || !nonEmptyString(a.cinema.ownerSlot) ||
      a.cinema.accountId !== grant.accountId || a.cinema.incarnation !== grant.incarnation ||
      a.cinema.hostEpoch !== grant.hostEpoch || a.cinema.ownerSlot !== grant.ownerSlot || a.cinema.ready !== grant.ready) {
    throw malformed();
  }
}

const bearer = (headers: Headers, token: string) => headers.set("Authorization", "Bearer " + token);
const controlToken = (s: CinemaAccount) => {
  if (!isControlToken(s.sessionToken)) throw new TypeError("Missing control session");
  return s.sessionToken;
};

// Shared with the host extension, kept out of the portable public API.
export { bearer, controlToken, malformed, opaque };

/** Fixed endpoints and pinned lease keys come from the build. Neither a QR
 * ticket nor a failed/redirected request can select another origin or v1. */
export class MediarySyncV2Client {
  readonly #origin: string;
  readonly #opts: V2Options;
  readonly #installation: ReturnType<typeof bindInstallation>;
  #scope: string | undefined;

  constructor(opts: V2Options) {
    this.#origin = resolveSyncOrigin(opts.audience);
    this.#installation = bindInstallation(opts.installation, this.#origin);
    this.#opts = { ...opts, publicKeys: { ...opts.publicKeys } };
    this.#scope = opts.scope;
  }

  protected get surface() { return this.#opts.surface; }

  protected headers() {
    const h = new Headers({ "X-Mediary-Client-Proof": this.#installation.clientProof });
    h.set("X-Mediary-Client-Protocol", String(MEDIARY_CLIENT_PROTOCOL));
    if (this.#opts.platform) h.set("X-Mediary-Platform", this.#opts.platform);
    if (this.#scope) h.set("X-Mediary-Scope", this.#scope);
    return h;
  }

  protected async send<T>(method: string, path: string, headers: Headers, body: RequestInit["body"] = null, cas = false): Promise<T> {
    await this.#installation.verify();
    const inbox = path.startsWith("/v2/subtitle-inbox/");
    const blob = inbox || path.startsWith("/v2/blobs/");
    const transport = this.#opts.transport ?? ((target, request) => fetch(target, request));
    const cancelUnread = (response: Response) => {
      const stream = response.body;
      if (stream && !stream.locked) {
        try { void stream.cancel().catch(() => undefined); } catch { /* cancellation is best effort */ }
      }
    };
    return withRequestTimeout(blob ? 60_000 : 30_000, undefined, async signal => {
      const response = await transport(this.#origin + path, { method, headers, body, redirect: "error", credentials: "omit", signal });
      const onAbort = () => cancelUnread(response);
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        if (signal.aborted) {
          cancelUnread(response);
          throw signal.reason;
        }
        if (response.redirected || response.type === "opaqueredirect") throw malformed();
        const rawCode = response.headers.get("X-Mediary-Sync-Error");
        if (response.status === 426 || rawCode === "client_upgrade_required") {
          throw new SyncHttpError(426, response.headers.get("Retry-After"), "client_upgrade_required");
        }
        if (method === "HEAD" && (response.status === 404 || response.ok)) return response.ok as T;
        if (!response.ok) {
          const conflict = cas && response.status === 409 && !rawCode;
          let body: unknown;
          if (rawCode === null && method !== "HEAD") {
            try {
              const bytes = await readResponseBytes(response, conflict ? 262_144 + 4096 : 1024, { signal, allowSizedControl: true });
              body = JSON.parse(text.decode(bytes));
            } catch { if (signal.aborted) throw signal.reason; }
          }
          if (conflict && body && typeof body === "object" && "ok" in body && body.ok === false &&
              "conflict" in body && "serverTime" in body && Number.isSafeInteger(body.serverTime)) return body as T;
          const candidate = rawCode ?? (body && typeof body === "object" && "error" in body ? body.error : null);
          const code = SYNC_ERROR_CODES.find(item => item === candidate) as SyncErrorCode | undefined;
          throw new SyncHttpError(code === "client_upgrade_required" ? 426 : response.status, response.headers.get("Retry-After"), code ?? null);
        }
        if (response.status === 204) return undefined as T;
        if (blob && method === "GET") return await readResponseBytes(response, inbox ? SUBTITLE_INBOX_MAX : MAX_ENCRYPTED_BLOB_BYTES, { signal }) as T;
        // The pull cap covers ciphertext. Allow framing and metadata for 500 rows.
        let max = 300 * 1024;
        if (path.startsWith("/v2/changes?")) max = MAX_READ_PAGE_BYTES + 1024 * 1024;
        else if (path === "/v2/records:batch") max = 54 * 1024 * 1024;
        const bytes = await readResponseBytes(response, max, { signal });
        let value;
        try { value = JSON.parse(text.decode(bytes)); } catch { throw malformed(); }
        return value as T;
      } catch (error) {
        cancelUnread(response);
        throw error;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    });
  }

  protected sign(...args: (number | string)[]) {
    return this.#installation.sign(...args);
  }

  async sendOtp(purpose: Purpose, target: string | CinemaAccount): Promise<OtpChallenge> {
    const h = this.headers();
    h.set("Content-Type", "application/json");
    if (purpose === "login") {
      if (typeof target !== "string") throw new TypeError("Missing email");
      h.delete("X-Mediary-Scope");
    } else {
      if (typeof target === "string") throw new TypeError("Missing control session");
      const session = await this.me(target);
      bearer(h, controlToken(session));
      h.set("X-Mediary-Challenge", session.actionChallenge!);
      h.set("X-Mediary-Signature", await this.sign("otp/send", purpose, session.actionChallenge!));
    }
    const sent = await this.send<OtpChallenge>("POST", "/v2/otp/send", h, JSON.stringify({
      surface: this.#opts.surface, clientProof: this.#installation.clientProof, purpose,
      ...(typeof target === "string" ? { email: target } : {}),
    }));
    if (purpose === "login") this.#scope = sent.scope;
    return sent;
  }

  verifyOtp(purpose: "login", sent: OtpChallenge, code: string): Promise<CinemaAccount>;
  verifyOtp(purpose: "delete_account", sent: OtpChallenge, code: string, account: CinemaAccount): Promise<AccountDeletionIntent>;
  verifyOtp(purpose: "switch_host" | "wipe_cinema", sent: OtpChallenge, code: string, account: CinemaAccount): Promise<CinemaIntent>;
  verifyOtp(purpose: "delete_account" | "wipe_cinema", sent: OtpChallenge, code: string, account: CinemaAccount): Promise<AccountDeletionIntent | CinemaIntent>;
  async verifyOtp(purpose: Purpose, sent: OtpChallenge, code: string, account?: CinemaAccount) {
    const h = this.headers();
    if (account) bearer(h, controlToken(account));
    h.set("Content-Type", "application/json");
    h.set("X-Mediary-Signature", await this.sign("otp/verify", purpose, sent.challengeId, code));
    const result = await this.send<CinemaAccount | AccountDeletionIntent | CinemaIntent>("POST", "/v2/otp/verify", h,
      JSON.stringify({ surface: this.#opts.surface, clientProof: this.#installation.clientProof,
        purpose, challengeId: sent.challengeId, code }));
    return purpose === "login" ? controlAccount(result as CinemaAccount, this.surface) : result;
  }

  async me(account: CinemaAccount): Promise<CinemaAccount> {
    const h = this.headers(), sessionToken = controlToken(account);
    bearer(h, sessionToken);
    return controlAccount({ ...await this.send<CinemaAccount>("GET", "/v2/me", h), sessionToken }, this.surface);
  }

  async logout(account: CinemaAccount) {
    const h = this.headers(), s = await this.me(account);
    bearer(h, controlToken(s));
    h.set("X-Mediary-Challenge", s.actionChallenge!);
    h.set("X-Mediary-Signature", await this.sign("logout", s.actionChallenge!));
    return this.send<void>("POST", "/v2/logout", h);
  }

  async deleteAccount(account: CinemaAccount, intent: AccountDeletionIntent) {
    const { deletionIntent, operationId, revision } = intent;
    const h = this.headers();
    bearer(h, controlToken(account));
    h.set("Content-Type", "application/json");
    h.set("X-Mediary-Deletion-Intent", deletionIntent);
    h.set("Idempotency-Key", operationId);
    h.set("X-Mediary-Signature", await this.sign("account/delete", deletionIntent, operationId, revision));
    return this.send<{ receipt: string; acceptedAt: number }>("DELETE", "/v2/account", h, JSON.stringify({ confirm: true, revision }));
  }

  deletionStatus(receipt: string) {
    const h = this.headers();
    h.set("Authorization", "Receipt " + receipt);
    return this.send<{ state: "queued" | "sweeping" | "done" }>("GET", "/v2/account/deletion", h);
  }

  private async signed<T>(method: string, path: string, action: Action) {
    const headers = this.headers();
    let challenge = action.challenge;
    if (!challenge) {
      const nonce = installationNonce();
      headers.set("X-Mediary-Nonce", nonce);
      const issued = await this.send<{ challenge: string }>("POST", "/v2/devices/challenge", headers);
      if (!matchesNonce(issued.challenge, nonce)) throw malformed();
      challenge = issued.challenge;
      headers.delete("X-Mediary-Nonce");
    }
    if (action.nextNonce) headers.set("X-Mediary-Next-Nonce", action.nextNonce);
    headers.set("X-Mediary-Challenge", challenge);
    if (action.token) bearer(headers, action.token);
    if (action.identity) {
      const { accountId, slot, incarnation, hostEpoch } = action.identity;
      headers.set("X-Mediary-Account", accountId);
      headers.set("X-Mediary-Device", opaque(slot));
      headers.set("X-Mediary-Incarnation", incarnation);
      headers.set("X-Mediary-Host-Epoch", String(hostEpoch));
    }
    const body = action.binary ? new Uint8Array(action.binary) : action.body === undefined ? null : JSON.stringify(action.body);
    if (body !== null) headers.set("Content-Type", action.binary ? "application/octet-stream" : "application/json");
    headers.set("X-Mediary-Digest", await sha256Hex(body ?? ""));
    headers.set("X-Mediary-Signature", await this.sign(...await cinemaProofFields(method, path, headers)));
    const anchor = this.#opts.clock ? startLeaseClock(this.#opts.clock(), this.#opts.timeFloor?.()) : null;
    const result = await this.send<T>(method, path, headers, body, action.cas);
    return { result, challenge, anchor };
  }

  private async call<T>(method: string, path: string, action: Action): Promise<T> {
    return (await this.signed<T>(method, "/v2/" + path, action)).result;
  }

  private async issue<T extends Existing | DeviceStatus = never>(
    path: string, action: Action, allow?: "existing" | "status",
  ): Promise<DeviceGrant | T> {
    const { result, challenge, anchor } = await this.signed<Grant | T>("POST", "/v2/" + path, action);
    if (allow === "existing" && result && typeof result === "object" && "existing" in result && result.existing === true) {
      if ("account" in result) throw malformed();
      assertCinemaSnapshot(result);
      return result as T;
    }
    if (allow === "status" && result && typeof result === "object" && "accountState" in result && typeof result.accountState === "string") {
      if ("account" in result) throw malformed();
      assertDeviceStatus(result);
      return result as T;
    }
    if (!result || typeof result !== "object" || "existing" in result || "accountState" in result) throw malformed();
    const grantResult = result as Grant;
    const { accountId, slot, deviceId, generation, incarnation, hostEpoch, role, lease, masterKey } = grantResult;
    if (!accountId || slot !== deviceId || generation !== incarnation || !grantResult.ownerSlot ||
        (role === "host") !== (grantResult.ownerSlot === slot) || (this.#opts.surface === "mobile" && role !== "viewer") ||
        (this.#opts.surface === "nas" && role !== "host") || (role !== "host" && grantResult.ready !== true) ||
        (action.identity && (accountId !== action.identity.accountId || slot !== action.identity.slot ||
          incarnation !== action.identity.incarnation))) throw malformed();
    const verifiedLease = await verifyDeviceLease(lease, this.#opts.publicKeys, {
      aud: this.#opts.audience, account: accountId, device: opaque(slot), generation, epoch: hostEpoch, role,
      session: await sha256Hex(opaque(grantResult.deviceSessionToken)),
    }, challenge);
    if (!verifiedLease || grantResult.serverTime !== verifiedLease.iat || grantResult.sessionEnd !== verifiedLease.sessionEnd) throw malformed();
    if ("account" in grantResult) {
      assertGrantAccount(grantResult.account, this.surface, grantResult, verifiedLease);
      controlAccount(grantResult.account, this.surface);
    }
    const keys = await deriveCinemaKeys(base64UrlToBytes(opaque(masterKey)));
    if (keys.vaultId !== grantResult.vaultId) throw malformed();
    return { ...grantResult, keys, verifiedLease, anchor };
  }

  start(account: CinemaAccount, consent: { sharingVersion: 1; library: "local" }) {
    return this.issue<Existing>("cinema/start", { token: controlToken(account), body: consent }, "existing");
  }
  join(account: CinemaAccount, consent: { sharingVersion: 1; library: "cloud-only" | "merge"; expectedIncarnation?: string }) {
    return this.issue("devices/join", { token: controlToken(account), body: consent });
  }
  redeem(ticket: string) {
    return this.issue("quick-logins/redeem", { body: { ticket: opaque(ticket), kind: this.#opts.surface } });
  }
  refresh(identity: CinemaIdentity) {
    return this.issue<DeviceStatus>("devices/refresh", { identity }, "status");
  }
  /** Resolve a lost switch response using the snapshot sent with that request. */
  async recoverHost(previous: CinemaSnapshot) {
    const result = await this.issue<DeviceStatus>("devices/refresh", { body: { accountId: previous.accountId,
      expectedIncarnation: previous.incarnation, expectedHostEpoch: previous.hostEpoch, expectedOwnerSlot: previous.ownerSlot } }, "status");
    if (result.role !== "host" || result.incarnation !== previous.incarnation || result.hostEpoch <= previous.hostEpoch ||
        ("accountId" in result && result.accountId !== previous.accountId)) throw malformed();
    return result;
  }
  ready(grant: DeviceGrant) {
    return this.call<{ readyAt: number }>("POST", "cinema/ready", { identity: grant, token: grant.deviceSessionToken,
      body: { expectedIncarnation: grant.incarnation, expectedHostEpoch: grant.hostEpoch } });
  }
  quickLogin(grant: DeviceGrant) {
    return this.call<{ ticket: string; expiresAt: number }>("POST", "quick-logins", { identity: grant, token: grant.deviceSessionToken });
  }
  revokeQuickLogin(grant: DeviceGrant) {
    return this.call<{ revoked: true }>("DELETE", "quick-logins", { identity: grant, token: grant.deviceSessionToken });
  }
  async previewTvPairing(account: CinemaAccount, lookup: TvPairingLookup): Promise<TvPairingPreview> {
    const result = await this.call<TvPairingPreview>("POST", "tv-pairings/preview",
      { token: controlToken(account), body: lookup });
    if (!result || typeof result !== "object" || !nonEmptyString(result.pairId) || !nonEmptyString(result.deviceName) ||
        [...result.deviceName].length > 48 || typeof result.checkDigits !== "string" || !/^\d{4}$/.test(result.checkDigits) ||
        typeof result.reviewTag !== "string" || !/^[a-f0-9]{64}$/.test(result.reviewTag) || !Number.isSafeInteger(result.serverTime) ||
        !Number.isSafeInteger(result.expiresAt) || result.expiresAt <= result.serverTime ||
        result.expiresAt - result.serverTime > 120_000 || result.maxDevices !== MAX_GROUP_DEVICES || !Array.isArray(result.devices) || !result.devices.length ||
        result.devices.length > MAX_GROUP_DEVICES) throw malformed();
    // Project the wire response explicitly. No control/session fields cross the host proxy.
    const devices = result.devices.map((entry: unknown) => {
      if (!entry || typeof entry !== "object") throw malformed();
      const { slot, kind, role, createdAt, lastSeenAt, replaceable } = entry as Record<string, unknown>;
      if (!nonEmptyString(slot) || typeof kind !== "string" || !["nas", "desktop", "mobile", "tv"].includes(kind) || !isRole(role) ||
          (role === "host" && kind !== "desktop" && kind !== "nas") || (kind === "tv" && role !== "viewer") ||
          typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) ||
          typeof lastSeenAt !== "number" || !Number.isSafeInteger(lastSeenAt) ||
          typeof replaceable !== "boolean" || (role === "host" && replaceable)) throw malformed();
      return { slot: opaque(slot), kind: kind as Kind, role, createdAt, lastSeenAt, replaceable };
    });
    const { pairId, deviceName, checkDigits, expiresAt, serverTime, reviewTag, existingSlot } = result;
    if (new Set(devices.map(d => d.slot)).size !== devices.length || devices.filter(d => d.role === "host").length !== 1 ||
        (existingSlot !== null && !devices.some(d => d.kind === "tv" && d.slot === existingSlot))) throw malformed();
    return { pairId: opaque(pairId), deviceName, checkDigits, expiresAt, serverTime, reviewTag, maxDevices: MAX_GROUP_DEVICES, devices, existingSlot };
  }
  async decideTvPairing(account: CinemaAccount, decision: TvPairingDecision) {
    const result = await this.call<{ state: "approved" | "denied" }>("POST", "tv-pairings/decide",
      { token: controlToken(account), body: decision });
    if (result?.state !== (decision.decision === "approve" ? "approved" : "denied")) throw malformed();
    return { state: result.state };
  }
  switchHost(account: CinemaAccount, intent: CinemaIntent, current: CinemaSnapshot, confirmation: { prepared: true; replaceHost?: boolean }) {
    return this.issue("host/switch", { token: controlToken(account), body: { cinemaIntent: intent.cinemaIntent,
      expectedIncarnation: current.incarnation, expectedHostEpoch: current.hostEpoch, expectedOwnerSlot: current.ownerSlot,
      ...confirmation } });
  }
  wipe(account: CinemaAccount, intent: CinemaIntent, expectedIncarnation: string, confirm: true) {
    return this.call<{ acceptedAt: number; state: "wiping" }>("DELETE", "cinema/data", { token: controlToken(account),
      body: { cinemaIntent: intent.cinemaIntent, expectedIncarnation, confirm } });
  }
  devices(who: CinemaIdentity | CinemaAccount) {
    return this.call<CinemaRoster>("GET", "devices", "slot" in who ? { identity: who } : { token: controlToken(who) });
  }
  remove(who: CinemaIdentity | CinemaAccount, slot: string) {
    return this.call<{ evicted: true }>("DELETE", "devices/" + opaque(slot),
      "slot" in who ? { identity: who } : { token: controlToken(who) });
  }

  data(grant: DeviceGrant): CinemaDataClient & CinemaSubtitleInbox {
    const auth = { identity: grant, token: grant.deviceSessionToken };
    let next: { challenge: string; cursor: number; requestedAt: number } | undefined;
    const blob = (id: string) => "blobs/" + opaque(id);
    const record = (coll: string, ek: string) => "records/" + encodeURIComponent(coll) + "/" + opaque(ek);
    return {
      vaultId: grant.vaultId, managedDevice: grant.slot,
      status: () => this.call("GET", "status", auth),
      changes: (since = 0, limit = SYNC_READ_PAGE_LIMIT) => {
        // Take before any await. A racing call or failed request must get its own proof.
        const cached = next;
        next = undefined;
        if (!Number.isSafeInteger(since) || since < 0 || !Number.isInteger(limit) || limit < 1 || limit > SYNC_READ_PAGE_LIMIT) {
          throw new RangeError("Invalid sync page parameters");
        }
        const nextNonce = installationNonce(), requestedAt = Date.now();
        const action: Action = { ...auth, nextNonce };
        if (cached && cached.cursor === since && requestedAt >= cached.requestedAt && requestedAt - cached.requestedAt < 60_000) {
          action.challenge = cached.challenge;
        }
        return this.call<SyncChangesPage>("GET", "changes?since=" + since + "&limit=" + limit, action).then(page => {
          if (!page || typeof page !== "object") throw malformed();
          if (page.hasMore === true && matchesNonce(page.nextChallenge, nextNonce)) {
            next = { challenge: page.nextChallenge, cursor: page.nextSeq, requestedAt };
          }
          return page;
        });
      },
      pushBatch: (items, expectedIncarnation) => {
        if (!items.length || items.length > SYNC_BATCH_LIMIT) throw new RangeError("Invalid sync batch size");
        return this.call<SyncBatchResult>("POST", "records:batch",
          { ...auth, body: { items, expectedIncarnation: expectedIncarnation ?? grant.incarnation } });
      },
      putRecord: (coll, ek, { expectedRev, deleted, hlc, device, ct }, expectedIncarnation) => this.call<SyncSingleWriteResult>("PUT", record(coll, ek),
        { ...auth, cas: true, body: { expectedRev, deleted, hlc, device, ct, expectedIncarnation: expectedIncarnation ?? grant.incarnation } }),
      deleteRecord: (coll, ek, { expectedRev, hlc, device, ct }, expectedIncarnation) => this.call<SyncSingleWriteResult>("DELETE", record(coll, ek),
        { ...auth, cas: true, body: { expectedRev, hlc, device, ct, expectedIncarnation: expectedIncarnation ?? grant.incarnation } }),
      request: item => this.call("POST", "requests", { ...auth, cas: true, body: item }),
      putSubtitleUpload: (id, record, ciphertext) => this.call("PUT", "subtitle-inbox/" + opaque(id),
        { ...auth, cas: true, binary: frameSubtitleUpload(record, ciphertext) }),
      takeSubtitleUpload: id => this.call("GET", "subtitle-inbox/" + opaque(id), auth),
      headBlob: id => this.call("HEAD", blob(id), auth),
      getBlob: id => this.call("GET", blob(id), auth),
      putBlob: (id, bytes) => this.call("PUT", blob(id), { ...auth, binary: bytes }),
      deleteBlob: id => this.call("DELETE", blob(id), auth),
    };
  }
}
