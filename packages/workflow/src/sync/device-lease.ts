import { base64UrlToBytes, bytesToBase64Url } from "./key.js";

export const MAX_DEVICE_LEASE_MS = 86_400_000;
export interface LeaseBinding {
  aud: string;
  account: string;
  device: string;
  role: "host" | "viewer" | "standby";
  generation: string;
  epoch: number;
  /** SHA-256 of the opaque per-installation token, never the token itself. */
  session: string;
}
export interface DeviceLeaseClaims extends LeaseBinding {
  v: 1;
  kid: string;
  challenge: string;
  iat: number;
  exp: number;
  passEnd: number;
  sessionEnd: number;
}
export interface SignedDeviceLease { payload: string; signature: string }
export type LeasePublicKeys = Readonly<Record<string, string>>;
declare const verified: unique symbol;
export type VerifiedDeviceLease = Readonly<DeviceLeaseClaims> & { readonly [verified]: true };

function decode(text: string, limit: number) {
  if (typeof text !== "string" || !text || text.length > limit) throw new TypeError("Invalid lease encoding");
  const bytes = base64UrlToBytes(text);
  if (bytesToBase64Url(bytes) !== text) throw new TypeError("Invalid lease encoding");
  return bytes;
}
const time = (value: number) => Number.isSafeInteger(value) && value >= 0;
const bindings = ["aud", "account", "device", "role", "generation", "session"] as const;

/** Pins are raw Ed25519 public keys, base64url encoded, supplied by the trusted
 * build. Untrusted JSON selects only a pin name, never a URL, key or algorithm. */
export async function verifyDeviceLease(signed: SignedDeviceLease, pins: LeasePublicKeys, expected: LeaseBinding,
  challenge: string): Promise<VerifiedDeviceLease | null> {
  try {
    const payload = decode(signed.payload, 4096);
    const signature = decode(signed.signature, 86);
    const claims = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)) as DeviceLeaseClaims;
    if (typeof claims?.kid !== "string" || !claims.kid || !Object.prototype.hasOwnProperty.call(pins, claims.kid)) return null;
    const raw = decode(pins[claims.kid]!, 43);
    if (raw.length !== 32 || signature.length !== 64) return null;
    const key = await crypto.subtle.importKey("raw", raw, "Ed25519", false, ["verify"]);
    if (!await crypto.subtle.verify("Ed25519", key, signature, payload)) return null;
    const { iat, exp, passEnd, sessionEnd, epoch } = claims;
    if (claims.v !== 1 || !challenge || typeof challenge !== "string" || claims.challenge !== challenge ||
        !["host", "viewer", "standby"].includes(claims.role) || !time(epoch) || epoch < 1 || epoch !== expected.epoch ||
        bindings.some(k => typeof expected[k] !== "string" || !expected[k] || claims[k] !== expected[k]) ||
        ![iat, exp, passEnd, sessionEnd].every(time) || exp <= iat ||
        exp > Math.min(iat + MAX_DEVICE_LEASE_MS, passEnd, sessionEnd)) return null;
    return Object.freeze(claims) as VerifiedDeviceLease;
  } catch { return null; }
}

export interface LeaseClock {
  boot: string | number;
  clock: string;
  includesSleep: boolean;
  elapsed: number;
  /** Accepted for diagnostics only. Calendar time is never an authorization input. */
  wall?: number;
  trusted?: boolean;
  denied?: boolean;
  revoked?: boolean;
}
export interface LeaseAnchor {
  boot: string | number; clock: string; start: number; last: number; floor: number;
}
export interface LeaseCheck {
  status: "allow" | "lock" | "recheck";
  anchor: LeaseAnchor | null;
}
function usable(reading: LeaseClock) {
  return reading.trusted !== false && reading.includesSleep === true && time(reading.elapsed) &&
    (typeof reading.boot === "string" ? !!reading.boot : time(reading.boot)) &&
    typeof reading.clock === "string" && !!reading.clock;
}

/** Sample immediately before sending the signed request. Persist the returned
 * high water together with this lease, never with a new response's arrival time. */
export function startLeaseClock(reading: LeaseClock, previousFloor = 0): LeaseAnchor | null {
  return usable(reading) && time(previousFloor) && !reading.denied && !reading.revoked
    ? { boot: reading.boot, clock: reading.clock, start: reading.elapsed, last: reading.elapsed, floor: previousFloor }
    : null;
}

export function checkDeviceLease(lease: VerifiedDeviceLease | null, anchor: LeaseAnchor | null, reading: LeaseClock): LeaseCheck {
  if (reading.denied || reading.revoked) return { status: "lock", anchor: null };
  if (!lease || !anchor || !usable(reading) || reading.boot !== anchor.boot || reading.clock !== anchor.clock ||
      ![anchor.start, anchor.last, anchor.floor].every(time) || anchor.last < anchor.start || reading.elapsed < anchor.last) {
    return { status: "recheck", anchor: null };
  }
  const floor = Math.max(anchor.floor, lease.iat + (reading.elapsed - anchor.start));
  if (!time(floor)) return { status: "recheck", anchor: null };
  return { status: floor >= lease.exp ? "lock" : "allow", anchor: { ...anchor, floor, last: reading.elapsed } };
}
