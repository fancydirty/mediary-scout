import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Bind-level tests for 夸克 cookie paste (C10). Real connectQuarkCookie against
 * in-memory SQLite; only QuarkCookieClient is stubbed (no network). Proves the
 * live probe runs BEFORE bind so a dead cookie never lands in connected_storages.
 */

let quarkClientConstructions = 0;
const listRequests: Array<{ provider: string; directoryId: string; page?: number }> = [];

class FakeQuarkCookieClient {
  private readonly cookie: string;
  private readonly provider: string;
  constructor(opts: { cookie: string; profile?: { key: string } }) {
    quarkClientConstructions++;
    this.cookie = opts.cookie;
    this.provider = opts.profile?.key ?? "quark";
  }
  async listItems(input: { directoryId: string; page?: number }) {
    listRequests.push({ provider: this.provider, ...input });
    if (this.cookie.includes("DEAD")) {
      throw new Error("QUARK_AUTH_FAILED: cookie dead");
    }
    return [];
  }
}

const prevPg = process.env.MEDIA_TRACK_POSTGRES_URL;

const LIVE_COOKIE = "__uid=quark_uid_live; __kps=abc";
const DEAD_COOKIE = "__uid=quark_uid_dead; __kps=DEAD";

const boot = async () => {
  process.env.MEDIA_TRACK_SQLITE_PATH = ":memory:";
  delete process.env.MEDIA_TRACK_POSTGRES_URL;
  quarkClientConstructions = 0;
  listRequests.length = 0;
  vi.resetModules();
  vi.doMock("@media-track/workflow", async () => {
    const actual = await vi.importActual<typeof import("@media-track/workflow")>("@media-track/workflow");
    return {
      ...actual,
      QuarkCookieClient: FakeQuarkCookieClient,
      createExecutorForBrand: () => {
        throw new Error("PROVISION_BOOM: no network in test");
      },
    };
  });
  return import("./workflow-runtime");
};

// Boot in the hook, not the test body: the first import of ./workflow-runtime in a
// worker is cold (the whole @media-track/workflow graph) and would count against the
// test's 5 s timeout. That import alone has taken up to ~8.5 s on a loaded dev machine
// (load avg ~30), too close to the default 10 s hookTimeout, so the hook sets its own.
const COLD_IMPORT_TIMEOUT_MS = 30_000;
let rt: typeof import("./workflow-runtime");
beforeEach(async () => {
  rt = await boot();
}, COLD_IMPORT_TIMEOUT_MS);

afterEach(() => {
  vi.doUnmock("@media-track/workflow");
  delete process.env.MEDIA_TRACK_SQLITE_PATH;
  if (prevPg !== undefined) process.env.MEDIA_TRACK_POSTGRES_URL = prevPg;
  vi.resetModules();
});

describe("connectQuarkCookie (C10 live-check before bind)", () => {
  it("dead cookie → friendly error, nothing stored", async () => {
    await expect(rt.connectQuarkCookie(DEAD_COOKIE)).rejects.toThrow(/无法用该 cookie 连接夸克/);
    expect(await rt.getWorkflowRepository().listConnectedStorages("acct_default")).toEqual([]);
    expect(quarkClientConstructions).toBeGreaterThan(0);
  });

  it("live cookie → binds with providerUid from __uid", async () => {
    const { providerUid } = await rt.connectQuarkCookie(`  ${LIVE_COOKIE}  `);
    expect(providerUid).toBe("quark_uid_live");
    const drives = await rt.getWorkflowRepository().listConnectedStorages("acct_default");
    expect(drives).toHaveLength(1);
    expect(drives[0]?.provider).toBe("quark");
    expect(drives[0]?.providerUid).toBe("quark_uid_live");
    expect((drives[0]?.payload as { cookie?: string }).cookie).toContain("__uid=quark_uid_live");
  });

  it.each(["quark", "uc"] as const)("uses only page one for the %s cookie probe", async (provider) => {
    const connect = provider === "uc" ? rt.connectUcCookie : rt.connectQuarkCookie;
    await connect(LIVE_COOKIE);
    expect(listRequests).toEqual([{ provider, directoryId: "0", page: 1 }]);
  });

  it("re-binding the same account on a 掉线 (frozen) drive brings it back: active, reason cleared", async () => {
    const repository = rt.getWorkflowRepository();
    await repository.upsertConnectedStorage({
      id: "cs_quark_seed",
      accountId: "acct_default",
      provider: "quark",
      providerUid: "quark_uid_live",
      payload: { cookie: "__uid=quark_uid_live; __kps=old" },
      createdAt: "2020-01-01T00:00:00.000Z",
    });
    await repository.setConnectedStorageStatus("cs_quark_seed", "frozen", "QUARK_AUTH_FAILED: cookie dead", "2026-09-30T00:00:00.000Z");

    await rt.connectQuarkCookie(LIVE_COOKIE);

    const stored = (await repository.listConnectedStorages("acct_default")).find((s) => s.id === "cs_quark_seed");
    expect(stored).toMatchObject({ status: "active", frozenReason: null, frozenAt: null });
  });

  it("unparseable cookie → error without network probe", async () => {
    await expect(rt.connectQuarkCookie("not-a-cookie")).rejects.toThrow(/无法从该 cookie 解析/);
    expect(quarkClientConstructions).toBe(0);
  });

  it.each(["quark", "uc"] as const)("rejects a different %s relogin before probing or provisioning", async provider => {
    const connect = provider === "uc" ? rt.connectUcCookie : rt.connectQuarkCookie;
    const repo = rt.getWorkflowRepository();
    await repo.upsertConnectedStorage({
      id: "original", accountId: "acct_default", provider, providerUid: "original_uid",
      payload: { cookie: "original cookie" }, createdAt: "2020-01-01T00:00:00.000Z",
    });
    await expect(connect(LIVE_COOKIE, "original")).rejects.toThrow(/同一个网盘账号/);
    expect(listRequests).toEqual([]);
    expect(await repo.listConnectedStorages("acct_default")).toMatchObject([{ id: "original", payload: { cookie: "original cookie" } }]);
    await connect("__uid=original_uid; __kps=fresh", "original");
    expect(await repo.listConnectedStorages("acct_default")).toMatchObject([{ id: "original", payload: { cookie: expect.stringContaining("fresh") } }]);
  });

  it("cross-account bind rejected", async () => {
    const repo = rt.getWorkflowRepository();
    await repo.createAccount({
      id: "acct_other",
      username: "other",
      passwordHash: "x",
      groupId: null,
      isOwner: false,
      createdAt: "2026-07-01T00:00:00.000Z",
    });
    await repo.upsertConnectedStorage({
      id: "cs_quark_taken",
      accountId: "acct_other",
      provider: "quark",
      providerUid: "quark_uid_live",
      label: null,
      payload: { cookie: LIVE_COOKIE },
      rootCid: "0",
      moviesCid: null,
      tvCid: null,
      animeCid: null,
      createdAt: "2026-07-01T00:00:00.000Z",
    });
    await expect(rt.connectQuarkCookie(LIVE_COOKIE)).rejects.toBeInstanceOf(rt.StorageOwnedByOtherAccountError);
  });
});
