import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

/**
 * Re-scanning the same 115 account on a 掉线 (frozen) drive. Real completePan115QrLogin
 * against in-memory SQLite; only the QR login client is stubbed (no network): its
 * exchangeCookie hands back a fresh cookie for the same UID.
 */

class FakePan115QrLoginClient {
  async exchangeCookie() {
    return { cookie: "UID=103164004_A1_1; CID=fresh; SEID=fresh", userName: "tester", app: "alipaymini" };
  }
}

const prevPg = process.env.MEDIA_TRACK_POSTGRES_URL;
const prevCookie = process.env.PAN115_COOKIE;

// Cold import of ./workflow-runtime can take several seconds on a loaded machine: boot in
// the hook with its own timeout (see pan123-connect.test.ts).
const COLD_IMPORT_TIMEOUT_MS = 30_000;
let rt: typeof import("./workflow-runtime");
beforeEach(async () => {
  process.env.MEDIA_TRACK_SQLITE_PATH = ":memory:";
  delete process.env.MEDIA_TRACK_POSTGRES_URL;
  vi.resetModules();
  vi.doMock("@media-track/workflow", async () => {
    const actual = await vi.importActual<typeof import("@media-track/workflow")>("@media-track/workflow");
    return { ...actual, Pan115QrLoginClient: FakePan115QrLoginClient };
  });
  rt = await import("./workflow-runtime");
}, COLD_IMPORT_TIMEOUT_MS);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("@media-track/workflow");
  delete process.env.MEDIA_TRACK_SQLITE_PATH;
  if (prevPg !== undefined) process.env.MEDIA_TRACK_POSTGRES_URL = prevPg;
  if (prevCookie === undefined) delete process.env.PAN115_COOKIE;
  else process.env.PAN115_COOKIE = prevCookie;
  vi.resetModules();
});

describe("completePan115QrLogin on a frozen drive", () => {
  it("backfills the legacy mirror, seals a QR refresh and hydrates the new cookie after restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pan115-qr-"));
    const path = join(dir, "mediary.db");
    vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", path);
    vi.stubEnv("MEDIARY_MASTER_KEY", randomBytes(32).toString("hex"));
    vi.stubEnv("MEDIARY_MASTER_KEY_FILE", undefined);
    const { createSqliteWorkflowRepository } = await import("@media-track/workflow");
    const raw = createSqliteWorkflowRepository({ path });
    await raw.setSetting("pan115.cookie", "UID=103164004_A1_1; CID=old; SEID=old");
    raw.close();
    const close = async (runtime: typeof rt) =>
      (runtime.getWorkflowRepository() as ReturnType<typeof createSqliteWorkflowRepository>).close();
    try {
      try {
        await rt.runStartupMigrations();
        await rt.hydratePan115CookieFromDb();
        expect(process.env.PAN115_COOKIE).toContain("CID=old");
        await rt.completePan115QrLogin({ session: { uid: "u", time: 1, sign: "s", qrcodeContent: "q" } });
      } finally { await close(rt); }
      const db = new Database(path, { readonly: true });
      try {
        expect(db.prepare("SELECT value FROM app_settings WHERE key='pan115.cookie'").pluck().get()).toMatch(/^mediary:vault:v1:/);
        expect(db.prepare("SELECT payload FROM connected_storages").pluck().get()).not.toContain("CID=fresh");
      } finally { db.close(); }
      delete process.env.PAN115_COOKIE;
      vi.resetModules();
      const restart = await import("./workflow-runtime");
      try {
        await restart.runStartupMigrations();
        await restart.hydratePan115CookieFromDb();
        expect(process.env.PAN115_COOKIE).toContain("CID=fresh");
      } finally { await close(restart); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, COLD_IMPORT_TIMEOUT_MS);

  it("re-scanning the same account brings the drive back: active, reason cleared, CIDs kept", async () => {
    const repository = rt.getWorkflowRepository();
    await repository.upsertConnectedStorage({
      id: "cs_103164004",
      accountId: "acct_default",
      provider: "pan115",
      providerUid: "103164004",
      label: "tester",
      payload: { cookie: "UID=103164004_A1_1; CID=old; SEID=old" },
      tvCid: "tv-1",
      createdAt: "2020-01-01T00:00:00.000Z",
    });
    await repository.setConnectedStorageStatus("cs_103164004", "frozen", "PAN115_COOKIE_EXPIRED", "2026-09-30T00:00:00.000Z");

    await rt.completePan115QrLogin({ session: { uid: "u", time: 1, sign: "s", qrcodeContent: "q" } });

    const stored = (await repository.listConnectedStorages("acct_default")).find((s) => s.id === "cs_103164004");
    expect(stored).toMatchObject({ status: "active", frozenReason: null, frozenAt: null, tvCid: "tv-1" });
    expect((stored?.payload as { cookie?: string }).cookie).toContain("CID=fresh");
  });
});
