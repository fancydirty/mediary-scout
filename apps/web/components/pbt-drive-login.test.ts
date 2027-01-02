import * as React from "react";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { brands, BrandChoices, DriveLogin, type DriveBrand } from "./add-drive-brand-tabs";
import { LocalDriveLogins } from "./settings/drive-settings";
import { CloudFamilyQrConnect } from "./cloud-family-qr-connect";
import { Pan115QrConnect } from "./pan115-qr-connect";
import { Pan123QrConnect } from "./pan123-qr-connect";
import { TianyiQrConnect } from "./tianyi-qr-connect";
import { PikPakQrConnect } from "./pikpak-qr-connect";
import { GuangYaQrConnect } from "./guangya-qr-connect";

vi.mock("react", async load => ({ ...await load<typeof import("react")>() }));
vi.mock("../lib/use-router", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const providers = Object.keys(brands) as DriveBrand[];
it("keeps all seven brands as real SVG rows, with one selected method and no credentials before manual entry", () => {
  expect(providers).toEqual(["pan115", "quark", "pan123", "uc", "tianyi", "guangya", "pikpak"]);
  const html = renderToStaticMarkup(createElement(BrandChoices, { connected: ["quark"], onChoose: vi.fn() }));
  expect(html.match(/<button /g)).toHaveLength(7);
  expect(html).not.toMatch(/<select|<details|<input|<textarea|生成二维码/);
  for (const provider of providers) {
    expect(html).toContain('src="/brands/' + provider + '.svg"');
    const login = renderToStaticMarkup(createElement(DriveLogin, { provider, expected: "local-ref" }));
    expect(login).not.toMatch(/<details|<textarea|<select|扫码登录预演|模拟授权/);
    expect(login).toContain("生成二维码");
    if (brands[provider][1]) expect(login).toContain("手动填写 " + brands[provider][1]);
    else expect(login).not.toContain("手动填写");
  }
});

it("a viewing device only receives a relogin for an existing independent login, never the add path", () => {
  const drives = providers.map(provider => ({ provider, storageId: provider + "-opaque", label: "",
    mode: provider === "quark" || provider === "uc" ? "local_override" : "synced", sharePending: provider === "uc" }));
  const html = renderToStaticMarkup(createElement(LocalDriveLogins, { drives }));
  expect(html).toContain("重新登录夸克网盘");
  expect(html.match(/<button /g)).toHaveLength(1);
  expect(html).not.toMatch(/UC 网盘|添加|解绑|口令|扫码|<input|选择网盘品牌/);
});

function findStart(node: ReactNode): (() => Promise<void>) | undefined {
  if (Array.isArray(node)) return node.map(findStart).find(Boolean);
  if (!isValidElement<{ children?: ReactNode; onClick?: () => Promise<void> }>(node)) return;
  return node.props.onClick ?? findStart(node.props.children);
}

it.each(providers)("aborts in-flight %s polling on close, without redeeming a late confirmed ticket", async provider => {
  vi.useFakeTimers();
  const unmount: (() => void)[] = [];
  vi.spyOn(React, "useEffect").mockImplementation(effect => {
    const cleanup = effect();
    if (cleanup) unmount.push(cleanup);
  });
  vi.spyOn(React, "useRef").mockImplementation(value => ({ current: value }));
  vi.spyOn(React, "useState").mockImplementation((value?: unknown) => [value, vi.fn()]);
  const expected = "opaque-drive-ref";
  const family = provider === "quark" || provider === "uc" ? CloudFamilyQrConnect({ brand: provider, expected }) : null;
  const tree = family ? family.type(family.props) :
    provider === "pan115" ? Pan115QrConnect({ expected }) : provider === "pan123" ? Pan123QrConnect({ expected }) :
    provider === "pikpak" ? PikPakQrConnect({ expected }) :
    provider === "guangya" ? GuangYaQrConnect({ expected }) : TianyiQrConnect({ expected });
  let confirm!: (result: Response) => void;
  const request = vi.fn(async (url: string, _init: RequestInit) => {
    if (url.endsWith("/qrcode")) return Response.json({ ok: true,
      sessionId: "opaque", image: "data:image/png;base64,AA", interval: 2, expiresIn: 300, mode: "device",
      deviceCode: "device", userCode: "code", verificationUrl: "https://unit.example",
      session: { token: "poll", uid: "qr", time: 1, sign: "q", uniID: "id" } });
    return new Promise<Response>(done => { confirm = done; });
  });
  vi.stubGlobal("fetch", request);
  const start = findStart(tree);
  expect(start).toBeTypeOf("function");
  const running = start!();
  await vi.advanceTimersByTimeAsync(2200);
  expect(request).toHaveBeenCalledTimes(2);
  const [url, options] = request.mock.calls[1]!;
  expect(url).toContain("/api/" + (provider === "pan115" ? "115" : provider) + "/qrcode/status");
  if (provider === "pikpak") expect(JSON.parse(String(request.mock.calls[0]![1].body))).toMatchObject({ expected });
  if (provider === "guangya") expect(JSON.parse(String(options.body))).toMatchObject({ expected });
  expect(options.signal?.aborted).toBe(false);
  unmount.forEach(fn => fn());
  expect(options.signal?.aborted).toBe(true);
  confirm(Response.json({ ok: true, status: "confirmed", token: "ticket", serviceTicket: "ticket", redirectUrl: "test" }));
  await vi.advanceTimersByTimeAsync(600_000);
  await running;
  expect(request).toHaveBeenCalledTimes(2);
});
