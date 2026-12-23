import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { vi } from "vitest";
import { createSqliteWorkflowRepository, DEFAULT_ACCOUNT_ID, type WorkflowRepository } from "@media-track/workflow";
import type { DeviceGrant, MediarySyncV2Client } from "@media-track/workflow/sync";
import { ManagedCinema } from "./v2";
import { protectedFiles } from "./v2-protection";
import type { DriveModes } from "./drive-policy";

interface Fixture {
  publicKeys: Record<string, string>; transport: typeof fetch; routes: string[]; clock: { now: number };
  sql: Database.Database; bucket: { objects: Map<string, ArrayBuffer> };
  app(kind?: "desktop" | "mobile" | "nas"): Promise<{
    client: MediarySyncV2Client; login(): ReturnType<MediarySyncV2Client["me"]>;
  }>;
  cinema(surface?: "desktop" | "nas"): Promise<{ client: MediarySyncV2Client; session: DeviceGrant }>;
  count(table: string): number; advance(ms?: number): void; pay(ref?: string): void; refund(ref?: string): void;
  close(): Promise<void>; flush(): Promise<void>;
}

/** Real v2 Worker, real SQLite partitions, private per-installation test keys.
 * No hooks are installed on the production transport or endpoint selection. */
export async function managedFixture() {
  const { cinemaFixture, fixtureCode } = await vi.importActual<{
    cinemaFixture(): Promise<Fixture>; fixtureCode(f: Fixture): string;
  }>("../../../../workers/mediary-sync/src/cinema-fixture.ts");
  const { address } = await vi.importActual<{ address: string }>("../../../../workers/mediary-sync/src/billing-fixture.ts");
  const f = await cinemaFixture();
  if (vi.isFakeTimers()) Object.defineProperty(f.clock, "now", {
    get: () => new Date().getTime(), set: (now: number) => vi.setSystemTime(now),
  });
  const directory = mkdtempSync(join(tmpdir(), "mediary-s5-"));
  const cleanup: Array<() => Promise<void> | void> = [];
  const transport = vi.fn<typeof fetch>((url, init) => f.transport(url, init));
  let index = 0;
  function device(surface: "desktop" | "nas" = "desktop", profile = DEFAULT_ACCOUNT_ID, existing?: WorkflowRepository) {
    const dataDir = join(directory, "device-" + ++index);
    const database = existing ? undefined : createSqliteWorkflowRepository({ path: join(directory, "local-" + index + ".sqlite") });
    const local = existing ?? database!;
    const faults = { offline: false, offset: 0 };
    const keys = protectedFiles(join(dataDir, "keys"));
    function open() {
      const s = new ManagedCinema({
        surface, profile, local, dataDir, keys, audience: "sync-test", publicKeys: f.publicKeys,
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
