const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const PROTOCOL = "mediary-sync/v1";
const utf8 = new TextEncoder();

function encodeBits(bytes: Uint8Array, alphabet: string, width: number): string {
  let word = 0;
  let bits = 0;
  let out = "";
  for (const byte of bytes) {
    word = (word << 8) | byte;
    bits += 8;
    while (bits >= width) {
      bits -= width;
      out += alphabet[(word >>> bits) & ((1 << width) - 1)];
    }
  }
  if (bits) out += alphabet[(word << (width - bits)) & ((1 << width) - 1)];
  return out;
}

function decodeBits(text: string, alphabet: string, width: number) {
  const out = new Uint8Array(Math.floor(text.length * width / 8));
  let word = 0;
  let bits = 0;
  let index = 0;
  for (const char of text) {
    const value = alphabet.indexOf(char);
    if (value < 0) throw new TypeError("Invalid encoded symbol");
    word = (word << width) | value;
    bits += width;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = word >>> bits;
    }
  }
  if (bits >= width || (word & ((1 << bits) - 1)) !== 0) throw new TypeError("Non-canonical encoding");
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return encodeBits(bytes, BASE64URL, 6);
}

export function base64UrlToBytes(text: string) {
  return decodeBits(text, BASE64URL, 6);
}

export async function sha256Hex(textOrBytes: string | Uint8Array): Promise<string> {
  const bytes = typeof textOrBytes === "string" ? utf8.encode(textOrBytes) : new Uint8Array(textOrBytes);
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

export interface CinemaKeys {
  vaultId: string;
  kId: CryptoKey;
  kRecord: Uint8Array;
  kBlob: Uint8Array;
}
export function importHkdf(raw: Uint8Array): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey("raw", new Uint8Array(raw), "HKDF", false, ["deriveBits", "deriveKey"]);
}

async function derivation(masterBytes: Uint8Array) {
  if (masterBytes.byteLength !== 32) throw new TypeError("A master sync key must be 32 bytes");
  const subtle = globalThis.crypto.subtle;
  const master = await importHkdf(masterBytes);
  const salt = new Uint8Array(await subtle.digest("SHA-256", utf8.encode(PROTOCOL)));
  return async (purpose: string, length = 256) => new Uint8Array(await subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info: utf8.encode(`${PROTOCOL}/${purpose}`) }, master, length,
  ));
}

async function cinemaKeys(derive: Awaited<ReturnType<typeof derivation>>): Promise<CinemaKeys> {
  const [vault, identity, kRecord, kBlob] = await Promise.all([
    derive("vault-id", 128), derive("entity-id"), derive("record-root"), derive("blob-root"),
  ]);
  const kId = await globalThis.crypto.subtle.importKey("raw", identity, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return { vaultId: encodeBits(vault, BASE32, 5).toLowerCase(), kId, kRecord, kBlob };
}

/** Managed cinemas share the record and blob domains, never a derived bearer. */
export async function deriveCinemaKeys(masterBytes: Uint8Array): Promise<CinemaKeys> {
  return cinemaKeys(await derivation(masterBytes));
}
