import type { DriveDownloadLink } from "../ports.js";
import type { DriveTokenRotation, SyncedDriveCredential } from "../sync/drive-credentials.js";

export interface DirectPlayHttpRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  redirect: "manual";
  credentials: "omit";
  signal: AbortSignal;
  /** Media dispatch URLs come from vendors, not the hard-coded API host. */
  destination: "provider_api" | "public_media";
  readBody: "text" | "dispatch" | "none";
  maxBodyBytes: number;
}

export interface DirectPlayHttpResponse {
  status: number;
  headers: Pick<Headers, "get"> & Partial<Pick<Headers, "getSetCookie">>;
  text: string;
}

/** Honor manual redirects and disable the system cookie jar. For public_media,
 * enforce the application's public-address policy at connection time if the
 * native transport supports it. Server callers must use DNS pinning. */
export type DirectPlayHttp = (request: DirectPlayHttpRequest) => Promise<DirectPlayHttpResponse>;

/** Local only. Never serialize into a drive envelope or hand to a sync adapter. */
export interface VolatileOverlay {
  durableEpoch: number;
  /** Stored by the broker, so same-epoch replacements also expire the overlay. */
  credentialHash?: string;
  /** Differences from the durable Cookie header. null means an explicit deletion. */
  cookieJar?: Readonly<Record<string, string | null>>;
  tianyi?: { sessionKey: string; sessionSecret: string; mintedForAccessToken: string; networkTag: string };
}

export interface DirectPlayLink extends DriveDownloadLink {
  /** The adapter should replace its previous overlay with this one. */
  overlay: VolatileOverlay | null;
}

export type DirectPlayErrorCode = "auth" | "file_not_found" | "transport" | "protocol";
export class DirectPlayError extends Error {
  override name = "DirectPlayError";
  constructor(readonly code: DirectPlayErrorCode, message: string, readonly confirmedAbsent = false) { super(message); }
}

export type RotatingDriveCredential = Extract<SyncedDriveCredential, { provider: "guangya" | "tianyi" }>;
export interface ResolveDirectLinkOptions {
  credential: SyncedDriveCredential;
  fileId: string;
  playerUserAgent: string;
  http: DirectPlayHttp;
  networkTag: string;
  overlay?: VolatileOverlay | null;
  signal?: AbortSignal;
  beforeRefresh?: () => Promise<RotatingDriveCredential | null>;
  /** Must persist the new pair before returning its new epoch. */
  onDurableRotation?: (rotated: DriveTokenRotation, expectedEpoch: number) => Promise<number>;
}
