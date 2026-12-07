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
