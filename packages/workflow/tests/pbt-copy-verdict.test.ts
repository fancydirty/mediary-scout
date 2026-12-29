import { expect, it, vi } from "vitest";
import fc from "fast-check";
import { resolveDirectLink, type DirectPlayHttp, type DirectPlayError } from "../src/direct-play/index.js";
import { CopyCheckSender, deriveCinemaKeys, readCopyCheck, type CinemaDataClient } from "../src/sync/index.js";

const resolve = async (http: DirectPlayHttp, provider: "quark" | "uc" = "uc") => {
  const error = await resolveDirectLink({ fileId: "123456789012345678", credential: { provider, credentialEpoch: 1, cookie: "x=y" },
    playerUserAgent: "player", networkTag: "home", http }).catch((e: DirectPlayError) => e);
  if (!("code" in error)) throw new Error("not rejected");
  return error;
};
const reply = (status: number, body: unknown): DirectPlayHttp => async () => ({ status, text: JSON.stringify(body), headers: new Headers() });

it("requires the matching provider verdict, never a gateway failure, expired login, membership or an arbitrary message", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("uc", "quark") as fc.Arbitrary<"uc" | "quark">,
    fc.constantFrom(401, 403, 404, 408, 429, 500, 503), async (provider, status) => {
      const fault = { code: 41008, message: "文件不存在" };
      expect((await resolve(reply(status, fault), provider)).code).not.toBe("file_not_found");
      expect(await resolve(reply(200, fault), provider)).toMatchObject({ code: "file_not_found", confirmedAbsent: true });
    }), { numRuns: 28 });
  for (const body of [{ code: 403, message: "文件不存在" }, { code: 429, message: "file not found" },
    { code: 31001, message: "登录过期" }, { status: 403, code: 41008, message: "文件不存在" },
    { code: 888888, message: "file not found" }, { code: 41008, message: "会员播放额度不足" },
    { code: 0, data: [] }]) expect((await resolve(reply(200, body))).code).not.toBe("file_not_found");
  expect((await resolve(async () => { throw new Error("file not found"); })).code).toBe("transport");
});

it.each([
  [{ provider: "uc", cookie: "a=b" }, { code: 41008 }],
  [{ provider: "quark", cookie: "a=b" }, { code: 41008 }],
  [{ provider: "115", cookie: "a=b" }, { state: false, errno: 50003 }],
  [{ provider: "123", token: "t" }, { code: 5113 }],
  [{ provider: "guangya", accessToken: "t", refreshToken: "r" }, { code: 143 }],
  [{ provider: "tianyi", accessToken: "t", refreshToken: "r" }, { res_code: "FileNotFound" }],
] as const)("permits a hint only on the provider's own file-deletion code (%j)", async (fields, body) => {
  const request = { credential: { ...fields, credentialEpoch: 1 }, networkTag: "wifi", fileId: "123456789012345678",
    playerUserAgent: "player", ...(fields.provider === "tianyi" && {
      overlay: { durableEpoch: 1, tianyi: { mintedForAccessToken: "t", networkTag: "wifi", sessionKey: "sk", sessionSecret: "ss" } },
    }) };
  for (const status of [401, 403, 404, 408, 425, 429, 500, 503]) {
    await expect(resolveDirectLink({ ...request, http: reply(status, body) })).rejects.toMatchObject({ confirmedAbsent: false });
  }
  await expect(resolveDirectLink({ ...request, http: reply(200, body) })).rejects.toMatchObject({
    code: "file_not_found", confirmedAbsent: true,
  });
  await expect(resolveDirectLink({ ...request, http: async () => { throw new Error("timeout"); } }))
    .rejects.toMatchObject({ confirmedAbsent: false });
});

it("requires explicit 123 file evidence, never an empty success or permission response", async () => {
  const { Pan123Client } = await import("../src/pan123-client.js");
  const fileId = "123456789012345678";
  for (const [status, body, deleted] of [
    [200, { code: 0, data: { infoList: [] } }, false],
    [200, { code: 5113, message: "文件已被删除" }, true],
    [200, { code: 0, data: { infoList: [{ FileId: fileId, Trashed: 1 }] } }, true],
    [403, { code: 5113, message: "文件不存在" }, false],
    [408, { code: 5113, message: "文件不存在" }, false],
    [429, { code: 5113, message: "文件不存在" }, false],
  ] as const) {
    const client = new Pan123Client({ token: "x", fetchImpl: async () => ({ status, text: JSON.stringify(body) }) });
    expect(await client.probeInventoryFile({ fileId }).catch(() => "unknown")).toBe(deleted ? "missing" : "unknown");
    const failed = await resolveDirectLink({ fileId, credential: { provider: "123", token: "x", credentialEpoch: 1 },
      playerUserAgent: "Mediary", networkTag: "home", http: reply(status, body) }).catch((e: DirectPlayError) => e);
    expect("confirmedAbsent" in failed && failed.confirmedAbsent).toBe(deleted);
  }
});

it("keeps playback restrictions out of a host's deletion recheck", async () => {
  const { TianyiClient } = await import("../src/tianyi-client.js");
  const { TianyiStorageExecutor } = await import("../src/tianyi-storage-executor.js");
  const fileId = "123456789012345678";
  const client = new TianyiClient({ sessionKey: "sk", sessionSecret: "ss", accessToken: "at", refreshToken: "rt",
    fetchImpl: async () => ({ status: 200, text: JSON.stringify({ res_code: "InfoSecurityError", inBlack: true }) }) });
  const exec = new TianyiStorageExecutor({ client });
  expect(await exec.probeInventoryFile({ fileId, requireDeletionEvidence: true })).toBe("unknown");
  const failed = await client.getDownloadUrl({ fileId }).catch(error => error);
  expect(failed).toMatchObject({ confirmedAbsent: false });
});

it("limits concurrent and repeated hints and stops before CAS when the device changes", async () => {
  const keys = await deriveCinemaKeys(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  const grant = { keys, hostEpoch: 2, ownerSlot: "host", slot: "viewer", incarnation: "vault" };
  const sender = new CopyCheckSender(), target = { copyKey: "movie:299534:s1:uc:one:S01E01", fileId: "123456789012345678" };
  const putRecord = vi.fn<CinemaDataClient["putRecord"]>(async () => ({ ok: true, serverTime: now, rev: 1, seq: 1 }));
  const send = (time: number) => sender.send(grant, { putRecord }, target, time, () => {});
  expect((await Promise.all([send(now), send(now), send(now + 60000)])).filter(Boolean)).toHaveLength(1);
  expect(putRecord).toHaveBeenCalledTimes(1);
  expect(await send(now + 601000)).toBe(true);
  expect(readCopyCheck({ ...target, v: 1, hostId: "host", hostEpoch: 1, sentAt: now }, "copy-check:v1:viewer:uc",
    "viewer", "host", 2, now)).toBeNull();
  await expect(sender.send(grant, { putRecord }, target, now + 2000000, () => { throw new Error("revoked"); })).rejects.toThrow("revoked");
  expect(putRecord).toHaveBeenCalledTimes(2);
});

it("releases CopyCheckSender memory slot on failure and stops on newer CAS conflict", async () => {
  const { cinemaRecord } = await import("../src/sync/cinema-records.js");
  const { advanceHlcLocal } = await import("../src/sync/identity.js");
  const keys = await deriveCinemaKeys(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  const grant = { keys, hostEpoch: 2, ownerSlot: "host", slot: "viewer", incarnation: "vault" };
  const sender = new CopyCheckSender(), target = { copyKey: "movie:299534:s1:uc:one:S01E01", fileId: "123456789012345678" };
  const putRecord = vi.fn<CinemaDataClient["putRecord"]>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(async () => {
      const newer = await cinemaRecord(keys, "setting", {
        deviceId: "viewer", logicalKey: "copy-check:v1:viewer:uc", deleted: false,
        hlc: advanceHlcLocal(null, now + 500, "viewer"),
        payload: { v: 1, hostId: "host", hostEpoch: 2, sentAt: now + 500, copyKey: target.copyKey, fileId: "999999999999999999" },
      }, 0);
      return { ok: false, serverTime: now + 1000, conflict: { device: "viewer", rev: 1, seq: 1, hlc: newer.hlc, ct: newer.ct, deleted: false } };
    });
  await expect(sender.send(grant, { putRecord }, target, now, () => {})).rejects.toThrow("offline");
  // Failed send must not lock out the slot for 10 minutes
  expect(await sender.send(grant, { putRecord }, target, now + 1000, () => {})).toBe(false);
  expect(putRecord).toHaveBeenCalledTimes(2);
});

it("treats Tianyi 408/425/429/5xx and busy messages as unknown and allows 403 InvalidSessionKey renewal", async () => {
  const { TianyiClient } = await import("../src/tianyi-client.js");
  const { TianyiStorageExecutor } = await import("../src/tianyi-storage-executor.js");
  const fileId = "123456789012345678";
  for (const status of [408, 425, 429, 500, 503]) {
    const client = new TianyiClient({ sessionKey: "sk", sessionSecret: "ss", accessToken: "at", refreshToken: "rt",
      fetchImpl: async () => ({ status, text: JSON.stringify({ res_code: "FileNotFound", res_message: "系统繁忙" }) }) });
    const exec = new TianyiStorageExecutor({ client });
    expect(await exec.probeInventoryFile({ fileId, requireDeletionEvidence: true })).toBe("unknown");
  }
  let calls = 0;
  const link = await resolveDirectLink({
    fileId,
    credential: { provider: "tianyi", accessToken: "at", refreshToken: "rt", credentialEpoch: 1 },
    playerUserAgent: "player",
    networkTag: "wifi",
    overlay: { durableEpoch: 1, tianyi: { mintedForAccessToken: "at", networkTag: "wifi", sessionKey: "sk", sessionSecret: "ss" } },
    onDurableRotation: async () => 2,
    http: async req => {
      calls++;
      if (req.url.includes("getFileDownloadUrl") && calls === 1) {
        return { status: 403, text: JSON.stringify({ errorCode: "InvalidSessionKey", errorMsg: "expired" }), headers: new Headers() };
      }
      if (req.url.includes("getSessionForPC")) {
        return { status: 200, text: JSON.stringify({ sessionKey: "sk2", sessionSecret: "ss2", accessToken: "at2", refreshToken: "rt2" }), headers: new Headers() };
      }
      return { status: 200, text: JSON.stringify({ fileDownloadUrl: "https://cloud.189.cn/dl/ok" }), headers: new Headers() };
    },
  });
  expect(link.url).toBe("https://cloud.189.cn/dl/ok");
});

it("prioritizes Quark 31001 auth error over HTTP/envelope 403", async () => {
  const { QuarkCookieClient, isQuarkAuthError } = await import("../src/quark-cookie-client.js");
  for (const res of [
    { status: 403, body: { code: 31001, message: "require login" } },
    { status: 200, body: { status: 403, code: 31001, message: "require login" } },
  ]) {
    const client = new QuarkCookieClient({
      cookie: "k=v",
      fetchDownloadResponse: async () => ({ body: res.status === 200 ? res.body : res.body, setCookies: [] }),
    });
    const err = await client.getDownloadUrl({ fileId: "123" }).catch(e => e);
    expect(isQuarkAuthError(err)).toBe(true);
    expect(err.code).toBe(31001);
  }
});
