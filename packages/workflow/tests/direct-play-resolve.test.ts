import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDirectPlayBroker, createFetchDirectPlayHttp, DirectPlayError, resolveDirectLink, type DirectPlayHttp, type DirectPlayHttpRequest } from "../src/direct-play/index.js";
import * as cipher from "../src/pan115-lixian-cipher.js";
import { credentialFingerprint } from "../src/direct-play/resolve.js";
import { QUARK_PROFILE, UC_PROFILE } from "../src/quark-cookie-client.js";
import { createMemoryReplicaStore } from "../src/mobile-testing/index.js";
import { authorReplicaRecord, parseSyncedDriveCredential, type ReplicaStore, type SyncedDriveCredential } from "../src/sync/index.js";
import { access, guangyaLink, jsonReply, LocalDriveState, makeDrive, nowMs } from "./fixtures/mobile-core.js";

const fileId = "123456789012345678";
const playerUserAgent = "mpv-mobile/1.0";
const base = { fileId, playerUserAgent, networkTag: "wifi" };
const cdn = "https://cdn.example/video";
afterEach(() => { vi.restoreAllMocks(); });

describe("seven-provider direct link resolution", () => {
  it.each([true, false])("PikPak uses the host pair after a 401 and never sends its rotating grant (durable rotation %s)", async allowDurableRotation => {
    const driveKey = "pikpak:example-uid";
    const store = createMemoryReplicaStore(), local = new LocalDriveState();
    const token = (epoch: number) => "header." + Buffer.from(JSON.stringify({ sub: "example-uid", epoch })).toString("base64url") + ".test";
    const publish = (epoch: number) => authorReplicaRecord({ store, coll: "drive", logicalKey: driveKey, deviceId: "host", nowMs,
      payload: makeDrive("pikpak", { accessToken: token(epoch), refreshToken: "host-only" }, epoch),
    });
    await publish(1);
    const pullNow = vi.fn(async () => publish(2)), pushNow = vi.fn();
    const http = vi.fn(async (req: DirectPlayHttpRequest) => {
      expect(req.url).toBe("https://pikpak.ai/api/v1/files/" + fileId + "/links");
      expect(JSON.stringify(req)).not.toContain("host-only");
      if (access(req) === token(1)) return jsonReply({ error: { code: "unauthenticated" } }, 401);
      expect(access(req)).toBe(token(2));
      return jsonReply({ file_id: fileId, links: [{ kind: "content", url: cdn }] });
    });
    const broker = createDirectPlayBroker({ store, local, http, deviceId: "phone", pullNow, pushNow, allowDurableRotation,
      peerBackoffMs: [0], nowMs: () => nowMs });
    await expect(broker.resolve({ ...base, driveKey })).resolves.toMatchObject({ url: cdn, headers: {}, overlay: null });
    expect(http).toHaveBeenCalledTimes(2);
    expect(pullNow).toHaveBeenCalledTimes(1);
    expect(pushNow).not.toHaveBeenCalled();
    expect(await local.getHealth(driveKey)).toEqual({ state: "ready", epoch: 2 });
  });

  it.each([QUARK_PROFILE, UC_PROFILE])("binds $key cookies to the durable epoch and retries without stale stream cookies", async profile => {
    const cdn = profile.key === "quark" ? "https://dl-pc-zb.drive.quark.cn/video" : "https://dl-pc-sz-cf.pds.uc.cn/video";
    const credential = parseSyncedDriveCredential(makeDrive(profile.key, { cookie: "__uid=durable; __puus=do-not-use" }, 5))!;
    const http = vi.fn(async (req: DirectPlayHttpRequest) => {
      expect(req.url).toBe(`${profile.baseUrl}/1/clouddrive/file/download?${profile.query}`);
      expect(req.headers["User-Agent"]).toBe(profile.downloadUserAgent);
      expect(req.credentials).toBe("omit");
      expect(req.redirect).toBe("manual");
      if (req.headers.Cookie?.includes("__puus=bad")) return profile.key === "quark" ? jsonReply({ code: 31001 }) : jsonReply({}, 401);
      return jsonReply({ code: 0, data: [{ download_url: cdn }] }, 200, { "Set-Cookie": "sid=1; Expires=Wed, 21 Oct 2027 07:28:00 GMT, __puus=new" });
    });
    const rotations = vi.fn();
    const link = await resolveDirectLink({ ...base, http, credential, onDurableRotation: rotations,
      overlay: { durableEpoch: 5, credentialHash: await credentialFingerprint(credential), cookieJar: { __puus: "bad" } },
    });
    expect(http.mock.calls.map(([req]) => req.headers.Cookie)).toEqual(["__uid=durable; __puus=bad", "__uid=durable"]);
    expect(link).toEqual(expect.objectContaining({ url: cdn,
      headers: { Cookie: "__uid=durable; sid=1; __puus=new", Referer: profile.referer, "User-Agent": profile.downloadUserAgent },
      overlay: expect.objectContaining({ durableEpoch: 5, cookieJar: { sid: "1", __puus: "new" } }),
    }));
    expect(rotations).not.toHaveBeenCalled();
    http.mockClear();
    await resolveDirectLink({ ...base, http, credential, overlay: { durableEpoch: 4, cookieJar: { __puus: "bad" } } });
    expect(http.mock.calls.map(([req]) => req.headers.Cookie)).toEqual(["__uid=durable"]);
  });

  it("never hands cookies to a cross-provider or plaintext playback URL", async () => {
    const credential = { provider: "quark", credentialEpoch: 1, cookie: "__uid=private" } as const;
    for (const url of ["http://dl.drive.quark.cn/video", "https://quark.cn.other.example/video"]) {
      await expect(resolveDirectLink({ ...base, credential, http: async () => jsonReply({ code: 0, data: [{ download_url: url }] }) }))
        .rejects.toMatchObject({ code: "protocol", message: "Drive download URL is outside the credential's HTTPS scope" });
    }
  });

  it("uses the actual player UA on the 115 downurl request and returns a UA-bound link", async () => {
    const cdn = "https://media.example/video";
    // The server's private RSA key is unavailable; the independent exported
    // m115 golden vector exercises the real decoder, this stub isolates the UA.
    vi.spyOn(cipher, "m115Decode").mockReturnValue(new TextEncoder().encode(`{"${fileId}":{"fid":${fileId},"url":{"url":"${cdn}"}}}`));
    const http = vi.fn(async (req: DirectPlayHttpRequest) => {
      expect(req.headers["User-Agent"]).toBe(playerUserAgent);
      expect(req.headers.Cookie).toBe("UID=owner");
      if (req.url.includes("/files/get_info")) {
        expect(new URL(req.url).searchParams.get("file_id")).toBe(fileId);
        return jsonReply({ state: true, data: [{ pc: "pick-id", n: "movie.mkv" }] });
      }
      const url = new URL(req.url);
      expect(`${url.origin}${url.pathname}`).toBe("https://proapi.115.com/app/chrome/downurl");
      expect(new URLSearchParams(req.body).get("data")).toBeTruthy();
      return jsonReply({ state: true, data: "placeholder ciphertext" });
    });
    const link = await resolveDirectLink({ ...base, http, credential: { provider: "115", credentialEpoch: 1, cookie: "UID=owner" } });
    expect(link).toMatchObject({ url: cdn, userAgentBound: true, supportsRedirect: true, overlay: null });
    expect(link.headers).toEqual({ "User-Agent": playerUserAgent });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it.each([302, 200])("123 preserves 18-digit IDs and resolves a %s dispatch without forwarding Bearer", async status => {
    const dispatch = "https://dispatch.123pan.cn/x";
    const encoded = Buffer.from(dispatch).toString("base64");
    const http: DirectPlayHttp = async req => {
      if (req.url === dispatch) {
        expect(req.readBody).toBe("dispatch");
        expect(req.headers.authorization).toBeUndefined();
        expect(req.headers.Range).toBe("bytes=0-0");
        return status === 302 ? { status, headers: new Headers({ Location: cdn }), text: "" } : jsonReply({ data: { redirect_url: cdn } });
      }
      expect(req.body).toMatch(new RegExp(`(?:FileId|fileId)":${fileId}(?:,|\\})`));
      if (new URL(req.url).pathname.endsWith("/file/info")) return {
        status: 200, headers: new Headers(), text: `{"code":0,"data":{"InfoList":[{"FileId":${fileId},"FileName":"x.mkv","Etag":"abc"}]}}`,
      };
      return jsonReply({ code: 0, data: { DownloadUrl: `https://d.123pan.cn/dl?params=${encoded}` } });
    };
    await expect(resolveDirectLink({ ...base, http, credential: { provider: "123", credentialEpoch: 1, token: "secret" } })).resolves.toMatchObject({ url: cdn, headers: {} });
  });

  it("Tianyi reuses its own session, heals InvalidSessionKey/check ip error, signs HMAC and strips its signing headers", async () => {
    const credential = { provider: "tianyi", credentialEpoch: 2, accessToken: "at", refreshToken: "rt" } as const;
    const stages: string[] = [];
    const onDurableRotation = vi.fn();
    const http: DirectPlayHttp = async req => {
      const u = new URL(req.url);
      if (u.pathname.includes("getSessionForPC")) {
        stages.push("mint");
        expect(u.searchParams.get("accessToken")).toBe("at");
        return jsonReply({ sessionKey: "fresh", sessionSecret: "new key" });
      }
      if (u.pathname.includes("getFileDownloadUrl")) {
        const key = req.headers.SessionKey;
        stages.push(`pc-${key}`);
        if (key === "cached") return jsonReply({ errorCode: "InvalidSessionKey", errorMsg: "check ip error" }, 400);
        const sign = `SessionKey=fresh&Operate=GET&RequestURI=${u.pathname}&Date=${req.headers.Date}`;
        expect(req.headers.Signature).toBe(createHmac("sha1", "new key").update(sign).digest("hex").toUpperCase());
        expect(u.searchParams.get("fileId")).toBe(fileId);
        return jsonReply({ fileDownloadUrl: "https://dispatch.189.cn/file" });
      }
      expect(req.headers).not.toHaveProperty("SessionKey");
      expect(req.headers).not.toHaveProperty("Signature");
      expect(req.readBody).toBe("none");
      return u.hostname === "dispatch.189.cn" ? { status: 302, headers: new Headers({ Location: cdn }), text: "" } : { status: 206, headers: new Headers(), text: "" };
    };
    const initial = { durableEpoch: 2, tianyi: { networkTag: "wifi", mintedForAccessToken: "at", sessionKey: "cached", sessionSecret: "old key" } };
    const link = await resolveDirectLink({ ...base, credential, http, overlay: initial, onDurableRotation });
    expect(stages).toEqual(["pc-cached", "mint", "pc-fresh"]);
    expect(link).toMatchObject({ url: cdn, headers: {}, overlay: { durableEpoch: 2, tianyi: { sessionKey: "fresh", networkTag: "wifi" } } });
    expect(onDurableRotation).not.toHaveBeenCalled();
    stages.length = 0;
    await resolveDirectLink({ ...base, networkTag: "cellular", credential, http, overlay: link.overlay });
    expect(stages).toEqual(["mint", "pc-fresh"]);
  });

  it("Guangya adopts a newer peer token without consuming the old single-use token", async () => {
    const credential = { provider: "guangya", credentialEpoch: 1, accessToken: "old", refreshToken: "old-refresh", deviceId: "id" } as const;
    const beforeRefresh = vi.fn(async () => ({ ...credential, credentialEpoch: 2, accessToken: "peer", refreshToken: "peer-refresh" }));
    const onDurableRotation = vi.fn();
    const http = vi.fn(async (req: DirectPlayHttpRequest) => {
      if (req.url.includes("/auth/token")) throw new Error("Single-use token was consumed");
      if (access(req) === "old") return jsonReply({ code: 110 });
      expect(access(req)).toBe("peer");
      return guangyaLink();
    });
    await expect(resolveDirectLink({ ...base, credential, http, beforeRefresh, onDurableRotation })).resolves.toMatchObject({ headers: {} });
    expect(beforeRefresh).toHaveBeenCalledTimes(1);
    expect(onDurableRotation).not.toHaveBeenCalled();
    expect(http).toHaveBeenCalledTimes(2);
  });

  it("Guangya can rotate an expired peer pair without consuming the old refresh token", async () => {
    const credential = { provider: "guangya", credentialEpoch: 1, accessToken: "old", refreshToken: "old-rt" } as const;
    const beforeRefresh = vi.fn(async () => ({ ...credential, credentialEpoch: 2, accessToken: "peer", refreshToken: "peer-rt" }));
    const onDurableRotation = vi.fn(async () => 3);
    const http = vi.fn(async (req: DirectPlayHttpRequest) => {
      if (req.url.endsWith("/v1/auth/token")) {
        expect(JSON.parse(req.body!)).toMatchObject({ refresh_token: "peer-rt" });
        return jsonReply({ access_token: "fresh", refresh_token: "fresh-rt" });
      }
      if (access(req) !== "fresh") return jsonReply({ code: 110 });
      return guangyaLink();
    });
    await expect(resolveDirectLink({ ...base, credential, http, beforeRefresh, onDurableRotation })).resolves.toMatchObject({ headers: {} });
    expect(beforeRefresh).toHaveBeenCalledTimes(1);
    expect(onDurableRotation).toHaveBeenCalledExactlyOnceWith({ accessToken: "fresh", refreshToken: "fresh-rt" }, 2);
    expect(http.mock.calls.map(([req]) => access(req))).toEqual(["old", "peer", undefined, "fresh"]);
  });

  it("Tianyi adopts an access-only peer without persisting or using the previous refresh token", async () => {
    const credential = { provider: "tianyi", credentialEpoch: 1, accessToken: "old", refreshToken: "must-not-use" } as const;
    const beforeRefresh = vi.fn(async () => ({ provider: "tianyi" as const, credentialEpoch: 2, accessToken: "peer" }));
    const onDurableRotation = vi.fn(async () => 3);
    const http = vi.fn(async (req: DirectPlayHttpRequest) => {
      const url = new URL(req.url);
      if (url.pathname.includes("getSessionForPC")) return jsonReply(url.searchParams.get("accessToken") === "peer"
        ? { sessionKey: "peer-session", sessionSecret: "peer-secret" } : {});
      if (url.pathname.includes("getFileDownloadUrl")) return jsonReply({ fileDownloadUrl: cdn });
      if (req.url === cdn) return { status: 206, headers: new Headers(), text: "" };
      throw new Error("unexpected refresh");
    });
    await expect(resolveDirectLink({ ...base, credential, http, beforeRefresh, onDurableRotation })).resolves.toMatchObject({
      overlay: { durableEpoch: 2, tianyi: { mintedForAccessToken: "peer" } },
    });
    expect(onDurableRotation).not.toHaveBeenCalled();
    expect(http.mock.calls.some(([req]) => req.body?.includes("must-not-use"))).toBe(false);
  });

  it("separates file missing, transport and protocol errors without exposing upstream URL or tokens", async () => {
    const credential: SyncedDriveCredential = { provider: "guangya", credentialEpoch: 1, accessToken: "private-at", refreshToken: "private-rt" };
    await expect(resolveDirectLink({ ...base, credential, http: async () => jsonReply({ code: 143 }) })).rejects.toMatchObject({ code: "file_not_found" });
    await expect(resolveDirectLink({ ...base, credential, http: async () => { throw new Error("secret in URL"); } })).rejects.toMatchObject({ code: "transport", message: "Drive request failed or was interrupted" });
    await expect(resolveDirectLink({ ...base, credential, http: async () => jsonReply({ code: 0, data: { signedURL: "http://127.0.0.1/" } }) })).rejects.toMatchObject({ code: "protocol" });
  });

  it.each(["http", "beforeRefresh", "onDurableRotation"] as const)("normalizes an untrusted typed error from %s", async source => {
    const credential = { provider: "guangya", credentialEpoch: 1, accessToken: "current", refreshToken: "refresh" } as const;
    const fail = () => { throw new DirectPlayError("auth", "private provider diagnostic"); };
    const http: DirectPlayHttp = async request => {
      if (source === "http") return fail();
      return request.url.endsWith("/v1/auth/token") ? jsonReply({ access_token: "next", refresh_token: "next-refresh" }) : jsonReply({ code: 110 });
    };
    await expect(resolveDirectLink({ ...base, credential, http,
      beforeRefresh: async () => source === "beforeRefresh" ? fail() : null,
      onDurableRotation: async () => fail(),
    })).rejects.toMatchObject({ code: "auth", message: "Drive rejected its credential" });
  });

  it("forwards 302 Location but does not read its body, and sniffs untyped JSON before a bounded read", async () => {
    const cancel = vi.fn();
    const native = vi.fn(async () => new Response(new ReadableStream({ cancel }), { status: 302, headers: { Location: cdn } }));
    const adapter = createFetchDirectPlayHttp(native);
    const req = { url: "https://dispatch.example", method: "GET", headers: {}, redirect: "manual", credentials: "omit",
      signal: new AbortController().signal, destination: "public_media", readBody: "dispatch", maxBodyBytes: 512,
    } as const;
    expect((await adapter(req)).headers.get("location")).toBe(cdn);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(native).toHaveBeenCalledWith(req.url, expect.objectContaining({ redirect: "manual", credentials: "omit" }));
    const dispatchJson = createFetchDirectPlayHttp(async () => new Response(new TextEncoder().encode(` {"redirect_url":"${cdn}"}`)));
    expect((await dispatchJson(req)).text).toContain(cdn);
    await expect(dispatchJson({ ...req, maxBodyBytes: 4 })).rejects.toMatchObject({ code: "protocol" });
    const withBom = createFetchDirectPlayHttp(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(0xef));
        controller.enqueue(Uint8Array.of(0xbb, 0xbf, 0x20));
        controller.enqueue(new TextEncoder().encode(`{"redirect_url":"${cdn}"}`));
        controller.close();
      },
    })));
    expect((await withBom(req)).text).toContain(cdn);
  });
});

it("lets an in-flight refresh commit after cancellation without using its token for playback", async () => {
  const credential = { provider: "guangya", credentialEpoch: 1, accessToken: "expired", refreshToken: "single-use" } as const;
  const playback = new AbortController();
  const onDurableRotation = vi.fn(async () => 2);
  const http = vi.fn(async (req: DirectPlayHttpRequest) => {
    if (req.url.includes("/v1/auth/token")) {
      playback.abort();
      expect(req.signal.aborted).toBe(false);
      return jsonReply({ access_token: "fresh", refresh_token: "next" });
    }
    expect(access(req)).toBe("expired");
    return jsonReply({ code: 110 });
  });
  await expect(resolveDirectLink({ ...base, credential, http, onDurableRotation, signal: playback.signal })).rejects.toMatchObject({ code: "transport" });
  expect(onDurableRotation).toHaveBeenCalledExactlyOnceWith({ accessToken: "fresh", refreshToken: "next" }, 1);
  expect(http).toHaveBeenCalledTimes(2);
});

it.each(["guangya", "tianyi"] as const)("read-only %s pulls and backs off without refreshing or writing the shared pair", async provider => {
  const driveKey = provider + ":example-uid";
  const store = createMemoryReplicaStore(), local = new LocalDriveState();
  const publish = (accessToken: string, epoch = 1) => authorReplicaRecord({ store, coll: "drive", logicalKey: driveKey, deviceId: "host", nowMs,
    payload: makeDrive(provider, { accessToken, refreshToken: "single-use" }, epoch),
  });
  await publish("expired");
  const read = () => store.read(tx => tx.getRecord("drive", driveKey));
  const original = await read();
  const refresh = vi.fn(), pushNow = vi.fn(), pullNow = vi.fn(async () => {});
  const http = vi.fn(async (req: DirectPlayHttpRequest) => {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/auth/token") || url.pathname.endsWith("/refreshToken.do")) {
      refresh();
      return jsonReply({}, 400);
    }
    if (provider === "guangya") return access(req) === "peer" ? guangyaLink() : jsonReply({ code: 110 });
    if (url.pathname.includes("getSessionForPC")) return jsonReply(url.searchParams.get("accessToken") === "peer"
      ? { sessionKey: "peer-pc", sessionSecret: "pc-secret" } : {});
    if (url.pathname.includes("getFileDownloadUrl")) return jsonReply({ fileDownloadUrl: cdn });
    return { status: 206, headers: new Headers(), text: "" };
  });
  const broker = createDirectPlayBroker({ store, local, http, deviceId: "phone", pullNow, pushNow, allowDurableRotation: false,
    peerBackoffMs: [0, 0], nowMs: () => nowMs,
  });
  const play = () => broker.resolve({ ...base, driveKey });
  await expect(play()).rejects.toMatchObject({ code: "auth" });
  expect(refresh).not.toHaveBeenCalled();
  expect(pullNow).toHaveBeenCalledTimes(3); // beforeRefresh and both bounded retries
  expect(await read()).toEqual(original);
  expect(await local.getHealth(driveKey)).toMatchObject({ state: "reauth_required", epoch: 1, credentialHash: expect.any(String) });
  http.mockClear();
  await expect(play()).rejects.toMatchObject({ code: "auth" });
  expect(http).not.toHaveBeenCalled();
  expect(pullNow).toHaveBeenCalledTimes(4);
  // A different same-epoch winner clears the cooldown. A newer pair can then
  // arrive on the very first pre-refresh pull, without a new local write.
  await publish("also-expired");
  await broker.onReplicaDriveChanged(driveKey, 1);
  expect(await local.getHealth(driveKey)).toEqual({ state: "ready", epoch: 1 });
  pullNow.mockImplementationOnce(async () => { await publish("peer", 2); });
  await expect(play()).resolves.toMatchObject({ headers: {}, overlay: null });
  expect(pullNow).toHaveBeenCalledTimes(5);
  expect(await local.getHealth(driveKey)).toEqual({ state: "ready", epoch: 2 });
  expect((await read())?.envelope).toMatchObject({ deviceId: "host", payload: { credentialEpoch: 2 } });
  expect(refresh).not.toHaveBeenCalled();
  expect(pushNow).not.toHaveBeenCalled();
});

it.each(["guangya", "tianyi"] as const)("lets a writer sharing local state rotate %s immediately after a read-only viewer backs off", async provider => {
  const driveKey = provider + ":example-uid";
  const store = createMemoryReplicaStore(), local = new LocalDriveState();
  await authorReplicaRecord({ store, coll: "drive", logicalKey: driveKey, deviceId: "host", nowMs,
    payload: makeDrive(provider, { accessToken: "expired", refreshToken: "single-use" }, 1),
  });
  let refreshes = 0;
  const http = vi.fn(async (req: DirectPlayHttpRequest) => {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/auth/token")) {
      refreshes++;
      return jsonReply({ access_token: "fresh", refresh_token: "next" });
    }
    if (url.pathname.endsWith("/refreshToken.do")) {
      refreshes++;
      return jsonReply({ accessToken: "fresh", refreshToken: "next" });
    }
    if (provider === "guangya") return access(req) === "fresh" ? guangyaLink() : jsonReply({ code: 110 });
    if (url.pathname.includes("getSessionForPC")) return jsonReply(url.searchParams.get("accessToken") === "fresh"
      ? { sessionKey: "fresh-pc", sessionSecret: "pc-secret" } : {});
    if (url.pathname.includes("getFileDownloadUrl")) return jsonReply({ fileDownloadUrl: cdn });
    return { status: 206, headers: new Headers(), text: "" };
  });
  const shared = { store, local, http, pullNow: vi.fn(async () => {}), peerBackoffMs: [], nowMs: () => nowMs };
  const reader = createDirectPlayBroker({ ...shared, deviceId: "viewer", pushNow: vi.fn(), allowDurableRotation: false });
  const pushNow = vi.fn(async () => {});
  const writer = createDirectPlayBroker({ ...shared, deviceId: "host", pushNow, allowDurableRotation: true });
  await expect(reader.resolve({ ...base, driveKey })).rejects.toMatchObject({ code: "auth" });
  expect(refreshes).toBe(0);
  expect(await local.getHealth(driveKey)).toMatchObject({ state: "reauth_required", epoch: 1, refreshAttempted: false });
  http.mockClear();
  await expect(reader.resolve({ ...base, driveKey })).rejects.toMatchObject({ code: "auth" });
  expect(http).not.toHaveBeenCalled();
  await expect(writer.resolve({ ...base, driveKey })).resolves.toMatchObject({ headers: {}, overlay: null });
  expect(refreshes).toBe(1);
  expect(pushNow).toHaveBeenCalledExactlyOnceWith("credential_rotation");
  expect(await local.getHealth(driveKey)).toEqual({ state: "ready", epoch: 2 });
  expect((await store.read(tx => tx.getRecord("drive", driveKey)))?.envelope.payload).toMatchObject({ credentialEpoch: 2 });
});

it("retains a rotated pair across a persistence failure, and repairs it without a second upstream refresh", async () => {
  const driveKey = "guangya:example-uid";
  const mem = createMemoryReplicaStore();
  let failNextWrite = false;
  const store: ReplicaStore = { read: mem.read, async write(fn) {
    if (failNextWrite) { failNextWrite = false; throw new Error("Disk temporarily unavailable"); }
    return mem.write(fn);
  } };
  const local = new LocalDriveState();
  await authorReplicaRecord({ store, coll: "drive", logicalKey: driveKey, deviceId: "phone", nowMs,
    payload: makeDrive("guangya", { accessToken: "expired", refreshToken: "single-use" }),
  });
  const refresh = vi.fn();
  const http: DirectPlayHttp = async req => {
    if (req.url.includes("/v1/auth/token")) {
      refresh();
      failNextWrite = true;
      return jsonReply({ access_token: "fresh", refresh_token: "next" });
    }
    if (access(req) === "expired") return jsonReply({ code: 110 });
    expect((await store.read(tx => tx.getRecord("drive", driveKey)))?.envelope.payload?.credentialEpoch).toBe(2);
    return guangyaLink();
  };
  const broker = createDirectPlayBroker({ store, local, http, deviceId: "phone", pullNow: vi.fn(), pushNow: vi.fn() });
  const play = () => broker.resolve({ ...base, driveKey });
  await expect(play()).rejects.toMatchObject({ code: "protocol" });
  // Brokers share their queue by store. Only a writer may retry the failed commit.
  const pushNow = vi.fn();
  const reader = createDirectPlayBroker({ store, local, http, deviceId: "viewer", pullNow: vi.fn(), pushNow,
    allowDurableRotation: false, peerBackoffMs: [],
  });
  await expect(reader.resolve({ ...base, driveKey })).rejects.toMatchObject({ code: "auth" });
  expect((await store.read(tx => tx.getRecord("drive", driveKey)))?.envelope.payload?.credentialEpoch).toBe(1);
  expect(pushNow).not.toHaveBeenCalled();
  await expect(play()).resolves.toMatchObject({ headers: {} });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("clears auth fast-failure for a different synced pair at the same epoch", async () => {
  const driveKey = "guangya:example-uid";
  const store = createMemoryReplicaStore();
  const local = new LocalDriveState();
  const author = (accessToken: string) => authorReplicaRecord({ store, coll: "drive", logicalKey: driveKey, deviceId: "phone", nowMs,
    payload: makeDrive("guangya", { accessToken, refreshToken: "refresh" }),
  });
  await author("bad");
  const http: DirectPlayHttp = async req => req.url.includes("/v1/auth/token") ? jsonReply({ error: "invalid_grant" }, 400)
    : access(req) === "bad" ? jsonReply({ code: 110 }) : guangyaLink();
  const broker = createDirectPlayBroker({ store, local, http, deviceId: "phone", pullNow: vi.fn(), pushNow: vi.fn(), peerBackoffMs: [] });
  const play = () => broker.resolve({ ...base, driveKey });
  await expect(play()).rejects.toMatchObject({ code: "auth" });
  await author("replacement");
  await broker.onReplicaDriveChanged(driveKey, 1);
  expect(await local.getHealth(driveKey)).toEqual({ state: "ready", epoch: 1 });
  await expect(play()).resolves.toMatchObject({ headers: {} });
});

it.each([undefined, 250])("retries transient auth after the cooldown (%s) without a new synced credential", async cooldown => {
  const driveKey = "quark:example-uid";
  const store = createMemoryReplicaStore();
  const local = new LocalDriveState();
  let time = nowMs;
  let serviceReady = false;
  await authorReplicaRecord({ store, coll: "drive", logicalKey: driveKey, deviceId: "phone", nowMs,
    payload: makeDrive("quark", { cookie: "__uid=owner" }),
  });
  const http = vi.fn(async () => serviceReady ? jsonReply({ code: 0, data: [{ download_url: "https://dl.drive.quark.cn/video" }] }) : jsonReply({}, 401));
  const pullNow = vi.fn();
  const broker = createDirectPlayBroker({ store, local, http, deviceId: "phone", pullNow, pushNow: vi.fn(), peerBackoffMs: [],
    nowMs: () => time, ...(cooldown === undefined ? {} : { reauthCooldownMs: cooldown }),
  });
  const play = () => broker.resolve({ ...base, driveKey });
  await expect(play()).rejects.toMatchObject({ code: "auth" });
  expect(await local.getHealth(driveKey)).toMatchObject({ state: "reauth_required", checkedAtMs: nowMs });
  serviceReady = true;
  time += (cooldown ?? 60_000) - 1;
  await expect(play()).rejects.toMatchObject({ code: "auth" });
  expect(pullNow).toHaveBeenCalledOnce();
  expect(http).toHaveBeenCalledOnce();
  time++;
  await expect(play()).resolves.toMatchObject({ url: "https://dl.drive.quark.cn/video" });
  expect(await local.getHealth(driveKey)).toEqual({ state: "ready", epoch: 1 });
  expect(http).toHaveBeenCalledTimes(2);
  await local.setHealth(driveKey, { state: "reauth_required", epoch: 1,
    credentialHash: await credentialFingerprint({ provider: "quark", credentialEpoch: 1, cookie: "__uid=owner" }),
  });
  await expect(play()).resolves.toMatchObject({ url: "https://dl.drive.quark.cn/video" });
  expect(http).toHaveBeenCalledTimes(3);
});

it("drops a same-epoch cookie overlay when the underlying credential is replaced", async () => {
  const driveKey = "quark:example-uid";
  const store = createMemoryReplicaStore();
  const local = new LocalDriveState();
  const author = (cookie: string) => authorReplicaRecord({ store, coll: "drive", logicalKey: driveKey, deviceId: "phone", nowMs,
    payload: makeDrive("quark", { cookie }),
  });
  const http = vi.fn(async (_req: DirectPlayHttpRequest) => jsonReply({ code: 0, data: [{ download_url: "https://dl.drive.quark.cn/video" }] },
    200, { "Set-Cookie": "__puus=stream" }));
  const broker = createDirectPlayBroker({ store, local, http, deviceId: "phone", pullNow: vi.fn(), pushNow: vi.fn() });
  const play = () => broker.resolve({ ...base, driveKey });
  await author("__uid=one");
  await play();
  await play();
  await author("__uid=two");
  await play();
  expect(http.mock.calls.map(([req]) => req.headers.Cookie)).toEqual(["__uid=one", "__uid=one; __puus=stream", "__uid=two"]);
});

it("does not publish a credential-bearing link when the drive is unshared while local state commits", async () => {
  const driveKey = "quark:example-uid";
  const store = createMemoryReplicaStore();
  const author = { store, coll: "drive" as const, logicalKey: driveKey, deviceId: "phone", nowMs };
  const local = new LocalDriveState();
  const originalSet = local.setOverlay.bind(local);
  local.setOverlay = async (key, overlay) => {
    if (overlay) await authorReplicaRecord({ ...author, deleted: true });
    await originalSet(key, overlay);
  };
  await authorReplicaRecord({ ...author, payload: makeDrive("quark", { cookie: "__uid=owner" }) });
  const broker = createDirectPlayBroker({ store, local, deviceId: "phone", pullNow: vi.fn(), pushNow: vi.fn(),
    http: async () => jsonReply({ code: 0, data: [{ download_url: "https://dl.drive.quark.cn/video" }] }, 200, { "Set-Cookie": "__puus=stream" }),
  });
  await expect(broker.resolve({ ...base, driveKey })).rejects.toMatchObject({ code: "auth" });
  expect(await local.getHealth(driveKey)).toEqual({ state: "not_shared", epoch: null });
  expect(await local.getOverlay(driveKey)).toBeNull();
});

it.each([true, false])("broker serializes Tianyi resolutions and remints only after network invalidation (rotation %s)", async allowDurableRotation => {
  const driveKey = "tianyi:example-uid";
  const store = createMemoryReplicaStore();
  const local = new LocalDriveState();
  await authorReplicaRecord({ store, logicalKey: driveKey, coll: "drive", deviceId: "phone", nowMs,
    payload: makeDrive("tianyi", { accessToken: "at", refreshToken: "rt" }),
  });
  let mints = 0;
  const http: DirectPlayHttp = async req => {
    const u = new URL(req.url);
    if (u.pathname.includes("getSessionForPC")) {
      mints++;
      return jsonReply({ sessionKey: "pc-session", sessionSecret: "pc-secret" });
    }
    if (u.pathname.includes("getFileDownloadUrl")) return jsonReply({ fileDownloadUrl: `${cdn}/${u.searchParams.get("fileId")}` });
    return { status: 206, headers: new Headers(), text: "" };
  };
  const broker = createDirectPlayBroker({ store, local, http, deviceId: "phone", pullNow: vi.fn(), pushNow: vi.fn(), networkTag: "wifi", allowDurableRotation });
  const play = (fileId: string) => broker.resolve({ driveKey, fileId, playerUserAgent });
  await expect(Promise.all([play("1"), play("2")])).resolves.toEqual([expect.objectContaining({ url: `${cdn}/1` }), expect.objectContaining({ url: `${cdn}/2` })]);
  expect(mints).toBe(1);
  broker.invalidateNetwork();
  await play("3");
  expect(mints).toBe(2);
});
