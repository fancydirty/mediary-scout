import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type SystemStorage = Pick<Electron.SafeStorage, "isEncryptionAvailable" | "getSelectedStorageBackend" | "encryptString" | "decryptString">;

/** Called only by Electron's private server child. No preload or renderer
 * channel can encrypt, read or delete an installation or partition key. */
export function protectedKey(storage: SystemStorage, root: string, operation: string, id: string): string {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid key name");
  const file = join(root, id);
  if (operation === "destroy") {
    rmSync(file, { force: true });
    return "";
  }
  if (!storage.isEncryptionAvailable() || (process.platform === "linux" &&
      ["basic_text", "unknown"].includes(storage.getSelectedStorageBackend()))) throw new Error("Secure storage is unavailable");
  if (operation === "create") {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!lstatSync(root).isDirectory()) throw new Error("Invalid storage");
    const key = randomBytes(32).toString("base64url");
    writeFileSync(file, storage.encryptString(id + ":" + key), { flag: "wx", mode: 0o600, flush: true });
    return key;
  }
  if (operation !== "get" || !lstatSync(file).isFile()) throw new Error("Invalid storage");
  const value = storage.decryptString(readFileSync(file));
  if (!value.startsWith(id + ":") || value.length !== id.length + 44) throw new Error("Unrecognized Sync key");
  return value.slice(id.length + 1);
}

export function attachProtectedKeys(child: ChildProcess, storage: SystemStorage, root: string) {
  child.on("message", (msg: { type?: string; operation?: string; id?: string; requestId?: string } | null) => {
    if (msg?.type !== "sync:key" || !child.connected || !msg.requestId) return;
    let key: string | undefined;
    try { key = protectedKey(storage, root, msg.operation ?? "", msg.id ?? ""); } catch { /* fail closed */ }
    child.send({ type: "sync:key-result", requestId: msg.requestId, key }, () => {});
  });
}
