import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settingsDriveId } from "./settings-drive";

const accountId = "acct_default";
const jwt = (sub: string, generation = 1) => `header.${Buffer.from(JSON.stringify({
  sub, exp: Math.floor(Date.now() / 1000) + 3600, generation,
})).toString("base64url")}.test`;
const tokens = (sub: string, generation = 1) => ({ accessToken: jwt(sub, generation), refreshToken: "pair-" + generation });
const profile = "pp-user";
const pair = tokens(profile), next = tokens(profile, 2);
let runtime: typeof import("./workflow-runtime");

function gateway() {
  const folders: { id: string; name: string; parent_id: string; kind: string; phase: string }[] = [];
  let revoke = false, expired = false, posts = 0;
  const fetch = vi.fn(async (raw: string, init: RequestInit) => {
    const url = new URL(raw);
    if (url.origin === "https://user.mypikpak.com" && url.pathname === "/v1/auth/token") {
      posts++;
      if (revoke) return Response.json({ error: "invalid_grant" }, { status: 400 });
      expect(new URLSearchParams(String(init.body)).get("refresh_token")).toBe(pair.refreshToken);
      await new Promise(resolve => setTimeout(resolve, 20));
      return Response.json({ access_token: next.accessToken, refresh_token: next.refreshToken });
    }
    expect(url.origin).toBe("https://pikpak.ai");
    const auth = new Headers(init.headers).get("authorization");
    if (expired && auth !== "Bearer " + next.accessToken) return Response.json({ error: { code: "unauthenticated" } }, { status: 401 });
    switch (url.pathname) {
      case "/api/v1/user/profile": return Response.json({ sub: profile });
      case "/api/v1/files": return Response.json({ items: folders.filter(row => row.parent_id === url.searchParams.get("parent_id")) });
      case "/api/v1/folders": {
        const folder = { ...JSON.parse(String(init.body)), id: "folder-" + folders.length, kind: "drive#folder", phase: "PHASE_TYPE_COMPLETE" };
        folders.push(folder);
        return Response.json(folder, { status: 201 });
      }
      case "/api/v1/about": return Response.json({ quota: { usage: "777", limit: "-1" } });
      case "/api/v1/files/movie/links": return Response.json({ file_id: "movie", links: [{ kind: "content", url: "https://cdn.example.com/video" }] });
      default: throw new Error("Unexpected provider operation");
    }
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, folders, expire: (revoked = false) => { expired = true; revoke = revoked; }, posts: () => posts };
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  vi.stubEnv("MEDIA_TRACK_POSTGRES_URL", "");
  vi.stubEnv("MEDIA_TRACK_STORAGE_ADAPTER", "115");
  runtime = await import("./workflow-runtime");
}, 30_000);
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetModules(); });

describe("PikPak connection on the SQLite desktop profile", () => {
  it("provisions all CIDs, coalesces 401 across playback, indexing, probing and space cache and adopts the durable result", async () => {
    const api = gateway();
    const repo = runtime.getWorkflowRepository();
    await expect(runtime.connectPikPak(pair)).resolves.toEqual({ providerUid: profile });
    const drive = (await repo.findConnectedStorageByUid("pikpak", profile))!;
    expect(api.folders).toHaveLength(4);
    expect(api.folders[0]!.parent_id).toBe("");
    expect(api.folders.slice(1).every(f => f.parent_id === drive.rootCid)).toBe(true);
    expect(new Set([drive.rootCid, drive.tvCid, drive.moviesCid, drive.animeCid])).toEqual(new Set(api.folders.map(row => row.id)));
    expect(drive.payload).toMatchObject({ ...pair, meta: { credentialEpoch: 1 } });
    api.expire();
    const video = runtime.createPlaybackExecutorForStorage(drive);
    const scan = runtime.createScanExecutorForStorage(drive);
    const stale = runtime.createLibraryCleanupExecutorForStorage(drive);
    const [link, categories, space, connection] = await Promise.all([
      video.getDownloadUrl!({ fileId: "movie" }), scan.listChildDirectories(drive.rootCid!),
      runtime.resolveCachedDriveSpace(accountId, drive.id), runtime.testConnection(accountId, drive.id),
    ]);
    expect(link).toMatchObject({ supportsRedirect: true, headers: {} });
    expect(categories).toHaveLength(3);
    expect(space).toEqual({ usedBytes: 777, totalBytes: -1 });
    expect(connection).toMatchObject({ ok: true, status: "active" });
    expect(await repo.getDriveSpaceCache!(drive.id)).toMatchObject(space!);
    const calls = api.fetch.mock.calls.length;
    expect(await runtime.resolveCachedDriveSpace(accountId, drive.id)).toEqual(space);
    expect(api.fetch).toHaveBeenCalledTimes(calls);
    await stale.listChildDirectories(drive.rootCid!);
    expect(api.posts()).toBe(1);
    expect((await repo.findConnectedStorageByUid("pikpak", profile))?.payload).toMatchObject({ ...next, meta: { credentialEpoch: 2 } });
  });

  it("applies drive_order to Settings, queue selection and acquisition, with fallback on a freeze", async () => {
    gateway();
    const repo = runtime.getWorkflowRepository();
    await repo.upsertConnectedStorage({ accountId, id: "existing-115", provider: "pan115", providerUid: "uid1",
      payload: { cookie: "UID=uid1" }, label: "115", createdAt: "2025-10-01T00:00:00Z",
      rootCid: "root", tvCid: "tv", moviesCid: "movies", animeCid: "anime" });
    await repo.upsertDriveSpaceCache!({ storageId: "existing-115", totalBytes: 200, usedBytes: 10, probedAt: new Date().toISOString() });
    await runtime.connectPikPak(pair);
    const row = (await repo.findConnectedStorageByUid("pikpak", profile))!;
    expect((await runtime.resolveQueueStorage(accountId)).id).toBe("existing-115");
    await runtime.setAccountDriveOrder(accountId, [row.id, "existing-115", row.id]);
    expect(await runtime.getAccountDriveOrder(accountId)).toEqual([row.id, "existing-115"]);
    const settings = await runtime.getAccountConnectedStorages();
    expect(settings.map(view => view.provider)).toEqual(["pikpak", "pan115"]);
    expect(JSON.stringify(settings)).not.toContain(pair.refreshToken);
    expect(await runtime.resolveQueueStorage(accountId)).toMatchObject({ id: row.id, provider: "pikpak", frozen: false });
    expect((await runtime.resolveAccountActiveDrives(accountId)).map(view => view.provider)).toEqual(["pikpak", "pan115"]);
    await repo.setConnectedStorageStatus(row.id, "frozen", "reauthorize", new Date().toISOString());
    expect((await runtime.resolveQueueStorage(accountId)).id).toBe("existing-115");
    expect(await runtime.resolveQueueStorage(accountId, row.id)).toMatchObject({ id: row.id, provider: "pikpak", frozen: true });
    expect((await runtime.resolveAccountActiveDrives(accountId)).map(view => view.provider)).toEqual(["pan115"]);
  });

  it("rejects a mismatched subject or rebind target and reactivates a frozen drive without replacing its CIDs", async () => {
    const api = gateway();
    const repo = runtime.getWorkflowRepository();
    await expect(runtime.connectPikPak(tokens("wrong"))).rejects.toThrow("PIKPAK_PROFILE_INVALID");
    expect(api.folders).toHaveLength(0);
    await runtime.connectPikPak(pair);
    const row = (await repo.findConnectedStorageByUid("pikpak", profile))!;
    await expect(runtime.connectPikPak(next, "wrong")).rejects.toThrow("同一个网盘账号");
    api.expire(true);
    expect(await runtime.testConnection(accountId, row.id)).toMatchObject({ ok: false, status: "frozen" });
    expect((await repo.findConnectedStorageByUid("pikpak", profile))?.status).toBe("frozen");
    await runtime.connectPikPak(next, settingsDriveId(row.id, row.providerUid));
    expect(await repo.findConnectedStorageByUid("pikpak", profile)).toMatchObject({
      id: row.id, status: "active", rootCid: row.rootCid, moviesCid: row.moviesCid, tvCid: row.tvCid, animeCid: row.animeCid,
      payload: { ...next, meta: { credentialEpoch: 2 } },
    });
    expect(api.folders).toHaveLength(4);
  });

  it("keeps the last quota while freezing a revoked grant found by a background space check", async () => {
    const api = gateway();
    const repo = runtime.getWorkflowRepository();
    await runtime.connectPikPak(pair);
    const row = (await repo.findConnectedStorageByUid("pikpak", profile))!;
    const cached = await runtime.resolveCachedDriveSpace(accountId, row.id);
    api.expire(true);
    expect(await runtime.resolveCachedDriveSpace(accountId, row.id, "active", { forceRefresh: true })).toEqual(cached);
    expect((await repo.findConnectedStorageByUid("pikpak", profile))?.status).toBe("frozen");
    expect(api.posts()).toBe(1);
  });

  it("rejects cross-account ownership before provisioning", async () => {
    const api = gateway();
    const repo = runtime.getWorkflowRepository();
    await repo.upsertConnectedStorage({ accountId: "another-account", id: "existing", providerUid: profile,
      provider: "pikpak", payload: pair, createdAt: new Date().toISOString() });
    await expect(runtime.connectPikPak(next)).rejects.toBeInstanceOf(runtime.StorageOwnedByOtherAccountError);
    expect(api.folders).toHaveLength(0);
    expect((await repo.findConnectedStorageByUid("pikpak", profile))?.payload).toMatchObject(pair);
  });
});
