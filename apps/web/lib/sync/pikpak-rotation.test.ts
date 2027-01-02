import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { DEFAULT_ACCOUNT_ID as accountId, InMemoryWorkflowRepository, hasUsableCredential } from "@media-track/workflow";
import { copyCheckAddress, parseSyncedDriveCredential, sanitizeCredentialForSync } from "@media-track/workflow/sync";
import { keepaliveRotatingDriveTokens } from "../workflow-runtime";
import { DRIVE_MODES_KEY, exportDrive, isPortableDriveKey, portableDriveKey, receiveDriveCredential } from "./drive-policy";
import { managedSession } from "./v2-access";

const jwt = (seconds: number) => `header.${Buffer.from(JSON.stringify({ sub: "owner", exp: Math.floor(Date.now()/1000) + seconds })).toString("base64url")}.sig`;
const original = { accessToken: jwt(90), refreshToken: "previous", meta: { credentialEpoch: 4, localDetail: "private" } };
const rotated = { accessToken: jwt(7200), refreshToken: "new" };
const drive = { id: "pp", providerUid: "owner", provider: "pikpak", payload: original, accountId,
  rootCid: "m", tvCid: "t", moviesCid: "f", animeCid: "a", createdAt: "2027-01-02T00:00:00.000Z" };
const projection = { ...drive, provider_uid: drive.providerUid, root_cid: drive.rootCid, created_at: drive.createdAt };
const run = (repo: InMemoryWorkflowRepository) => keepaliveRotatingDriveTokens(accountId, { force: true, repository: repo });
afterEach(() => { vi.unstubAllGlobals(); });

async function profile(role: "host" | "viewer" = "host") {
  const repo = new InMemoryWorkflowRepository();
  const handoff = vi.fn(), wake = vi.fn();
  Object.assign(repo, { [managedSession]: { attached: true, role, signal: new AbortController().signal, start: async () => {},
    decision: async () => ({ access: { view: "cinema", role } }), duringCredentialRotation: (work: () => unknown) => work(),
    holdCredentialHandoff: () => handoff, wakeProgressSync: wake } });
  await repo.upsertConnectedStorage(drive);
  return { repo, wake, handoff };
}

describe("PikPak Sync identity and host-only single-use grant", () => {
  it("uses a stable drive key, scrubs unexpected credential fields, and excludes local overrides", () => {
    const key = portableDriveKey("pikpak", "owner");
    expect(key).toBe("pikpak:owner");
    expect(isPortableDriveKey(key!)).toBe(true);
    expect(copyCheckAddress("movie:55:s1:pikpak:owner:MOVIE")?.driveKey).toBe(key);
    expect(hasUsableCredential("pikpak", original)).toBe(true);
    expect(hasUsableCredential("pikpak", { accessToken: "a" })).toBe(false);
    const exported = exportDrive(projection, {})!;
    expect(exported).toMatchObject({ provider: "pikpak", providerUid: "owner", credentialEpoch: 4 });
    expect(exported.credential).not.toContain("private");
    expect(parseSyncedDriveCredential(exported)).toEqual({ provider: "pikpak", accessToken: original.accessToken, credentialEpoch: 4 });
    expect(receiveDriveCredential("pikpak", exported, undefined)?.payload).toMatchObject({
      accessToken: original.accessToken, refreshToken: original.refreshToken, meta: { credentialEpoch: 4 },
    });
    expect(receiveDriveCredential("pikpak", { ...exported, credentialEpoch: 2 }, projection)).toBeNull();
    expect(receiveDriveCredential("pikpak", { ...exported, providerUid: "other" }, undefined)).toBeNull();
    for (const id of [key!, drive.id]) {
      const local = exportDrive(projection, { [id]: "local_override" });
      expect(local?.credentialEpoch).toBe(0);
      expect(local).not.toHaveProperty("credential");
    }
    fc.assert(fc.property(fc.string(), extra => {
      const cleaned = JSON.parse(sanitizeCredentialForSync("pikpak", JSON.stringify({
        ...original, device_code: extra, id_token: extra, nested: { cookie: extra },
      })));
      expect(cleaned).toEqual({ accessToken: original.accessToken, refreshToken: "previous", meta: { credentialEpoch: 4 } });
    }));
  });

  it("coalesces separate probes, persists before waking sync and advances exactly once", async () => {
    const { repo, wake, handoff } = await profile();
    const exchange = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://user.mypikpak.com/v1/auth/token");
      expect(new URLSearchParams(String(init.body)).get("refresh_token")).toBe("previous");
      await new Promise(resolve => setTimeout(resolve, 10));
      return Response.json({ access_token: rotated.accessToken, refresh_token: rotated.refreshToken });
    });
    vi.stubGlobal("fetch", exchange);
    const results = await Promise.all(Array.from({ length: 12 }, () => run(repo)));
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(handoff).toHaveBeenCalledTimes(1);
    for (const result of results) expect(result).toMatchObject([{ outcome: "ok" }]);
    const updated = (await repo.listConnectedStorages(accountId))[0]!;
    expect(updated.payload).toEqual({ ...rotated, meta: { credentialEpoch: 5, localDetail: "private" } });
    expect(updated.tvCid).toBe("t");
  });

  it("holds host handoff while the new pair is unpublished and retries the write without spending the old grant again", async () => {
    const { repo, handoff } = await profile();
    const exchange = vi.fn(async () => Response.json({ access_token: rotated.accessToken, refresh_token: rotated.refreshToken }));
    vi.stubGlobal("fetch", exchange);
    vi.spyOn(repo, "upsertConnectedStorage").mockRejectedValueOnce(new Error("disk unavailable"));
    expect(await run(repo)).toMatchObject([{ outcome: "transient" }]);
    expect(handoff).not.toHaveBeenCalled();
    expect(await run(repo)).toMatchObject([{ outcome: "ok" }]);
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(exchange).toHaveBeenCalledTimes(1);
    expect((await repo.listConnectedStorages(accountId))[0]?.payload).toMatchObject(rotated);
  });

  it("allows neither viewers nor opted-out host drives to consume a shared credential in keepalive", async () => {
    const viewer = await profile("viewer"), host = await profile();
    await host.repo.setAccountSetting(accountId, DRIVE_MODES_KEY, JSON.stringify({ "pikpak:owner": "local_override" }));
    const exchange = vi.fn();
    vi.stubGlobal("fetch", exchange);
    expect(await run(viewer.repo)).toEqual([]);
    expect(await run(host.repo)).toMatchObject([{ outcome: "skipped" }]);
    expect(exchange).not.toHaveBeenCalled();
  });

  it.each([400, 401, 500])("freezes only the affected epoch on definitive invalid_grant (%i)", async status => {
    const { repo } = await profile();
    vi.stubGlobal("fetch", async () => Response.json({ error: "invalid_grant" }, { status }));
    expect(await run(repo)).toMatchObject([{ outcome: status === 500 ? "transient" : "frozen" }]);
    expect((await repo.listConnectedStorages(accountId))[0]?.status).toBe(status === 500 ? "active" : "frozen");
  });
});
