import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { AccessPasswordCard } from "./access-password-card";
import { shouldShowSignOut } from "../account-identity-loader";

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
});

describe("shouldShowSignOut", () => {
  it("shows sign-out only when password is enabled AND a valid session exists", () => {
    expect(shouldShowSignOut({ passwordSet: false, hasSession: false })).toBe(false);
    expect(shouldShowSignOut({ passwordSet: false, hasSession: true })).toBe(false);
    expect(shouldShowSignOut({ passwordSet: true, hasSession: false })).toBe(false);
    expect(shouldShowSignOut({ passwordSet: true, hasSession: true })).toBe(true);
  });
});
