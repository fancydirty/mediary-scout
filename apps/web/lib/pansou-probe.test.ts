import { describe, expect, it, vi } from "vitest";
import { probePanSou, validatePanSouBaseUrlFormat } from "./pansou-probe";

vi.mock("@media-track/workflow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@media-track/workflow")>()),
  isRetiredPanSouBaseUrl: (url: string) => url === "https://retired.example.test",
}));

it("refuses a retired endpoint before DNS or fetch", async () => {
  const url = "https://retired.example.test";
  const lookupImpl = vi.fn();
  const fetchImpl = vi.fn();
  expect(validatePanSouBaseUrlFormat(url)).toMatchObject({ ok: false, message: expect.stringContaining("旧默认源已停用") });
  expect(await probePanSou(url, { lookupImpl, fetchImpl })).toMatchObject({ ok: false });
  expect(lookupImpl).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
});

/** PanSou 正常响应的最小形状:data.results 是数组。探活只看形状,不看命中。 */
function pansouResponse(body: unknown = { data: { results: [] } }, status = 200): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
}

describe("probePanSou", () => {
  it("accepts a PanSou-shaped 200", async () => {
    const result = await probePanSou("http://192.168.1.10:8899", {
      fetchImpl: pansouResponse({ data: { results: [{ title: "x" }] } }),
    });
    expect(result).toEqual({ ok: true });
  });

  it("POSTs to /api/search on the given base URL, tolerating a trailing slash", async () => {
    let seenUrl = "";
    let seenMethod = "";
    const result = await probePanSou("http://192.168.1.10:8899/", {
      fetchImpl: (async (url: string, init: RequestInit) => {
        seenUrl = url;
        seenMethod = init.method ?? "";
        return new Response(JSON.stringify({ data: { results: [] } }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(seenUrl).toBe("http://192.168.1.10:8899/api/search");
    expect(seenMethod).toBe("POST");
    expect(result.ok).toBe(true);
  });

  it("reports unreachable when the connection is refused", async () => {
    const result = await probePanSou("http://192.168.1.10:8899", {
      fetchImpl: (async () => {
        throw Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });
      }) as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ ok: false, reason: "unreachable" });
  });

  it("reports not_pansou when the address answers with something else (e.g. HTML)", async () => {
    // 这是「填成了别的服务」的真实形态:能连上、200,但不是 PanSou 接口。
    const result = await probePanSou("http://192.168.1.10:8899", {
      fetchImpl: (async () =>
        new Response("<!doctype html><html><body>nginx</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        })) as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ ok: false, reason: "not_pansou" });
  });

  it("reports not_pansou when JSON parses but has neither data.results nor data.total", async () => {
    // Was `{ data: { total: 0 } }` — but that IS PanSou's real zero-hit shape
    // (`results,omitempty`); asserting it as foreign encoded the very bug that
    // made every honest miss look like a broken source. A payload with no PanSou
    // data field at all is the genuine "填成了别的服务" case.
    const result = await probePanSou("http://192.168.1.10:8899", {
      fetchImpl: pansouResponse({ data: { hello: "world" } }),
    });
    expect(result).toMatchObject({ ok: false, reason: "not_pansou" });
  });

  it("reports http_error on a 502", async () => {
    const result = await probePanSou("http://192.168.1.10:8899", {
      fetchImpl: pansouResponse({ data: { results: [] } }, 502),
    });
    expect(result).toMatchObject({ ok: false, reason: "http_error" });
    if (!result.ok) expect(result.message).toContain("502");
  });

  it("gives every failure a non-empty human-readable message", async () => {
    // 保存被拒时用户必须知道「为什么」——这正是原事故里缺失的那句话。
    const failures = await Promise.all([
      probePanSou("http://x", {
        fetchImpl: (async () => {
          throw new Error("boom");
        }) as unknown as typeof fetch,
      }),
      probePanSou("http://x", { fetchImpl: pansouResponse({ nope: true }) }),
      probePanSou("http://x", { fetchImpl: pansouResponse({ data: { results: [] } }, 502) }),
    ]);
    for (const failure of failures) {
      expect(failure.ok).toBe(false);
      if (!failure.ok) {
        expect(failure.message.trim().length).toBeGreaterThan(0);
        expect(failure.message).toContain("未保存");
      }
    }
  });
});

describe("validatePanSouBaseUrlFormat", () => {
  it("拒绝漏写 scheme 的地址（否则要白等 8s 探活才拿到含糊回复）", () => {
    const r = validatePanSouBaseUrlFormat("localhost:8899");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("http://");
  });

  it("接受 http 与 https", () => {
    expect(validatePanSouBaseUrlFormat("http://pansou:8899").ok).toBe(true);
    expect(validatePanSouBaseUrlFormat("https://so.example.com").ok).toBe(true);
  });

  it("容忍首尾空白", () => {
    expect(validatePanSouBaseUrlFormat("  http://pansou:8899  ").ok).toBe(true);
  });
});

describe("probePanSou timeout classification", () => {
  it("把 TimeoutError 归成超时而非泛泛的连不上", async () => {
    // AbortSignal.timeout 到期时 fetch 抛 TimeoutError（见本文件用例）。
    // 若只认 AbortError,用户会拿到「请检查地址端口」而非「超时了」。
    const r = await probePanSou("http://slow.test", {
      fetchImpl: async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("无响应");
  });

  it("仍认 AbortError(手动 abort 的旧路径)", async () => {
    const r = await probePanSou("http://slow.test", {
      fetchImpl: async () => {
        throw new DOMException("aborted", "AbortError");
      },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("无响应");
  });
});

describe("probePanSou zero-hit response shape", () => {
  it("accepts {code:0,data:{total:0}} — PanSou omits `results` when a search has no hits", async () => {
    // Real shape (model/response.go `results,omitempty`), verified live 2026-09-19.
    // The probe keyword `__probe__` legitimately hits nothing on a fresh instance,
    // so rejecting this shape would refuse to save a perfectly good address.
    const result = await probePanSou("http://192.168.1.10:8899", {
      fetchImpl: pansouResponse({ code: 0, message: "success", data: { total: 0 } }),
    });
    expect(result).toEqual({ ok: true });
  });

  it("rejects a PRESENT but malformed results even when total is numeric", async () => {
    // Copilot (#259 r1): the probe must share the provider's exact shape rule, or a
    // save-time probe can persist an address the workflow provider then cannot consume.
    for (const results of [{}, "garbage", 42]) {
      const result = await probePanSou("http://192.168.1.10:8899", {
        fetchImpl: pansouResponse({ code: 0, data: { total: 1, results } }),
      });
      expect(result).toMatchObject({ ok: false, reason: "not_pansou" });
    }
  });
});

describe("probePanSou SSRF & redirect protection", () => {
  it("blocks cloud metadata hosts in validatePanSouBaseUrlFormat and probePanSou without fetching", async () => {
    for (const badUrl of [
      "http://169.254.169.254",
      "http://100.100.100.200",
      "http://metadata.google.internal",
      "http://[fe80::1]",
      "http://[fd00:ec2::254]",
      "http://169.254.169.254.nip.io",
    ]) {
      expect(validatePanSouBaseUrlFormat(badUrl), badUrl).toMatchObject({ ok: false });
      let called = false;
      const res = await probePanSou(badUrl, {
        fetchImpl: (async () => {
          called = true;
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
      });
      expect(res, badUrl).toMatchObject({ ok: false, reason: "unreachable" });
      expect(called, badUrl).toBe(false);
    }
  });

  it("enforces redirect: error, rejects 307 redirects, and rejects DNS rebinding to metadata", async () => {
    let seenRedirect: RequestRedirect | undefined;
    const redir = await probePanSou("https://pansou-redirect.example", {
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        seenRedirect = init?.redirect;
        return new Response("", {
          status: 307,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      }) as unknown as typeof fetch,
    });
    expect(seenRedirect).toBe("error");
    expect(redir).toMatchObject({ ok: false, reason: "unreachable" });

    let called = false;
    const rebind = await probePanSou("https://rebind.evil.test", {
      lookupImpl: async () => [{ address: "100.100.100.200", family: 4 }],
      fetchImpl: (async () => {
        called = true;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(rebind).toMatchObject({ ok: false, reason: "unreachable" });
    expect(called).toBe(false);
  });
});
