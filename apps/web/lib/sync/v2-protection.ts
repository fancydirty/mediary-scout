import { createCipheriv, createDecipheriv, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { InstallationProof, LeasePublicKeys } from "@media-track/workflow/sync";

export type KeyOperation = "create" | "get" | "destroy";
export type ProtectedKeys = (operation: KeyOperation, id: string) => Promise<Buffer>;
const invalid = () => new Error("Protected Sync storage is unavailable");
const validId = (id: string) => /^[a-f0-9]{32}$/.test(id);
export const newKeyId = () => randomBytes(16).toString("hex");

/** Production Ed25519 lease verification pins (public keys only). */
export const PRODUCTION_LEASE_PUBLIC_KEYS: LeasePublicKeys = Object.freeze({
  "prod-1": "1hJxV_wk0YKkwTpeege02tVo0VYg8nvRbLp5N0hyGu4",
});

export function syncBuild(env: NodeJS.ProcessEnv = process.env) {
  const controlled = env.NODE_ENV !== "production" || env.MEDIARY_SYNC_TEST_BUILD === "1";
  const test = controlled && env.MEDIARY_SYNC_URL === "https://sync-test.mediaryscout.app";
  const audience = test ? "sync-test" as const : "sync" as const;
  // Production pins are supplied in a signed release. A runtime setting can
  // neither replace them nor redirect a production installation to a test host.
  let publicKeys: LeasePublicKeys = PRODUCTION_LEASE_PUBLIC_KEYS;
  if (test) {
    publicKeys = env.LEASE_PUBLIC_KEYS ? JSON.parse(env.LEASE_PUBLIC_KEYS) : {};
  }
  return { audience, publicKeys };
}

/** NAS only. New key files are never opened for overwrite. An absent or
 * misconfigured volume must not silently become a new installation. */
export function protectedFiles(root: string): ProtectedKeys {
  return async (op, id) => {
    if (!validId(id) || !root || !process.getuid) throw invalid();
    if (op === "create") await mkdir(root, { recursive: true, mode: 0o700 });
    const dir = await lstat(root).catch(err => {
      if (op === "destroy" && err.code === "ENOENT") return null;
      throw err;
    });
    if (!dir) return Buffer.alloc(0);
    if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) throw invalid();
    const path = join(root, id);
    if (op === "destroy") {
      await unlink(path).catch(err => { if (err.code !== "ENOENT") throw err; });
      const parent = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
      try { await parent.sync(); } finally { await parent.close(); }
      return Buffer.alloc(0);
    }
    const flags = op === "get" ? constants.O_RDONLY : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
    const file = await open(path, flags | constants.O_NOFOLLOW, 0o600);
    try {
      const s = await file.stat();
      if (!s.isFile() || s.uid !== process.getuid() || (s.mode & 0o777) !== 0o600 || s.nlink !== 1) throw invalid();
      if (op === "create") {
        const key = randomBytes(32);
        await file.writeFile(key);
        await file.sync();
        const parent = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
        try { await parent.sync(); } finally { await parent.close(); }
        return key;
      }
      if (s.size !== 32) throw invalid();
      const key = await file.readFile();
      if (key.length !== 32) throw invalid();
      return key;
    } finally { await file.close(); }
  };
}

/** Private Node child-process channel. No renderer or loopback key API. */
export const desktopKeys: ProtectedKeys = (operation, id) => new Promise((resolve, reject) => {
  if (process.env.MEDIARY_SYNC_DESKTOP_PIPE !== "1" || !process.send || !process.connected || !validId(id)) return reject(invalid());
  const requestId = randomUUID();
  const timeout = setTimeout(() => finish(), 10_000);
  const receive = (msg: { type?: string; requestId?: string; key?: string } | null) => {
    if (msg?.type === "sync:key-result" && msg.requestId === requestId) finish(msg.key);
  };
  function finish(encoded?: string) {
    clearTimeout(timeout);
    process.off("message", receive);
    const key = typeof encoded === "string" && Buffer.from(encoded, "base64url");
    if (key && key.length === (operation === "destroy" ? 0 : 32)) resolve(key);
    else reject(invalid());
  }
  process.on("message", receive);
  process.send({ type: "sync:key", operation, id, requestId }, err => { if (err) finish(); });
});

export function seal(key: Buffer, purpose: string, value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(purpose));
  const bytes = Buffer.from(JSON.stringify(value));
  try {
    return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]).toString("base64url");
  } finally { bytes.fill(0); }
}

export function unseal<T>(key: Buffer, purpose: string, value: string): T {
  const bytes = Buffer.from(value, "base64url");
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(purpose));
  cipher.setAuthTag(bytes.subarray(-16));
  const plain = Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
  try { return JSON.parse(plain.toString()); } finally { plain.fill(0); }
}

export function createInstallationBox(key: Buffer) {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = pair.publicKey.export({ format: "jwk" });
  const clientProof = Buffer.concat([Buffer.from([4]), Buffer.from(x!, "base64url"), Buffer.from(y!, "base64url")]).toString("base64url");
  const pkcs8 = pair.privateKey.export({ format: "der", type: "pkcs8" });
  try { return { clientProof, box: seal(key, clientProof, pkcs8.toString("base64url")) }; }
  finally { pkcs8.fill(0); }
}

export async function installationProof(key: Buffer, { clientProof, box }: ReturnType<typeof createInstallationBox>): Promise<InstallationProof> {
  const pkcs8 = Buffer.from(unseal<string>(key, clientProof, box), "base64url");
  try {
    const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    return { clientProof, privateKey };
  } finally { pkcs8.fill(0); }
}
