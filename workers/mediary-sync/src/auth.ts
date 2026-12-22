import { unauthorized } from "./store.js";

export const OPAQUE_ID = /^[A-Za-z0-9_-]{43}$/;
const AUTHORIZATION = /^Bearer ([A-Za-z0-9_-]{43})$/;
const encoder = new TextEncoder();

export async function requestHash(request: Request): Promise<string> {
  const authToken = AUTHORIZATION.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!authToken) throw unauthorized();
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(authToken));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function sameHash(a: string, b: string): boolean {
  if (a.length !== 64 || b.length !== 64) return false;
  const subtle: SubtleCrypto & { timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean } = crypto.subtle;
  if (subtle.timingSafeEqual) return subtle.timingSafeEqual(encoder.encode(a), encoder.encode(b));
  // Portable fallback for the Node/SQLite adapter: 64 ASCII bytes, no early exit.
  let different = 0;
  for (let i = 0; i < 64; i++) different |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return different === 0;
}

export function base64Url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64Url(input: unknown, maxLength: number): Uint8Array<ArrayBuffer> {
  if (typeof input !== "string" || input.length > maxLength || !/^[A-Za-z0-9_-]+$/.test(input)) throw unauthorized();
  try {
    const bytes = Uint8Array.from(atob(input.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
    if (base64Url(bytes) !== input) throw unauthorized();
    return bytes;
  } catch { throw unauthorized(); }
}

export const randomToken = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));

export async function mac(secret: string, ...fields: (string | number)[]) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify(fields)));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function boxKey(secret: string) {
  // Secrets are opaque strings. Normalize the dedicated high-entropy secret to
  // an AES-256 key without assuming a Wrangler-specific text encoding.
  return crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", encoder.encode(secret)),
    "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(secret: string, value: string, ...context: string[]) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = encoder.encode(JSON.stringify(context));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, await boxKey(secret), encoder.encode(value));
  const result = new Uint8Array(iv.length + encrypted.byteLength);
  result.set(iv);
  result.set(new Uint8Array(encrypted), iv.length);
  return result;
}

export async function openBox(secret: string, box: Uint8Array | number[], ...context: string[]) {
  const bytes = new Uint8Array(box);
  const additionalData = encoder.encode(JSON.stringify(context));
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData },
    await boxKey(secret), bytes.slice(12));
  return new TextDecoder("utf-8", { fatal: true }).decode(plain);
}

// clientProof is the base64url raw P-256 public key. The installation keeps
// the private key non-exportable. Mutations sign a single-use server challenge.
export async function installation(proof: unknown, secret: string) {
  const bytes = fromBase64Url(proof, 87);
  if (bytes.byteLength !== 65 || bytes[0] !== 4) throw unauthorized();
  try {
    const key = await crypto.subtle.importKey("raw", bytes, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const tag = await mac(secret, "installation", base64Url(bytes));
    return { key, tag };
  } catch { throw unauthorized(); }
}
export type Installation = Awaited<ReturnType<typeof installation>>;

export async function requireSignature(request: Request, client: Installation, ...fields: (number | string)[]) {
  const signature = fromBase64Url(request.headers.get("X-Mediary-Signature"), 86);
  const signed = encoder.encode(JSON.stringify(["mediary-sync-v2", new URL(request.url).origin, ...fields]));
  if (signature.length !== 64 ||
      !await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, client.key, signature, signed)) throw unauthorized();
}
