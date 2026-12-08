const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const encoder = new TextEncoder();

export const utf8Encode = (value: string) => encoder.encode(value);

export function utf8Decode(bytes: Uint8Array, options?: { fatal?: boolean }): string {
  // Keep a leading BOM just as other UTF-8 code points. Callers that want to
  // treat it as a signature (rather than content) should opt into that policy.
  return new TextDecoder("utf-8", { ignoreBOM: true, fatal: options?.fatal ?? false }).decode(bytes);
}

export function base64EncodeStd(bytes: Uint8Array): string {
  let result = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    result += BASE64[a >>> 2]! + BASE64[((a & 3) << 4) | ((b ?? 0) >>> 4)]! +
      (b === undefined ? "=" : BASE64[((b & 15) << 2) | ((c ?? 0) >>> 6)]!) +
      (c === undefined ? "=" : BASE64[c & 63]!);
  }
  return result;
}

function base64Value(code: number): number {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  if (code === 43 || code === 45) return 62;
  if (code === 47 || code === 95) return 63;
  return -1;
}

/** Transport decoder, deliberately not suitable for validating canonical sync keys. */
export function base64DecodeLenient(input: string): Uint8Array {
  // Match the legacy decoder's low-byte coercion (including the padding
  // sentinel), without allocating for input after the first padding byte.
  let end = 0;
  while (end < input.length && (input.charCodeAt(end) & 0xff) !== 61) end++;
  const out = new Uint8Array(Math.floor(end * 3 / 4));
  let word = 0;
  let bits = 0;
  let length = 0;
  for (let i = 0; i < end; i++) {
    const code = input.charCodeAt(i) & 0xff;
    const value = base64Value(code);
    if (value < 0) continue;
    word = (word << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[length++] = word >>> bits;
    }
  }
  return out.subarray(0, length);
}

export const base64UrlDecodeToUtf8 = (segment: string) => utf8Decode(base64DecodeLenient(segment));

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    let c = (crc ^ byte) & 0xff;
    for (let j = 0; j < 8; j++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function randomBytes(length: number): Uint8Array {
  if (!Number.isSafeInteger(length) || length < 0) throw new RangeError("Invalid random byte count");
  const bytes = new Uint8Array(length);
  for (let i = 0; i < bytes.length; i += 65_536) globalThis.crypto.getRandomValues(bytes.subarray(i, i + 65_536));
  return bytes;
}

export function randomUuid(): string {
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function hmacSha1HexUpper(key: string | Uint8Array, message: string | Uint8Array): Promise<string> {
  const toBytes = (value: string | Uint8Array) => typeof value === "string" ? encoder.encode(value) : new Uint8Array(value);
  const raw = toBytes(key);
  // WebCrypto rejects empty HMAC keys. A single zero byte has identical HMAC
  // semantics to an empty key (both zero-pad to the hash block size).
  const subtle = globalThis.crypto.subtle;
  const imported = await subtle.importKey("raw", raw.length ? raw : new Uint8Array(1), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const digest = new Uint8Array(await subtle.sign("HMAC", imported, toBytes(message)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
}
