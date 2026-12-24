import { withRequestTimeout } from "../fetch-with-timeout.js";
import { randomUuid } from "../portable-bytes.js";
import { authorDriveCredentialRotation, parseSyncedDriveCredential, type DriveTokenRotation, type SyncedDriveCredential } from "../sync/drive-credentials.js";
import { driveLogicalKey } from "../sync/identity.js";
import { canonicalJsonStringify } from "../sync/json.js";
import type { ReplicaStore } from "../sync/replica.js";
import { credentialFingerprint as fingerprint, resolveDirectLink } from "./resolve.js";
import { DirectPlayError, type DirectPlayHttp, type DirectPlayLink, type RotatingDriveCredential, type VolatileOverlay } from "./types.js";

export type DriveHealth = { state: "not_shared"; epoch: null } |
  { state: "ready" | "awaiting_peer"; epoch: number; credentialHash?: string } |
  { state: "reauth_required"; epoch: number; credentialHash?: string; checkedAtMs?: number; refreshAttempted?: boolean };

/** Device-private tables only. These values must never be used as sync rows. */
export interface DirectPlayLocalState {
  getOverlay(driveKey: string): Promise<VolatileOverlay | null>;
  setOverlay(driveKey: string, overlay: VolatileOverlay | null): Promise<void>;
  getHealth(driveKey: string): Promise<DriveHealth | null>;
  setHealth(driveKey: string, health: DriveHealth): Promise<void>;
}

export interface DirectPlayBrokerOptions {
  store: ReplicaStore;
  deviceId: string;
  local: DirectPlayLocalState;
  http: DirectPlayHttp;
  /** Schedule a sync pull and respect cancellation; the broker also bounds its wait. */
  pullNow(signal: AbortSignal): Promise<unknown>;
  pushNow(reason: "credential_rotation"): Promise<unknown>;
  /** Set false for viewers that can pull newer credentials but cannot author drive records. */
  allowDurableRotation?: boolean;
  networkTag?: string;
  peerPullTimeoutMs?: number;
  peerBackoffMs?: readonly number[];
  reauthCooldownMs?: number;
  nowMs?: () => number;
}

export interface DirectPlayRequest { driveKey: string; fileId: string; playerUserAgent: string; signal?: AbortSignal; }

function keyedQueue() {
  const tails = new Map<string, Promise<void>>();
  return <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const work = (tails.get(key) ?? Promise.resolve()).then(run);
    const tail = work.then(() => undefined, () => undefined);
    tails.set(key, tail);
    return work.finally(() => { if (tails.get(key) === tail) tails.delete(key); });
  };
}

const notShared = () => new DirectPlayError("auth", "This drive is not shared with this device");
const reauth = () => new DirectPlayError("auth", "This drive needs a newer credential from the sync group");
const interrupted = () => new DirectPlayError("transport", "Playback resolution was interrupted");
const rotating = (credential: SyncedDriveCredential) => credential.provider === "guangya" || credential.provider === "tianyi";
const sameCredential = (a: SyncedDriveCredential, b: SyncedDriveCredential) => canonicalJsonStringify(a) === canonicalJsonStringify(b);
interface PendingRotation { source: RotatingDriveCredential; rotated: DriveTokenRotation; }
function localQueues() {
  return { driveQueue: keyedQueue(), healthQueue: keyedQueue(), pendingRotations: new Map<string, PendingRotation>() };
}
const queuesByStore = new WeakMap<ReplicaStore, ReturnType<typeof localQueues>>();

export function createDirectPlayBroker(options: DirectPlayBrokerOptions) {
  const { store, deviceId, local, http, peerPullTimeoutMs = 1_500, reauthCooldownMs = 60_000, nowMs: now = Date.now } = options;
  const { allowDurableRotation = true } = options;
  if (!Number.isSafeInteger(reauthCooldownMs) || reauthCooldownMs < 0) throw new RangeError("Invalid reauthentication cooldown");
  const peerBackoffMs = [...(options.peerBackoffMs ?? [0, 150, 400])];
  if (!Number.isInteger(peerPullTimeoutMs) || peerPullTimeoutMs < 1 || peerPullTimeoutMs > 10_000 || peerBackoffMs.length > 5 ||
      peerBackoffMs.some(ms => !Number.isInteger(ms) || ms < 0 || ms > 5_000)) throw new RangeError("Invalid peer pull budget");
  // One lock per drive across brokers sharing the same store. Across devices,
  // the provider is the arbiter; the losing device pulls the winning epoch.
  const queues = queuesByStore.get(store) ?? localQueues();
  queuesByStore.set(store, queues);
  // Separate health lock: a pull may report a change while holding a drive lock.
  const { driveQueue, healthQueue, pendingRotations } = queues;
  let networkTag = options.networkTag ?? randomUuid();
  let pendingPull: Promise<unknown> | undefined;

  function updateHealth(driveKey: string, next: DriveHealth) {
    return healthQueue(driveKey, async () => {
      const current = await local.getHealth(driveKey);
      if (next.epoch === null || current === null || current.epoch === null || next.epoch >= current.epoch) await local.setHealth(driveKey, next);
    });
  }
  function onReplicaDriveChanged(driveKey: string, epoch: number): Promise<void> {
    return healthQueue(driveKey, async () => {
      const current = await local.getHealth(driveKey);
      const committed = await readCredential(driveKey);
      if (!committed) {
        await local.setOverlay(driveKey, null);
        return local.setHealth(driveKey, { state: "not_shared", epoch: null });
      }
      if (current && current.epoch !== null && current.epoch > epoch) return;
      if (!current || current.epoch === null || committed.credentialEpoch > current.epoch ||
          (current.credentialHash && current.credentialHash !== await fingerprint(committed))) {
        await local.setHealth(driveKey, { state: "ready", epoch: committed.credentialEpoch });
      }
    });
  }
  function readCredential(driveKey: string) {
    return store.read(async tx => {
      const row = await tx.getRecord("drive", driveKey);
      const payload = row?.envelope.payload;
      if (!payload || row.envelope.deleted || driveLogicalKey(payload.provider, payload.providerUid) !== driveKey) return null;
      return parseSyncedDriveCredential(payload);
    });
  }
  async function pull(signal?: AbortSignal) {
    if (signal?.aborted) throw interrupted();
    pendingPull ??= withRequestTimeout(peerPullTimeoutMs, undefined, bound => options.pullNow(bound))
      .catch(() => undefined).finally(() => { pendingPull = undefined; });
    const work = pendingPull;
    await withRequestTimeout(peerPullTimeoutMs, signal, () => work).catch(() => undefined);
    if (signal?.aborted) throw interrupted();
  }

  async function persistPending(driveKey: string, { source, rotated }: PendingRotation): Promise<RotatingDriveCredential> {
    const result = await authorDriveCredentialRotation({ store, driveKey, deviceId, expectedEpoch: source.credentialEpoch,
      expectedCredential: source, rotated, ...(options.nowMs ? { nowMs: options.nowMs() } : {}),
    });
    pendingRotations.delete(driveKey);
    if (result.status !== "rotated") throw reauth();
    // A failed push leaves the row dirty. It must not hold up this valid link.
    void Promise.resolve().then(() => options.pushNow("credential_rotation")).catch(() => undefined);
    return { ...source, credentialEpoch: result.epoch, accessToken: rotated.accessToken,
      ...(rotated.refreshToken ? { refreshToken: rotated.refreshToken } : {}),
    };
  }
  async function wait(ms: number, signal?: AbortSignal) {
    if (!ms || signal?.aborted) return;
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, ms);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  async function play({ driveKey, fileId, playerUserAgent, signal }: DirectPlayRequest): Promise<DirectPlayLink> {
    if (signal?.aborted) throw interrupted();
    const bound = await readCredential(driveKey);
    if (!bound) {
      pendingRotations.delete(driveKey);
      await local.setOverlay(driveKey, null);
      await updateHealth(driveKey, { state: "not_shared", epoch: null });
      throw notShared();
    }
    let credential: SyncedDriveCredential = bound;
    // A read-only broker sharing this store must also leave a writer's pending commit alone.
    const pending = allowDurableRotation && pendingRotations.get(driveKey);
    if (pending) {
      if (sameCredential(pending.source, credential)) {
        try { credential = await persistPending(driveKey, pending); }
        catch (error) {
          if (!(error instanceof DirectPlayError) || error.code !== "auth") throw error;
          const replacement = await readCredential(driveKey);
          if (!replacement) throw notShared();
          credential = replacement;
        }
      } else pendingRotations.delete(driveKey);
    }
    const health = await local.getHealth(driveKey);
    const checkedAt = health?.state === "reauth_required" ? health.checkedAtMs : undefined;
    const age = checkedAt === undefined ? Infinity : now() - checkedAt;
    const viewerOnlyCooldown = health?.state === "reauth_required" && health.refreshAttempted === false;
    if (health?.state === "reauth_required" && !(allowDurableRotation && rotating(credential) && viewerOnlyCooldown) &&
        health.epoch === credential.credentialEpoch && age >= 0 && age < reauthCooldownMs &&
        health.credentialHash === await fingerprint(credential)) {
      await pull(signal);
      const next = await readCredential(driveKey);
      if (!next) throw notShared();
      if (sameCredential(credential, next)) throw reauth();
      credential = next;
    }
    const freshAfter = async (previous: SyncedDriveCredential) => {
      const next = await readCredential(driveKey);
      if (!next) throw notShared();
      return sameCredential(previous, next) ? null : next;
    };
    // Bound restarts across peer races and network switches as well as the
    // internal provider retries. Each restart requires a changed snapshot.
    for (let attempt = 0; attempt < 3; attempt++) {
      let used: SyncedDriveCredential = credential;
      const tag = networkTag;
      let link: DirectPlayLink;
      try {
        const savedOverlay = await local.getOverlay(driveKey);
        const overlay = savedOverlay?.credentialHash === await fingerprint(credential) ? savedOverlay : null;
        link = await resolveDirectLink({ credential, http, fileId, playerUserAgent, networkTag: tag,
          overlay, ...(signal ? { signal } : {}),
          beforeRefresh: async () => {
            await pull(signal);
            const peer = await readCredential(driveKey);
            if (!peer) throw notShared();
            if (rotating(peer) && peer.provider === used.provider && peer.credentialEpoch > used.credentialEpoch) {
              used = peer;
              return peer;
            }
            // A same-epoch CRDT winner can replace the tokens. Restart the
            // resolver instead of consuming a refresh for the losing pair.
            if (!sameCredential(peer, used)) throw reauth();
            return null;
          },
          ...(allowDurableRotation ? {
            onDurableRotation: async (rotated, expectedEpoch) => {
              // Once a provider has consumed the old token, persist the new pair
              // even if the player cancelled while the rotation was in flight.
              if (!rotating(used) || expectedEpoch !== used.credentialEpoch) throw new DirectPlayError("protocol", "Invalid drive rotation source");
              const pending: PendingRotation = { source: used, rotated };
              pendingRotations.set(driveKey, pending);
              used = await persistPending(driveKey, pending);
              return used.credentialEpoch;
            },
          } : {}),
        });
      } catch (error) {
        if (signal?.aborted) throw interrupted();
        if (!(error instanceof DirectPlayError) || error.code !== "auth") throw error;
        let peer = await freshAfter(used);
        if (!peer) {
          await updateHealth(driveKey, { state: "awaiting_peer", epoch: used.credentialEpoch });
          for (const delay of peerBackoffMs) {
            await wait(delay, signal);
            await pull(signal);
            peer = await freshAfter(used);
            if (peer) break;
          }
        }
        if (!peer) {
          await updateHealth(driveKey, { state: "reauth_required", epoch: used.credentialEpoch,
            credentialHash: await fingerprint(used), checkedAtMs: now(),
            ...(!allowDurableRotation && rotating(used) ? { refreshAttempted: false } : {}),
          });
          peer = await freshAfter(used);
          if (!peer) throw reauth();
        }
        credential = peer;
        continue;
      }
      if (signal?.aborted) throw interrupted();
      const changed = await healthQueue(driveKey, async () => {
        const sameNetwork = () => used.provider !== "tianyi" || tag === networkTag;
        const before = await readCredential(driveKey);
        if (before && sameCredential(before, used) && sameNetwork()) {
          await local.setOverlay(driveKey, link.overlay);
          await local.setHealth(driveKey, { state: "ready", epoch: used.credentialEpoch });
          const after = await readCredential(driveKey);
          if (after && sameCredential(after, used) && sameNetwork()) return undefined;
          await local.setOverlay(driveKey, null);
          await local.setHealth(driveKey, after ? { state: "ready", epoch: after.credentialEpoch } : { state: "not_shared", epoch: null });
          return after;
        }
        if (!before) {
          await local.setOverlay(driveKey, null);
          await local.setHealth(driveKey, { state: "not_shared", epoch: null });
        }
        return before;
      });
      if (signal?.aborted) throw interrupted();
      if (changed === null) throw notShared();
      if (changed || (used.provider === "tianyi" && tag !== networkTag)) {
        credential = changed ?? used;
        continue;
      }
      return { ...link, overlay: null };
    }
    throw new DirectPlayError("transport", "Drive state changed repeatedly during playback resolution");
  }

  return {
    resolve(request: DirectPlayRequest): Promise<DirectPlayLink> {
      const { signal } = request;
      if (signal?.aborted) return Promise.reject(interrupted());
      const work = driveQueue(request.driveKey, () => play(request));
      if (!signal) return work;
      return new Promise((resolve, reject) => {
        const abort = () => reject(interrupted());
        signal.addEventListener("abort", abort, { once: true });
        // The queued task checks signal on entry. An already sent rotation
        // retains its lock and commits safely even after the caller goes away.
        void work.then(value => {
          signal.removeEventListener("abort", abort);
          resolve(value);
        }, (error: unknown) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        });
      });
    },
    onReplicaDriveChanged,
    // Generate a new tag even on Wi-Fi -> cellular -> the same Wi-Fi.
    invalidateNetwork: () => { networkTag = randomUuid(); },
  };
}
