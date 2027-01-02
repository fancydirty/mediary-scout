import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { DriveFileNotFoundError } from "./ports.js";
import { PikPakAuthError, PikPakClient, type PikPakTokens, parsePikPakUid } from "./pikpak-client.js";
import { PikPakDeviceLogin, PIKPAK_SCOPES, PIKPAK_CLIENT_ID } from "./pikpak-oauth.js";

const jwt = (sub: string, exp = Date.now() / 1000 + 7200) =>
  `header.${Buffer.from(JSON.stringify({ sub, exp })).toString("base64url")}.signature`;
const tokens = { accessToken: jwt("owner"), refreshToken: "initial" };
const json = (value: unknown, status = 200, headers?: HeadersInit) => Response.json(value, { status, ...(headers && { headers }) });
const noContent = () => new Response(null, { status: 204 });
const file = (id: string) => ({ id, name: id + ".mp4", kind: "drive#file", size: "42", phase: "PHASE_TYPE_COMPLETE" });
const oauth = "https://user.mypikpak.com/v1/auth/";
const gateway = "https://pikpak.ai/api/v1/";

describe("PikPak public OAuth client", () => {
  it("requests only the granted scopes and prefers the complete verification URL", async () => {
    const url = "https://user.mypikpak.com/verify?user_code=short";
    const login = new PikPakDeviceLogin({ fetchImpl: async (target, init) => {
      expect(target).toBe(oauth + "device/code");
      expect(init.method).toBe("POST");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(new Headers(init.headers).get("content-type")).toContain("application/x-www-form-urlencoded");
      expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({ client_id: PIKPAK_CLIENT_ID, scope: PIKPAK_SCOPES });
      return json({ device_code: "private", user_code: "short", expires_in: 300, interval: 2,
        verification_url: "https://user.mypikpak.com/verify", verification_uri_complete: url });
    } });
    expect(PIKPAK_SCOPES).toBe("openid files:read files:write files:manage cloud_download account");
    expect(await login.start()).toEqual({ deviceCode: "private", userCode: "short", verificationUrl: url, expiresIn: 300, interval: 2 });
  });

  it("rejects lookalike verification origins, never exposing the body", async () => {
    await expect(new PikPakDeviceLogin({ fetchImpl: async () => json({ device_code: "sensitive", user_code: "short",
      verification_uri_complete: "https://mypikpak.com.attacker.test/auth" }) }).start()).rejects.toThrow("PIKPAK_DEVICE");
  });

  it.each([["authorization_pending", "pending"], ["slow_down", "slow_down"], ["expired_token", "expired"],
    ["access_denied", "denied"], ["permission_denied", "unsupported"]])("handles %s", async (error, status) => {
    const login = new PikPakDeviceLogin({ clientId: "configured", fetchImpl: async (target, init) => {
      expect(target).toBe(oauth + "token");
      expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: "configured", device_code: "private",
      });
      return json({ error }, error === "permission_denied" ? 403 : 400);
    } });
    expect(await login.poll("private")).toEqual({ status });
  });

  it("extracts a stable subject and never accepts invalid identities", () => {
    expect(parsePikPakUid(jwt("user-123"))).toBe("user-123");
    for (const value of ["", "invalid", jwt(""), jwt("  "), jwt("a\nb")]) expect(parsePikPakUid(value)).toBeNull();
  });

  it.each([false, true])("serializes concurrent requests through persistence, expiring=%s", async expiring => {
    const previous = { ...tokens, accessToken: jwt("owner", Date.now() / 1000 + (expiring ? 1 : 7200)) };
    const next = { accessToken: jwt("owner", Date.now() / 1000 + 3600), refreshToken: "next" };
    const written: PikPakTokens[] = [];
    let exchanges = 0;
    const client = new PikPakClient({ ...previous, clientId: "custom", fetchImpl: async (url, init) => {
      if (url === oauth + "token") {
        exchanges++;
        expect(new Headers(init.headers).has("authorization")).toBe(false);
        expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
          client_id: "custom", refresh_token: previous.refreshToken, grant_type: "refresh_token",
        });
        return json({ access_token: next.accessToken, refresh_token: next.refreshToken, id_token: "unused" });
      }
      expect(url).toBe(gateway + "user/profile");
      const auth = new Headers(init.headers).get("authorization");
      if (auth === "Bearer " + previous.accessToken) {
        expect(expiring).toBe(false);
        return json({ error: { code: "unauthenticated" } }, 401);
      }
      expect(auth).toBe("Bearer " + next.accessToken);
      expect(written).toEqual([next]);
      return json({ sub: "owner" });
    }, onTokensRefreshed: async pair => { await Promise.resolve(); written.push(pair); } });
    expect(await Promise.all(Array.from({ length: 10 }, () => client.getProfileUid()))).toEqual(Array(10).fill("owner"));
    expect(exchanges).toBe(1);
    expect(written).toEqual([next]);
  });

  it("exchanges once when a long-lived client adopts a newer stored pair whose access token is also expired or rejected with 401", async () => {
    const staleInitial = { accessToken: jwt("owner", Date.now() / 1000 - 300), refreshToken: "r1" };
    const adoptedExpired = { accessToken: jwt("owner", Date.now() / 1000 - 10), refreshToken: "r2", adopted: true as const };
    const fresh = { accessToken: jwt("owner", Date.now() / 1000 + 3600), refreshToken: "r3" };
    const rotateCalls: string[] = [];
    const client = new PikPakClient({
      ...staleInitial,
      rotate: async (rt, exchange) => {
        rotateCalls.push(rt);
        if (rt === "r1") return adoptedExpired;
        return exchange();
      },
      fetchImpl: async (url, init) => {
        if (url === oauth + "token") {
          expect(new URLSearchParams(String(init.body)).get("refresh_token")).toBe("r2");
          return json({ access_token: fresh.accessToken, refresh_token: fresh.refreshToken });
        }
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + fresh.accessToken);
        return json({ sub: "owner" });
      },
    });
    expect(await client.getProfileUid()).toBe("owner");
    expect(rotateCalls).toEqual(["r1", "r2"]);

    // Also covers an adopted pair whose JWT exp has not passed yet, but upstream rejects it with 401
    const adoptedRevoked = { accessToken: jwt("owner", Date.now() / 1000 + 600), refreshToken: "r2b", adopted: true as const };
    const rotateCalls2: string[] = [];
    const client2 = new PikPakClient({
      ...staleInitial,
      rotate: async (rt, exchange) => {
        rotateCalls2.push(rt);
        if (rt === "r1") return adoptedRevoked;
        return exchange();
      },
      fetchImpl: async (url, init) => {
        if (url === oauth + "token") {
          expect(new URLSearchParams(String(init.body)).get("refresh_token")).toBe("r2b");
          return json({ access_token: fresh.accessToken, refresh_token: fresh.refreshToken });
        }
        const auth = new Headers(init.headers).get("authorization");
        if (auth === "Bearer " + adoptedRevoked.accessToken) return json({ error: { code: "unauthenticated" } }, 401);
        expect(auth).toBe("Bearer " + fresh.accessToken);
        return json({ sub: "owner" });
      },
    });
    expect(await client2.getProfileUid()).toBe("owner");
    expect(rotateCalls2).toEqual(["r1", "r2b"]);
  });

  it("lets a rotation finish when player cancellation aborts the original request", async () => {
    const abort = new AbortController();
    const persist = vi.fn();
    const client = new PikPakClient({ ...tokens, onTokensRefreshed: persist, fetchImpl: async (url, init) => {
      if (url !== oauth + "token") return json({ error: { code: "unauthenticated" } }, 401);
      abort.abort();
      expect(init.signal?.aborted).toBe(false);
      return json({ access_token: jwt("owner"), refresh_token: "new" });
    } });
    await expect(client.getDownloadUrl({ fileId: "test", signal: abort.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(persist).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ refreshToken: "new" }));
  });

  it("does not publish another subject to a standalone credential writer", async () => {
    const persist = vi.fn();
    const client = new PikPakClient({ ...tokens, onTokensRefreshed: persist,
      fetchImpl: async () => json({ access_token: jwt("elsewhere"), refresh_token: "next" }) });
    await expect(client.refreshAccessToken()).rejects.toThrow("PIKPAK_REFRESH_IDENTITY_CHANGED");
    expect(persist).not.toHaveBeenCalled();
  });

  it("retries only the write after consuming a rotating grant and never retries it for a 403", async () => {
    const persist = vi.fn().mockRejectedValueOnce(new Error("write failed")).mockResolvedValue(undefined);
    let exchanges = 0;
    const client = new PikPakClient({ ...tokens, onTokensRefreshed: persist, fetchImpl: async url => {
      expect(url).toBe(oauth + "token");
      exchanges++;
      return json({ access_token: jwt("owner"), refresh_token: "new" });
    } });
    await expect(client.refreshAccessToken()).rejects.toThrow();
    await client.refreshAccessToken();
    expect(persist).toHaveBeenCalledTimes(2);
    expect(exchanges).toBe(1);
    const forbidden = new PikPakClient({ ...tokens, onTokensRefreshed: persist, fetchImpl: async url => {
      expect(url).toBe(gateway + "user/profile");
      return json({ error: { code: "insufficient_scope", message: "private details" } }, 403);
    } });
    await expect(forbidden.getProfileUid()).rejects.toThrow("insufficient_scope");
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it.each([[400, "invalid_grant", true], [401, "invalid_grant", true], [403, "permission_denied", false],
    [500, "invalid_grant", false], [429, "rate_limited", false], [400, "invalid_client", false]] as const)(
    "classifies refresh %s %s without leaking credentials", async (status, error, revoked) => {
      const client = new PikPakClient({ ...tokens, onTokensRefreshed: vi.fn(),
        fetchImpl: async () => json({ error, error_description: "secret response" }, status) });
      const failure = await client.refreshAccessToken().catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(Error);
      expect(failure instanceof PikPakAuthError).toBe(revoked);
      expect(String(failure)).not.toContain("secret");
    });
});

describe("PikPak Open API v1", () => {
  it("follows opaque pages, excludes trash/incomplete/blocked files, preserves GCID and byte sizes", async () => {
    const client = new PikPakClient({ ...tokens, fetchImpl: async (url, init) => {
      const u = new URL(url);
      expect(u.origin + u.pathname).toBe(gateway + "files");
      expect(u.searchParams.get("parent_id")).toBe("root");
      expect(u.searchParams.get("trashed")).toBe("false");
      expect(u.searchParams.get("limit")).toBe("500");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + tokens.accessToken);
      expect(init.redirect).toBe("manual");
      if (u.searchParams.has("page_token")) {
        expect(u.searchParams.get("page_token")).toBe("p+/=?&");
        return json({ items: [{ ...file("b"), hash: "GCID", size: "5432109876" }] });
      }
      return json({ items: [{ ...file("f"), kind: "drive#folder" }, { ...file("trash"), trashed: true },
        { ...file("pending"), phase: "PHASE_TYPE_RUNNING" }, { ...file("unknown"), phase: undefined }, { ...file("held"), audit: { status: "STATUS_BLOCKED" } }],
      next_page_token: "p+/=?&" });
    } });
    expect(await client.listFiles("root")).toMatchObject([{ id: "f", kind: "drive#folder" }, { id: "b", hash: "GCID", sizeBytes: 5432109876 }]);
  });

  it("reports failed destructive operations without treating a refusal as a deletion or leaking its body", async () => {
    const client = new PikPakClient({ ...tokens, fetchImpl: async () =>
      json({ error: { code: "service_unavailable", reason: "BearEr-example-secret", message: "private" } }, 503) });
    const error = await client.trashFiles(["mine"]).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 503, code: "service_unavailable", reason: "" });
    expect(String(error)).not.toContain("private");
  });

  it("does not silently truncate cyclic or malformed pages", async () => {
    const client = new PikPakClient({ ...tokens, fetchImpl: async () => json({ items: [], next_page_token: "same" }) });
    await expect(client.listFiles("")).rejects.toThrow("PIKPAK_PAGE");
    await expect(new PikPakClient({ ...tokens, fetchImpl: async () => json({}) }).listFiles("")).rejects.toThrow("PIKPAK");
  });

  it("chunks move/trash/deleteTasks at 100, keeps task ids on the query string, handles 204", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 412 }), async count => {
      const ids = Array.from({ length: count }, (_, i) => String(i + 1));
      const calls: string[][] = [];
      const client = new PikPakClient({ ...tokens, fetchImpl: async (url, init) => {
        const u = new URL(url);
        if (init.method === "DELETE") {
          expect(u.pathname).toBe("/api/v1/tasks");
          expect(u.searchParams.get("delete_files")).toBe("true");
          expect(init.body).toBeUndefined();
          calls.push(u.searchParams.getAll("task_id"));
        } else {
          expect(init.method).toBe("POST");
          const body = JSON.parse(String(init.body));
          if (u.pathname.endsWith("/move")) expect(body.parent_id).toBe("parent");
          else expect(u.pathname).toBe("/api/v1/files/trash");
          calls.push(body.ids);
        }
        return noContent();
      } });
      await client.moveFiles(ids, "parent");
      await client.trashFiles(ids);
      await client.deleteTasks(ids, true);
      expect(calls.every(chunk => chunk.length > 0 && chunk.length <= 100)).toBe(true);
      expect(calls.flat()).toEqual([...ids, ...ids, ...ids]);
    }), { numRuns: 25 });
  });

  it.each([[{ usage: "43", limit: "42" }, { usedBytes: 43, totalBytes: 42 }],
    [{ usage: "50", is_unlimited: true, limit: "0" }, { usedBytes: 50, totalBytes: -1 }],
    [{ usage: "0", limit: "-1" }, { usedBytes: 0, totalBytes: -1 }], [{ usage: "", limit: "10" }, null],
    [{ usage: "2", limit: "unknown" }, null]] as const)("reads quota %o", async (quota, result) => {
    const client = new PikPakClient({ ...tokens, fetchImpl: async url => { expect(url).toBe(gateway + "about"); return json({ quota }); } });
    expect(await client.getSpace()).toEqual(result);
  });

  it("resolves the original signed link with no headers, including for subtitles", async () => {
    const url = "https://cdn.example.org/file?signature=temporary";
    const client = new PikPakClient({ ...tokens, fetchImpl: async target => {
      expect(target).toBe(gateway + "files/vid%2F1/links");
      return json({ file_id: "vid/1", name: "video.srt", size: "121",
        links: [{ kind: "media", url: "https://cdn.example.org/transcode" }, { kind: "content", url }] });
    } });
    expect(await client.getDownloadUrl({ fileId: "vid/1" })).toMatchObject({ url, headers: {}, supportsRedirect: true, fileName: "video.srt", fileSize: 121 });
  });

  it("separates real absence from audit holds, malformed 404s, rate limits and unsafe destinations", async () => {
    for (const [status, code] of [[404, "not_found"], [404, "unknown"], [409, "not_found"], [429, "quota_exceeded"]] as const) {
      const client = new PikPakClient({ ...tokens, fetchImpl: async () => json({ error: { code, message: "secret" } }, status,
        { "Retry-After": "30", "RateLimit-Quota-Limit-cloud-download": "50", "RateLimit-Quota-Used-cloud-download": "50",
          "RateLimit-Quota-Reset-cloud-download": "60" }) });
      const error = await client.getDownloadUrl({ fileId: "test" }).catch((e: unknown) => e);
      expect(error instanceof DriveFileNotFoundError).toBe(status === 404 && code === "not_found");
      if (status === 429) expect(error).toMatchObject({ retryAfterSeconds: 30, quota: { dimension: "cloud-download", used: 50, limit: 50, reset: 60 } });
      expect(String(error)).not.toContain("secret");
    }
    const client = new PikPakClient({ ...tokens, fetchImpl: async () => json({ links: [{ kind: "content", url: "https://127.0.0.1/" }] }) });
    await expect(client.getDownloadUrl({ fileId: "test" })).rejects.toThrow();
  });
});
