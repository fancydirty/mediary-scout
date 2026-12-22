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

export function generateMasterSyncKey() {
  return globalThis.crypto.getRandomValues(new Uint8Array(32));
}

function encodeMaster(masterBytes: Uint8Array): string {
  if (masterBytes.byteLength !== 32) throw new TypeError("A master sync key must be 32 bytes");
  return encodeBits(masterBytes, BASE32, 5);
}

export function formatMasterSyncKey(masterBytes: Uint8Array): string {
  return `MS1-${encodeMaster(masterBytes).match(/.{4}/g)!.join("-")}`;
}

export function parseMasterSyncKey(input: string) {
  const compact = input.trim().replace(/[\s-]/g, "");
  if (!/^[Mm][Ss]1[A-Za-z0-9]{52}$/.test(compact)) throw new TypeError("Invalid master sync key format");
  return decodeBits(compact.slice(3).toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1"), BASE32, 5);
}

export interface SyncPairing {
  masterBytes: Uint8Array;
  formattedKey: string;
  serverUrl?: string;
}

/** Syntax only. A pairing URI never grants permission to use insecure transport. */
export function validateSyncServerUrl(input: string): URL {
  const url = new URL(input);
  if (!/^https?:\/\//i.test(input) || !["http:", "https:"].includes(url.protocol) ||
      url.username || url.password || /^https?:\/\/[^/?#]*@/i.test(input)) {
    throw new TypeError("Sync server URL must use HTTP(S) without credentials");
  }
  return url;
}

export function formatSyncPairingUri(masterBytes: Uint8Array, serverUrl?: string): string {
  if (serverUrl !== undefined) validateSyncServerUrl(serverUrl);
  return `mediary-sync://pair?v=1&k=${encodeMaster(masterBytes)}` +
    (serverUrl === undefined ? "" : `&s=${encodeURIComponent(serverUrl)}`);
}

export function parseSyncPairingUri(input: string): SyncPairing {
  let url: URL;
  try { url = new URL(input.trim()); } catch { throw new TypeError("Invalid sync pairing URI"); }
  if (url.protocol !== "mediary-sync:" || url.host !== "pair" || url.pathname || url.hash ||
      url.username || url.password) throw new TypeError("Invalid sync pairing URI");
  const versions = url.searchParams.getAll("v");
  const keys = url.searchParams.getAll("k");
  const servers = url.searchParams.getAll("s");
  if (versions.length !== 1 || versions[0] !== "1" || keys.length !== 1 ||
      !/^[0-9A-HJKMNP-TV-Z]{52}$/.test(keys[0]!) || servers.length > 1) {
    throw new TypeError("Invalid sync pairing parameters");
  }
  const masterBytes = decodeBits(keys[0]!, BASE32, 5);
  const serverUrl = servers[0];
  if (serverUrl !== undefined) validateSyncServerUrl(serverUrl);
  return { masterBytes, formattedKey: formatMasterSyncKey(masterBytes), ...(serverUrl === undefined ? {} : { serverUrl }) };
}

export function parseMasterSyncKeyOrUri(input: string): SyncPairing {
  if (/^mediary-sync:/i.test(input.trim())) return parseSyncPairingUri(input);
  const masterBytes = parseMasterSyncKey(input);
  return { masterBytes, formattedKey: formatMasterSyncKey(masterBytes) };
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
export interface VaultKeys extends CinemaKeys {
  authToken: string;
  authHash: string;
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

export async function deriveVaultKeys(masterBytes: Uint8Array): Promise<VaultKeys> {
  const derive = await derivation(masterBytes);
  const [keys, token] = await Promise.all([cinemaKeys(derive), derive("auth-token")]);
  const authToken = bytesToBase64Url(token);
  return { ...keys, authToken, authHash: await sha256Hex(authToken) };
}
