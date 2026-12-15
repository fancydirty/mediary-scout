import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { AccessPasswordCard, submitAccessPasswordRequest } from "./access-password-card";
import { shouldShowSignOut } from "../account-identity-loader";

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
  hasLoginPassword: vi.fn(async () => sectionState.passwordSet),
}));

describe("AccessPasswordCard", () => {
  it("renders initial setup state cleanly when password is not set", () => {
    const html = renderToStaticMarkup(createElement(AccessPasswordCard, { initialPasswordSet: false }));
    expect(html).toContain('id="access-password"');
    expect(html).toContain('data-testid="access-password-card"');
    expect(html).toContain("当前未设置访问密码");
    expect(html).toContain("设置访问密码");
    expect(html).not.toContain("清除密码");
    expect(html).not.toContain("局域网与外网均可直接访问");
  });

  it("renders update and clear actions when password is already set", () => {
    const html = renderToStaticMarkup(createElement(AccessPasswordCard, { initialPasswordSet: true }));
    expect(html).toContain("已启用外网访问密码");
    expect(html).toContain("修改密码");
    expect(html).toContain("清除密码");
  });

  it("requires shutting down remote access before clearing the password", () => {
    const html = renderToStaticMarkup(createElement(AccessPasswordCard, { initialPasswordSet: true, remoteEnabled: true }));
    expect(html).toContain("修改密码");
    expect(html).toContain("关闭远程访问");
    expect(html).not.toContain(">清除密码</button>");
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
      expect(okClear.notice).toContain("外网访问需先回局域网重新设置密码");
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
      error: "此操作仅允许同源请求，并且首次设置只能在局域网完成。",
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
  });
});

describe("AccessPasswordSection fail-closed auth guard", () => {
  beforeEach(() => {
    sectionState.headers = new Headers();
    sectionState.demo = false;
    sectionState.isOwner = true;
    sectionState.passwordSet = false;
  });

  it("keeps the legacy owner form but hides password management over OpenTunnel", async () => {
    sectionState.passwordSet = true;
    const { AccessPasswordSection } = await import("./access-password-section");
    sectionState.headers = new Headers({ "cf-ray": "legacy" });
    expect(await AccessPasswordSection()).not.toBeNull();
    sectionState.headers = new Headers({ "x-mediary-remote": "opentunnel" });
    expect(await AccessPasswordSection()).toBeNull();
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
    expect(html).toContain("已启用外网访问密码");
  });
});

describe("shouldShowSignOut", () => {
  it("shows sign-out only when password is enabled AND a valid session exists", () => {
    expect(shouldShowSignOut({ passwordSet: false, hasSession: false })).toBe(false);
    expect(shouldShowSignOut({ passwordSet: false, hasSession: true })).toBe(false);
    expect(shouldShowSignOut({ passwordSet: true, hasSession: false })).toBe(false);
    expect(shouldShowSignOut({ passwordSet: true, hasSession: true })).toBe(true);
  });
});
