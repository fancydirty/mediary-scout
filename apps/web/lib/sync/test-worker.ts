import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { createSqliteWorkflowRepository, DEFAULT_ACCOUNT_ID, type WorkflowRepository } from "@media-track/workflow";
import { address, cinemaFixture, fixtureCode, type CinemaFixture } from "../../../../packages/workflow/tests/fixtures/cinema.js";
import { ManagedCinema } from "./v2";
import { protectedFiles, type ProtectedKeys } from "./v2-protection";
import type { DriveModes } from "./drive-policy";

const invalidTestStorage = () => new Error("Protected Sync storage is unavailable");

/** Windows-only test key store adhering to the ProtectedKeys contract without weakening production protectedFiles(). */
export function windowsTestProtectedFiles(root: string): ProtectedKeys {
  return async (op, id) => {
    if (!/^[a-f0-9]{32}$/.test(id) || !root) throw invalidTestStorage();
    if (op === "create") await mkdir(root, { recursive: true, mode: 0o700 });
    const dir = await lstat(root).catch((err: NodeJS.ErrnoException) => {
      if (op === "destroy" && err.code === "ENOENT") return null;
      throw err;
    });
    if (!dir) return Buffer.alloc(0);
    if (!dir.isDirectory()) throw invalidTestStorage();
    const path = join(root, id);
    if (op === "destroy") {
      await unlink(path).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      });
      return Buffer.alloc(0);
    }
    if (op === "create") {
      const key = randomBytes(32);
      await writeFile(path, key, { flag: "wx", mode: 0o600, flush: true });
      return key;
    }
    if (op !== "get") throw invalidTestStorage();
    const entry = await lstat(path);
    if (!entry.isFile() || entry.size !== 32) throw invalidTestStorage();
    const key = await readFile(path);
    if (key.length !== 32) throw invalidTestStorage();
    return key;
  };
}

/** Signed v2 client requests, memory transport and real local SQLite partitions. */
export async function managedFixture() {
  const f: CinemaFixture = await cinemaFixture();
  const directory = mkdtempSync(join(tmpdir(), "mediary-s5-"));
  const cleanup: Array<() => Promise<void> | void> = [];
  const transport = vi.fn<typeof fetch>((url, init) => f.transport(url, init));
  let index = 0;
  function device(surface: "desktop" | "nas" = "desktop", profile = DEFAULT_ACCOUNT_ID, existing?: WorkflowRepository, connectionString?: string) {
    const dataDir = join(directory, "device-" + ++index);
    const database = existing ? undefined : createSqliteWorkflowRepository({ path: join(directory, "local-" + index + ".sqlite") });
    const local = existing ?? database!;
    const faults = { offline: false, offset: 0 };
    const keysRoot = join(dataDir, "keys");
    const keys = process.platform === "win32" ? windowsTestProtectedFiles(keysRoot) : protectedFiles(keysRoot);
    function open() {
      const s = new ManagedCinema({
        surface, profile, local, dataDir, keys, ...(connectionString ? { connectionString } : {}), audience: "sync-test", publicKeys: f.publicKeys,
        transport: (url, init) => faults.offline ? Promise.reject(new Error("offline")) : transport(url, init),
        clock: () => ({ boot: "s5-test", clock: "test", elapsed: f.clock.now, includesSleep: true, wall: f.clock.now + faults.offset }),
      });
      cleanup.push(() => s.close());
      return s;
    }
    if (database) cleanup.push(() => database.close());
    const s = open();
    const repo = s.repository;
    const login = async (email = address) => {
      f.advance();
      await s.action({ op: "send", email });
      return s.action({ op: "verify", code: fixtureCode(f) });
    };
    const start = async (choices?: DriveModes) => {
      await login();
      f.pay();
      const driveModes = choices ?? Object.fromEntries((await local.listConnectedStorages(profile)).map(d => [d.id, "synced" as const]));
      return s.action({ op: "start", driveModes });
    };
    const joinCinema = async (modes: DriveModes = {}, choice: "cloud-only" | "merge" = "cloud-only") => {
      await login();
      const candidate = await s.action({ op: "preview" });
      if (!candidate.preview) return candidate;
      return s.action({ op: "join", revision: candidate.preview.revision, choice, driveModes: modes });
    };
    const promote = async (mode: "replace" | "handoff" | "takeover" = "takeover") => {
      if (!(await s.summary()).mayRequestOwnDeletion) await login();
      f.advance();
      await s.action({ op: "challenge", purpose: "switch_host" });
      return s.action({ op: "switch", mode, code: fixtureCode(f), confirm: true });
    };
    const proof = async (purpose: "delete_account" | "wipe_cinema") => {
      f.advance();
      await s.action({ op: "challenge", purpose });
      const result = await s.action({ op: "verify-intent", purpose, code: fixtureCode(f) });
      if (!result.proof) throw new Error("Missing local confirmation");
      return result.proof;
    };
    const slot = async () => (await s.summary()).devices!.find(d => d.self)!.slot;
    return { repo, s, local, faults, profile, login, start, open, slot, promote, proof, joinCinema };
  }
  async function close() {
    try { for (const dispose of cleanup.splice(0).reverse()) await dispose(); }
    finally { rmSync(directory, { recursive: true, force: true }); await f.close(); }
  }
  return { f, transport, device, close, code: () => fixtureCode(f), address };
}
export type ManagedFixture = Awaited<ReturnType<typeof managedFixture>>;
