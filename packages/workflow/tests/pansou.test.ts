import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONNECTOR_CHANNELS, ConnectorManifestSchema, ExternalConnectorProvider, PANSOU_MANIFEST, probePanSou,
  type ExternalConnectorProviderOptions,
} from "../src/index.js";

const baseUrl = "http://127.0.0.1:8123/nested";
const health = {
  status: "ok", auth_enabled: false, plugins_enabled: true, channels_count: 1, plugin_count: 2,
  channels: ["private_channel"], plugins: ["one", "two"], tg: { reachable: true, checked_seconds_ago: 8 },
  liveness: { note: "x".repeat(18 * 1024) },
};
const account = { username: "test-user", password: "just-a-fixture" };
const authHealth = { ...health, auth_enabled: true };
const login = { token: "fixture.jwt.token", username: account.username, expires_at: 4_000_000_000 };
const share = "https://pan.quark.cn/s/Film123";
const hit = { title: "样片", channel: "group", links: [{ type: "quark", url: share }] };
const good = { code: 0, data: { results: [hit], total: 1 } };
const searchInput = { keyword: "样片 🌊 / +?", workflowRunId: "run8",
  mediaContext: { tmdbId: 91, mediaType: "anime", season: 2 }, episode: 3 } as const;

function provider(fetchImpl: typeof fetch, options: Partial<ExternalConnectorProviderOptions> = {}) {
  return new ExternalConnectorProvider({
    baseUrl, driver: "pansou", connectorId: "installed", revision: 3, connectorLabel: "My source",
    fetchImpl, ...options,
  });
}

function fixture(batches: unknown[], status: unknown = health) {
  let i = 0;
  return vi.fn<typeof fetch>(async url => {
    if (String(url).endsWith("/api/health")) return Response.json(status);
    if (String(url).endsWith("/api/auth/login")) return Response.json(login);
    if (String(url).endsWith("/api/auth/verify")) return Response.json({ valid: true, username: account.username });
    const data = batches[Math.min(i++, batches.length - 1)];
    return data instanceof Response ? data : Response.json(data);
  });
}

async function search(fetchImpl: typeof fetch, options: Partial<ExternalConnectorProviderOptions> = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const result = provider(fetchImpl, options).search(searchInput);
  await vi.advanceTimersByTimeAsync(20_000);
  return result;
}

afterEach(() => { vi.useRealTimers(); });

describe("PanSou service identity and credentials", () => {
  it("uses the validated socket for health, login, verification and each authenticated poll", async () => {
    const requests: Array<[string, string, string | undefined, string, unknown]> = [];
    const server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        const path = req.url!;
        requests.push([path, req.method!, req.headers.authorization, req.headers.host!, body && JSON.parse(body)]);
        const response = path.endsWith("/health") ? authHealth : path.endsWith("/login") ? login :
          path.endsWith("/verify") ? { valid: true } : good;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(response));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Missing HTTP address");
      const host = "pansou.invalid:" + addr.port;
      const lookupImpl = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
      const opts = { baseUrl: "http://" + host + "/sub", lookupImpl, panSouAccount: account };
      const probe = await probePanSou(opts.baseUrl, opts);
      expect(probe).toMatchObject({ ok: true, networkClass: "private" });
      const snapshot = await new ExternalConnectorProvider({ ...opts, driver: "pansou" }).search(searchInput);
      expect(snapshot.searches).toMatchObject([{ status: "found", count: 1 }]);
      const auth = "Bearer " + login.token;
      const check = ["/sub/api/health", "GET", undefined, host, ""];
      const signIn = ["/sub/api/auth/login", "POST", undefined, host, account];
      const poll = ["/sub/api/search", "POST", auth, host, { kw: searchInput.keyword, res: "all" }];
      expect(requests).toEqual([check, signIn, ["/sub/api/auth/verify", "POST", auth, host, {}],
        check, signIn, poll, poll, poll]);
      expect(lookupImpl).toHaveBeenCalledTimes(requests.length);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 12_000);

  it("probes the root including a prefix and exposes only bounded operational facts", async () => {
    const fetchImpl = fixture([]);
    const result = await probePanSou(baseUrl + "/", { fetchImpl });
    expect(ConnectorManifestSchema.parse(PANSOU_MANIFEST)).toMatchObject({
      name: "自定义搜索服务", capabilities: { media: [...CONNECTOR_CHANNELS], subtitles: "none" },
    });
    expect(result).toEqual({
      ok: true, manifest: PANSOU_MANIFEST, origin: new URL(baseUrl).origin, normalizedBaseUrl: baseUrl, networkClass: "private",
      diagnostics: { authEnabled: false, pluginCount: 2, channelCount: 1, tgReachable: true },
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(baseUrl + "/api/health");
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe("GET");
  });

  it("verifies a supplied JWT, since the health page itself is public", async () => {
    const fetchImpl = fixture([], authHealth);
    const result = await probePanSou(baseUrl, { fetchImpl, bearerToken: login.token });
    expect(result).toMatchObject({ ok: true, diagnostics: { authEnabled: true } });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([baseUrl + "/api/health", baseUrl + "/api/auth/verify"]);
    const verify = fetchImpl.mock.calls[1]![1]!;
    expect(verify.method).toBe("POST");
    expect(new Headers(verify.headers).get("authorization")).toBe("Bearer " + login.token);
    expect(JSON.stringify(result)).not.toContain(login.token);
    for (const tokenResult of [{ valid: false }, { valid: "true" }, { token: login.token }, { error: "private details" }]) {
      const reject: typeof fetch = async url => Response.json(String(url).endsWith("/api/health") ? authHealth : tokenResult);
      expect(await probePanSou(baseUrl, { fetchImpl: reject, bearerToken: login.token })).toMatchObject({ ok: false });
    }
    expect(await probePanSou(baseUrl, { fetchImpl })).toMatchObject({ ok: false, reason: "auth_failed" });
  });

  it("never submits an account to an unidentified or anonymous server", async () => {
    for (const info of [{ status: "ok" }, { status: "ok", auth_enabled: true }, health, { ...authHealth, status: "error" }]) {
      const fetchImpl = fixture([good], info);
      const probe = await probePanSou(baseUrl, { fetchImpl, panSouAccount: account });
      expect(probe.ok).toBe(false);
      const result = await provider(fetchImpl, { panSouAccount: account }).search(searchInput);
      expect(result.searches).toMatchObject([{ status: "failed" }]);
      expect(fetchImpl.mock.calls.every(([url]) => String(url).endsWith("/api/health"))).toBe(true);
      expect(JSON.stringify([probe, result, fetchImpl.mock.calls])).not.toContain(account.password);
    }
  });

  it("exchanges account credentials at the bound origin, then only sends the JWT on a search", async () => {
    const fetchImpl = fixture([good], authHealth);
    const options = { fetchImpl, panSouAccount: account, expectedNetworkClass: "private", expectedOrigin: new URL(baseUrl).origin } as const;
    const probe = await probePanSou(baseUrl, options);
    expect(probe).toMatchObject({ ok: true, diagnostics: { authEnabled: true } });
    fetchImpl.mockClear();
    const snapshot = await search(fetchImpl, { ...options, requiresToken: true });
    expect(snapshot.searches).toMatchObject([{ status: "found", count: 1 }]);
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/api/auth/login"))).toHaveLength(1);
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(init?.redirect).toBe("manual");
      const auth = new Headers(init?.headers).get("authorization");
      if (url === baseUrl + "/api/auth/login") {
        expect(auth).toBeNull();
        expect(JSON.parse(String(init?.body))).toEqual(account);
      } else if (url !== baseUrl + "/api/health") {
        expect(auth).toBe("Bearer " + login.token);
        expect(url).toBe(baseUrl + "/api/search");
        expect(JSON.parse(String(init?.body))).toEqual({ kw: searchInput.keyword, res: "all" });
      }
    }
    for (const secret of [account.username, account.password, login.token, health.channels[0]!]) {
      expect(JSON.stringify([snapshot, probe])).not.toContain(secret);
    }
  });

  it("refuses credential redirects, origin changes, network-class changes and cleartext public services", async () => {
    const publicIp = { address: "192.0.2.123", family: 4 };
    for (const auth of [{ bearerToken: login.token }, { panSouAccount: account }]) {
      const fetchImpl = fixture([good], authHealth);
      expect(await probePanSou("http://192.0.2.123", { ...auth, fetchImpl })).toMatchObject({ ok: false, reason: "invalid_url" });
      const wrongOrigin = await provider(fetchImpl, { ...auth, expectedOrigin: "https://example.invalid" }).search(searchInput);
      expect(wrongOrigin.searches?.[0]?.status).toBe("failed");
      const wrongClass = await provider(fetchImpl, { ...auth, expectedNetworkClass: "public" }).search(searchInput);
      expect(wrongClass.searches?.[0]?.status).toBe("failed");
      expect(JSON.stringify(fetchImpl.mock.calls)).not.toContain(account.password);
      expect(JSON.stringify(fetchImpl.mock.calls)).not.toContain(login.token);
      const rebound = vi.fn().mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]).mockResolvedValue([publicIp]);
      const response = await probePanSou("https://example.invalid", { ...auth, lookupImpl: rebound, fetchImpl });
      expect(response).toMatchObject({ ok: false, reason: "ssrf_blocked" });
      expect(fetchImpl.mock.calls.every(([url]) => String(url).endsWith("/api/health"))).toBe(true);
    }
    const redirected = vi.fn<typeof fetch>(async url => String(url).endsWith("health")
      ? Response.json(authHealth) : Response.redirect("https://example.invalid/leak", 307));
    const result = await probePanSou(baseUrl, { fetchImpl: redirected, panSouAccount: account });
    expect(result).toMatchObject({ ok: false, reason: "http_error" });
    expect(redirected.mock.calls.map(([url]) => url)).toEqual([baseUrl + "/api/health", baseUrl + "/api/auth/login"]);
  });

  it("never falls back to anonymous access or to another driver when credentials are incomplete or ambiguous", async () => {
    const fetchImpl = fixture([good], authHealth);
    for (const options of [{ requiresToken: true }, { panSouAccount: account, bearerToken: login.token },
      { panSouAccount: { ...account, password: "" } }, { bearerToken: "bad\r\nheader" }]) {
      const result = await provider(fetchImpl, options).search(searchInput);
      expect(result.searches?.[0]?.status).toBe("failed");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a mismatched user, expired login, or malformed token before contacting the protected endpoint", async () => {
    for (const patch of [{ username: "somebody-else" }, { expires_at: 1 }, { token: "invalid header" }]) {
      const fetchImpl = vi.fn<typeof fetch>(async url => Response.json(String(url).endsWith("/health") ? authHealth : { ...login, ...patch }));
      const response = await probePanSou(baseUrl, { fetchImpl, panSouAccount: account });
      expect(response).toMatchObject({ ok: false, reason: "auth_failed" });
      expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([baseUrl + "/api/health", baseUrl + "/api/auth/login"]);
    }
  });

  it("drops a server's reflected session token rather than returning it in a candidate", async () => {
    const fetchImpl = fixture([{ code: 0, data: { total: 2, results: [
      { title: "reflected: " + login.token, links: [{ url: "https://115.com/s/unsafe" }] }, hit,
    ] } }], authHealth);
    const result = await search(fetchImpl, { panSouAccount: account });
    expect(result.searches).toMatchObject([{ status: "partial", count: 1 }]);
    expect(result.candidates[0]?.providerPayload.url).toBe(share);
    expect(JSON.stringify(result)).not.toContain(login.token);
  });
});

describe("PanSou polling", () => {
  it("rechecks a cold miss and merges raw messages and extra merged links with credits", async () => {
    const empty = { code: 0, data: { total: 0 } };
    const merged = {
      code: 0, data: { total: 0, merged_by_type: {
        quark: [{ url: share + "?pwd=xY12", note: "版本 4K", source: "plugin:abc", datetime: "2026-10-11T12:00:00Z" }],
        "115": [{ url: "https://anxia.com/s/Test2", password: "code", note: "版本二", source: "tg:second" }],
      } },
    };
    const fetchImpl = fixture([empty, empty, good, merged]);
    const result = await search(fetchImpl);
    expect(result.candidates).toMatchObject([
      { type: "quark", title: "版本 4K", providerPayload: { url: share, password: "xY12", postedAt: "2026-10-11T12:00:00Z" },
        origins: [{ sourceId: "installed", revision: 3, upstream: "tg.group" }, { sourceId: "installed", upstream: "plugin.abc" }] },
      { type: "115", title: "版本二", providerPayload: { password: "code" } },
    ]);
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/search"))).toHaveLength(4);
    expect(result.searches).toMatchObject([{ count: 2, status: "partial" }]);
  });

  it("uses each link's work_title and never lets duplicate rows crowd out an independent result", async () => {
    const repeated = Array.from({ length: 530 }, () => hit.links[0]);
    const reply = { code: 0, data: { total: 1, results: [{ ...hit, links: [...repeated,
      { url: "https://drive.uc.cn/s/UcS", work_title: "另一部", datetime: "0001-01-01T00:00:00Z" }] }] } };
    const result = await search(fixture([reply]));
    expect(result.candidates.map(c => c.title)).toEqual(["样片", "另一部"]);
    expect(result.candidates[1]?.providerPayload).toEqual({ url: "https://drive.uc.cn/s/UcS" });
    expect(result.searches).toMatchObject([{ status: "found", count: 2 }]);
  });

  it("ignores unrelated channels, but does not call an invalid in-scope response an honest miss", async () => {
    const unrelated = { code: 0, data: { total: 2, results: [
      hit, { title: "另一个盘", links: [{ type: "baidu", url: "https://pan.baidu.com/s/Sample" }] },
    ] } };
    expect((await search(fixture([unrelated]), { channels: ["uc"] })).searches).toMatchObject([{ status: "empty" }]);
    const bad = { title: "样片", links: [
      { type: "quark", url: "https://evilpan.quark.cn/s/Wrong" },
      { type: "quark", url: share + "?pwd=pass", password: "other" },
    ] };
    const malformed = { code: 0, data: { total: 1, results: [bad] } };
    expect((await search(fixture([malformed]))).sourceHealth?.status).toBe("protocol_error");
    const mixed = await search(fixture([{ code: 0, data: { total: 2, results: [bad, hit] } }]));
    expect(mixed.candidates.map(c => c.providerPayload.url)).toEqual([share]);
    expect(mixed.searches).toMatchObject([{ status: "partial", count: 1 }]);
  });

  it("does not turn upstream-reported failure, a broken bucket or missing business status into a healthy miss", async () => {
    for (const [body, status] of [
      [{ code: 429, message: "private", data: { total: 0 } }, "unreachable"],
      [{ code: 0, data: { total: 0, merged_by_type: { quark: "private" } } }, "protocol_error"],
      [{ data: { total: 0 } }, "protocol_error"], [{ code: "0", data: { total: 0 } }, "protocol_error"],
      [{ code: 0, data: { total: -1 } }, "protocol_error"], [{ code: 0, data: {} }, "protocol_error"],
    ] as const) {
      const result = await search(fixture([body]));
      expect(result.sourceHealth?.status).toBe(status);
      expect(result.searches?.[0]?.status).toBe("failed");
      expect(JSON.stringify(result)).not.toContain("private");
    }
  });

  it("reports missing sources and unavailable channels without discarding usable plugin results", async () => {
    const noData = { code: 0, data: { total: 0 } };
    const down = { ...health, tg: { reachable: false } };
    expect((await search(fixture([noData], down))).searches?.[0]?.status).not.toBe("empty");
    expect((await search(fixture([good], down))).searches).toMatchObject([{ status: "partial", count: 1 }]);
    const none = { status: "ok", auth_enabled: false, plugins_enabled: false, channels_count: 0 };
    expect((await search(fixture([noData], none))).searches).toMatchObject([{ status: "skipped", reason: "no_source" }]);
  });

  it("keeps the previous usable poll on a late error, with partial confidence", async () => {
    for (const late of [new Response(null, { status: 502 }), { code: 403 }, { code: 0, data: { results: "changed" } }]) {
      const snapshot = await search(fixture([good, late]));
      expect(snapshot.searches).toMatchObject([{ status: "partial", count: 1 }]);
      expect(snapshot.candidates[0]?.providerPayload.url).toBe(share);
    }
  });

  it("limits visible rows and explicitly reports truncation", async () => {
    const rows = Array.from({ length: 501 }, (_, i) => ({ note: "样片", url: "https://115.com/s/Test" + i }));
    const snapshot = await search(fixture([{ code: 0, data: { merged_by_type: { "115": rows } } }]));
    expect(snapshot.searches).toMatchObject([{ count: 500, status: "partial", reason: "truncated" }]);
  });

  it("retains a small second channel at the cap regardless of the order of a large first one", async () => {
    const rows = Array.from({ length: 550 }, (_, i) => ({ note: "样片", url: "https://115.com/s/Test" + i }));
    const query = (items: typeof rows) => search(fixture([{ code: 0, data: {
      merged_by_type: { "115": items, quark: [{ url: share, note: "另一版" }] },
    } }]));
    const first = await query(rows);
    const next = await query(rows.reverse());
    expect(first.candidates.slice(0, 2).map(c => c.type)).toContain("quark");
    expect(next.id).toBe(first.id);
    expect(first.candidates).toHaveLength(500);
    expect(first.searches?.[0]?.reason).toBe("truncated");
  });

  it("also bounds expanded rows when many links inherit a large shared title", async () => {
    const links = Array.from({ length: 300 }, (_, i) => ({ url: "https://115.com/s/Test" + i }));
    const snapshot = await search(fixture([{ code: 0, data: { total: 1, results: [
      { title: "长标题".repeat(1100), links },
    ] } }]));
    expect(snapshot.searches).toMatchObject([{ status: "partial", reason: "truncated" }]);
    expect(snapshot.candidates.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(snapshot.candidates.map(c => c.title)))).toBeLessThan(2 * 1024 * 1024);
  });

  it("still includes private source credits in acquisition run snapshot identity", async () => {
    const first = await search(fixture([good]));
    const second = await search(fixture([{ code: 0, data: { results: [{ ...hit, channel: "another" }] } }]));
    expect(first.id).not.toBe(second.id);
    expect(first.candidates[0]!.origins).toMatchObject([{ upstream: "tg.group" }]);
    expect(second.candidates[0]!.origins).toMatchObject([{ upstream: "tg.another" }]);
  });

  it("does not end polling as soon as one malformed neighbor appears", async () => {
    const partial = { code: 0, data: { total: 1, results: [{ ...hit, links: [null, ...hit.links] }] } };
    const extra = { code: 0, data: { results: [{ ...hit, links: [{ url: "https://115.com/s/More" }] }] } };
    const snapshot = await search(fixture([partial, partial, extra]));
    expect(snapshot.candidates.map(c => c.type)).toEqual(["quark", "115"]);
    expect(snapshot.searches).toMatchObject([{ status: "partial", reason: "protocol" }]);
  });

  it("salvages a bounded grouped reply after a raw response exceeds the byte cap and never reports it complete", async () => {
    const large = new Response(null, { headers: { "content-length": String(2 * 1024 * 1024 + 1) } });
    const fetchImpl = fixture([large, { code: 0, data: { total: 1, merged_by_type: { quark: [{ note: "样片", url: share }] } } }]);
    const snapshot = await search(fetchImpl, { channels: ["quark"] });
    expect(snapshot.searches).toMatchObject([{ status: "partial", reason: "truncated", count: 1 }]);
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/search"))
      .map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
        { kw: searchInput.keyword, res: "all" },
        ...Array(3).fill({ kw: searchInput.keyword, res: "merge", cloud_types: ["quark"] }),
      ]);
  });

  it("recovers a fresh strict grouped response when a raw message contains an invalid UTF-8 byte", async () => {
    // An upstream plugin may cut a UTF-8 message body between the bytes of one character.
    const raw = Buffer.from(JSON.stringify({ code: 0, data: { total: 1, results: [{ ...hit, content: "cut!" }] } }));
    raw[raw.indexOf("!")] = 0xe4;
    const merged = { code: 0, data: { total: 1, merged_by_type: { quark: [{ note: "合成标题", url: share }] } } };
    const fetchImpl = fixture([new Response(raw), merged]);
    const snapshot = await search(fetchImpl, { channels: ["quark"] });
    expect(snapshot.searches).toMatchObject([{ status: "partial", count: 1, reason: "truncated" }]);
    expect(snapshot.candidates[0]).toMatchObject({ title: "合成标题", providerPayload: { url: share } });
    expect(JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body))).toEqual({
      kw: searchInput.keyword, res: "merge", cloud_types: ["quark"],
    });
    const broken = Buffer.from(JSON.stringify(merged));
    broken[broken.indexOf("Film123")] = 0xff;
    const invalid = fixture([new Response(raw), new Response(broken), merged]);
    expect((await search(invalid)).sourceHealth?.status).toBe("protocol_error");
    expect(invalid.mock.calls).toHaveLength(3);
    for (const driver of [undefined, "pansou"] as const) {
      const fetchImpl = fixture([new Response("{bad json]"), merged]);
      const service = new ExternalConnectorProvider({ baseUrl, fetchImpl, ...(driver ? { driver } : {}) });
      expect((await service.search(searchInput)).sourceHealth?.status).toBe("protocol_error");
      expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/search"))).toHaveLength(1);
    }
  });

  it("will not report complete results if the group count disagrees with the returned raw groups", async () => {
    const snapshot = await search(fixture([{ code: 0, data: { total: 13, results: [hit] } }]));
    expect(snapshot.searches).toMatchObject([{ status: "partial", count: 1, reason: "truncated" }]);
  });

  it("honors cancellation during the async gap", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const controller = new AbortController();
    const fetchImpl = fixture([good]);
    const pending = provider(fetchImpl, { signal: controller.signal }).search(searchInput);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    expect((await pending).searches?.[0]?.status).toBe("failed");
    await vi.advanceTimersByTimeAsync(12_000);
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/search"))).toHaveLength(1);
  });

  it("cancels a waiting search without leaking its slot, then admits the next request for that server", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fetchImpl = fixture([good]);
    const active = [provider(fetchImpl), provider(fetchImpl, { baseUrl: baseUrl + "/" })];
    const controller = new AbortController();
    const firstTwo = active.map(p => p.search(searchInput));
    const waiting = provider(fetchImpl, { signal: controller.signal }).search({ keyword: "cancelled" });
    const after = provider(fetchImpl).search({ keyword: "later" });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/search"))).toHaveLength(2);
    controller.abort();
    expect((await waiting).searches?.[0]?.status).toBe("failed");
    await vi.advanceTimersByTimeAsync(35_000);
    expect((await Promise.all([...firstTwo, after])).every(r => r.candidates.length === 1)).toBe(true);
    expect(JSON.stringify(fetchImpl.mock.calls)).not.toContain("cancelled");
  });
});
