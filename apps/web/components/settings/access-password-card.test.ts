import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { AccessPasswordCard, AccessPasswordPanel, submitAccessPasswordRequest } from "./access-password-card";
vi.mock("../../lib/use-router", () => ({ useRouter: () => ({refresh:vi.fn()}) }));

const sectionState = vi.hoisted(() => ({
  headers: new Headers(),
  demo: false,
  isOwner: true,
  passwordSet: false as boolean | "unknown",
}));

vi.mock("next/headers", () => ({ headers: async () => sectionState.headers }));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

vi.mock("../../lib/demo-mode", () => ({
  isDemoMode: () => sectionState.demo,
}));

vi.mock("../../lib/settings-attention-server", () => ({
  resolveCurrentIsOwner: vi.fn(async () => sectionState.isOwner),
}));

vi.mock("../../lib/workflow-runtime", () => ({
  currentBrowser: vi.fn(async () => null),
  getWorkflowRepository: () => ({ listRemoteSessions: async () => [] }),
  hasLoginPassword: vi.fn(async () => sectionState.passwordSet),
  lanAuthRequired: vi.fn(async () => false),
}));

describe("AccessPasswordCard", () => {
  it("shows the optional LAN switch only after setup and distinguishes LAN sessions from public entrances", () => {
    const label = "局域网访问也需要密码";
    expect(renderToStaticMarkup(createElement(AccessPasswordPanel, { initialPasswordSet: false }))).not.toContain(label);
    const panel = renderToStaticMarkup(createElement(AccessPasswordPanel, {
      initialPasswordSet: true, requireLanAuth: true, lanAuthForced: true, current: { entry: "lan", remember: true },
      devices: [{ key: "ref", label: "Firefox", entry: "lan", origin: "http://192.168.0.1", createdAt: "t", expiresAt: "t" }],
    }));
    expect(panel).toContain(label);
    expect(panel).toMatch(/<button[^>]*(?=[^>]*aria-label="局域网访问也需要密码")(?=[^>]*aria-checked="true")(?=[^>]*disabled=)/);
    expect(panel).toMatch(/局域网 · 保留 30 天.*锁定此浏览器.*Firefox.*局域网.*撤销访问/);
    expect(panel).not.toContain("关闭 OpenTunnel");
  });
  it.each([true, false, "unknown"] as const)("only renders a summary row for %s, without fields or browser data", initialPasswordSet => {
    const html = renderToStaticMarkup(createElement(AccessPasswordCard, { initialPasswordSet,
      devices: [{ key: "ref", label: "Chrome", entry: "proxy", origin: "https://other.example", createdAt: "t", expiresAt: "t" }] }));
    expect(html).toMatch(/<button[^>]+id="access-password"[^>]*>.*访问密码与浏览器/);
    expect(html).toContain(initialPasswordSet === true ? "已设置" : initialPasswordSet === false ? "未设置" : "暂不可用");
    expect(html).not.toMatch(/<details|<summary|<input|<form|撤销访问|清除访问密码|Chrome|other.example|重设密码/);
  });

  it("requires shutting down remote access before clearing the password", () => {
    const inner = (remoteEnabled: boolean) => renderToStaticMarkup(createElement(AccessPasswordPanel, { initialPasswordSet: true, remoteEnabled }));
    expect(inner(true)).toContain("重设密码");
    expect(inner(true)).toContain("关闭 OpenTunnel");
    expect(inner(true)).toContain("自建反代");
    expect(inner(true)).toMatch(/<button[^>]*(?=[^>]*role="switch")(?=[^>]*\sdisabled=)/);
    expect(inner(false)).not.toContain("关闭 OpenTunnel");
    expect(inner(false)).not.toMatch(/<button[^>]*(?=[^>]*role="switch")(?=[^>]*\sdisabled=)/);

    const proxySession = renderToStaticMarkup(createElement(AccessPasswordPanel, {
      initialPasswordSet: true,
      current: { entry: "proxy", remember: false },
    }));
    expect(proxySession).toContain("自建反代");
    expect(proxySession).toContain("重设密码");
    expect(proxySession).toMatch(/<button[^>]*(?=[^>]*role="switch")(?=[^>]*\sdisabled=)/);
  });

  it("submits password set, clear, and maps 401/403/415/network errors accurately", async () => {
    const calls: Array<{ url: string; method: string | undefined; body: string }> = [];
    const okSet = await submitAccessPasswordRequest({
      password: "secret-password",
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(url), method: init?.method, body: String(init?.body ?? "") });
        return new Response(JSON.stringify({ ok: true, passwordSet: true }), { status: 200 });
      }) as typeof fetch,
    });
    expect(okSet).toMatchObject({ ok: true, passwordSet: true });
    expect(calls[0]).toEqual({
      url: "/api/auth/password",
      method: "POST",
      body: JSON.stringify({ password: "secret-password" }),
    });

    const okClear = await submitAccessPasswordRequest({
      clear: true,
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.body).toBe(JSON.stringify({ clear: true }));
        return new Response(JSON.stringify({ ok: true, passwordSet: false }), { status: 200 });
      }) as typeof fetch,
    });
    expect(okClear).toMatchObject({ ok: true, passwordSet: false });
    if (okClear.ok) {
      expect(okClear.notice).toContain("公网访问已锁定");
    }

    const err401 = await submitAccessPasswordRequest({
      password: "secret-password",
      fetchImpl: (async () => new Response("{}", { status: 401 })) as typeof fetch,
    });
    expect(err401).toEqual({ ok: false, error: "请先登录后再修改访问密码。" });

    const err403 = await submitAccessPasswordRequest({
      password: "secret-password",
      fetchImpl: (async () => new Response("{}", { status: 403 })) as typeof fetch,
    });
    expect(err403).toEqual({
      ok: false,
      error: "请从本机、局域网或 Tailscale 私网首次设置密码。",
    });

    const err415 = await submitAccessPasswordRequest({
      password: "secret-password",
      fetchImpl: (async () => new Response("{}", { status: 415 })) as typeof fetch,
    });
    expect(err415).toEqual({ ok: false, error: "请求格式无效，请刷新页面后重试。" });

    const errServer = await submitAccessPasswordRequest({
      password: "123",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: "密码至少 6 位" }), { status: 400 })) as typeof fetch,
    });
    expect(errServer).toEqual({ ok: false, error: "密码至少 6 位" });

    const errNetwork = await submitAccessPasswordRequest({
      password: "secret-password",
      fetchImpl: (async () => {
        throw new Error("ECONNRESET");
      }) as typeof fetch,
    });
    expect(errNetwork).toEqual({ ok: false, error: "网络连接失败，请重试。" });

    const errTimeout = await submitAccessPasswordRequest({
      password: "secret-password",
      timeoutMs: 15,
      fetchImpl: ((_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("Timed out")), { once: true });
        })) as typeof fetch,
    });
    expect(errTimeout).toEqual({ ok: false, error: "网络连接失败，请重试。" });

    const errStalledBody = await submitAccessPasswordRequest({
      password: "secret-password",
      timeoutMs: 15,
      fetchImpl: (async () =>
        ({
          ok: true,
          status: 200,
          json: () => new Promise(() => {}),
        }) as unknown as Response) as typeof fetch,
    });
    expect(errStalledBody).toEqual({ ok: false, error: "网络连接失败，请重试。" });
  });
});

describe("AccessPasswordSection fail-closed auth guard", () => {
  beforeEach(() => {
    sectionState.headers = new Headers();
    sectionState.demo = false;
    sectionState.isOwner = true;
    sectionState.passwordSet = false;
    vi.stubEnv("MEDIA_TRACK_PROXY_ORIGIN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("blocks clearing while keeping password management when self-hosted proxy or remote headers are active (R3.43)", async () => {
    sectionState.passwordSet = true;
    const { AccessPasswordSection } = await import("./access-password-section");

    vi.stubEnv("MEDIA_TRACK_PROXY_ORIGIN", "https://proxy.example");
    const proxyEnvEl = await AccessPasswordSection() as React.ReactElement<{ remoteEnabled?: boolean }>;
    expect(proxyEnvEl.props.remoteEnabled).toBe(true);

    vi.stubEnv("MEDIA_TRACK_PROXY_ORIGIN", "");
    sectionState.headers = new Headers({ "x-mediary-remote": "proxy" });
    const proxyHeaderEl = await AccessPasswordSection() as React.ReactElement<{ remoteEnabled?: boolean }>;
    expect(proxyHeaderEl.props.remoteEnabled).toBe(true);

    sectionState.headers = new Headers({ host: "localhost:3000" });
    const lanEl = await AccessPasswordSection() as React.ReactElement<{ remoteEnabled?: boolean }>;
    expect(lanEl.props.remoteEnabled).toBe(false);
  });

  it("allows password management for an authenticated owner through both public entrances", async () => {
    sectionState.passwordSet = true;
    const { AccessPasswordSection } = await import("./access-password-section");
    sectionState.headers = new Headers({ "cf-ray": "legacy" });
    expect(await AccessPasswordSection()).not.toBeNull();
    sectionState.headers = new Headers({ "x-mediary-remote": "opentunnel" });
    expect(await AccessPasswordSection()).not.toBeNull();
  });

  it("returns null in demo mode", async () => {
    sectionState.demo = true;
    const { AccessPasswordSection } = await import("./access-password-section");
    expect(await AccessPasswordSection()).toBeNull();
  });

  it("returns null for unauthenticated remote callers (invalid/stale cookie)", async () => {
    sectionState.isOwner = false;
    const { AccessPasswordSection } = await import("./access-password-section");
    expect(await AccessPasswordSection()).toBeNull();
  });

  it("renders AccessPasswordCard with current password state for authenticated owner/LAN", async () => {
    sectionState.isOwner = true;
    sectionState.passwordSet = true;
    const { AccessPasswordSection } = await import("./access-password-section");
    const el = await AccessPasswordSection();
    expect(el).not.toBeNull();
    const html = renderToStaticMarkup(el as React.ReactElement);
    expect(html).toContain("已设置");
  });
});


it("offers the browser lock only in a password session, before password and other devices", () => {
  const html = renderToStaticMarkup(createElement(AccessPasswordPanel, { initialPasswordSet: true,
    current: { entry: "proxy", remember: false }, devices: [{ key: "ref", label:"Chrome", entry:"opentunnel",
      origin:"https://a.example", createdAt:"2026-10-02", expiresAt:"2026-10-03" }] }));
  expect(html).not.toMatch(/<details|<summary/);
  expect(html).toMatch(/最长 8 小时.*锁定此浏览器.*其他已登录浏览器.*Chrome.*OpenTunnel.*撤销访问/);
  expect(renderToStaticMarkup(createElement(AccessPasswordPanel, { initialPasswordSet:true }))).not.toContain("锁定此浏览器");
});
