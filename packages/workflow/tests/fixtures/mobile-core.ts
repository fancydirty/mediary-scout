import type { DirectPlayHttpRequest, DirectPlayHttpResponse, DirectPlayLocalState, DriveHealth, VolatileOverlay } from "../../src/direct-play/index.js";
import type { DrivePayload, SyncDriveProvider } from "../../src/sync/index.js";

export const nowMs = 1_800_000_000_000;
export const makeDrive = <P extends SyncDriveProvider>(provider: P, fields: object, credentialEpoch = 1): DrivePayload & { provider: P } => ({
  provider, credential: JSON.stringify({ ...fields, meta: { credentialEpoch, note: "keep" } }), credentialEpoch,
  providerUid: "example-uid", label: provider, rootCid: "root", moviesCid: null, tvCid: null, animeCid: null, createdAt: new Date(nowMs).toISOString(),
});
export class LocalDriveState implements DirectPlayLocalState {
  readonly overlay = new Map<string, VolatileOverlay>();
  readonly health = new Map<string, DriveHealth>();
  async getOverlay(key: string) { return this.overlay.get(key) ?? null; }
  async setOverlay(key: string, value: VolatileOverlay | null) { if (value) this.overlay.set(key, value); else this.overlay.delete(key); }
  async getHealth(key: string) { return this.health.get(key) ?? null; }
  async setHealth(key: string, value: DriveHealth) { this.health.set(key, value); }
}
export const jsonReply = (body: unknown, status = 200, headers?: HeadersInit): DirectPlayHttpResponse => {
  const allHeaders = new Headers(headers);
  allHeaders.set("content-type", "application/json");
  return { status, headers: allHeaders, text: JSON.stringify(body) };
};
export const guangyaLink = () => jsonReply({ code: 0, data: { signedURL: "https://cdn.guangyapan.com/file" } });
export const access = (req: DirectPlayHttpRequest) => req.headers.Authorization?.replace(/^Bearer /, "");