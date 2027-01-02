import {
  Children,
  createElement,
  isValidElement,
  type MouseEvent,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "./ui/button";
import { Confirm } from "./settings/companion-ui";
import { Tabs } from "./ui/tabs";
import { VirtualEmbyPanel, type VirtualEmbyPanelProps } from "./virtual-emby-panel";

const actionsMock = vi.hoisted(() => ({
  regenerateVirtualEmbyTokenAction: vi.fn(),
  getVirtualEmbyTokenAction: vi.fn(),
  setVirtualEmbyEnabledAction: vi.fn(),
  routerRefresh: vi.fn(),
}));

vi.mock("../app/actions", () => ({
  regenerateVirtualEmbyTokenAction: actionsMock.regenerateVirtualEmbyTokenAction,
  getVirtualEmbyTokenAction: actionsMock.getVirtualEmbyTokenAction,
  setVirtualEmbyEnabledAction: actionsMock.setVirtualEmbyEnabledAction,
}));

const mockRouter = {
  refresh: actionsMock.routerRefresh,
  push: vi.fn(),
  replace: vi.fn(),
};

vi.mock("../lib/use-router", () => ({
  useRouter: () => mockRouter,
}));

let cursor = 0;
let slots: unknown[] = [];
let effects: Array<() => void> = [];
const cleanups = new Map<number, () => void>();

function resetHookRuntime() {
  for (const cleanup of cleanups.values()) cleanup();
  cleanups.clear();
  cursor = 0;
  slots = [];
  effects = [];
}

function slot<T>(initial: () => T): [number, T] {
  const idx = cursor++;
  if (!(idx in slots)) slots[idx] = initial();
  return [idx, slots[idx] as T];
}

function sameDeps(a: readonly unknown[], b: readonly unknown[]) {
  return a.length === b.length && a.every((value, idx) => Object.is(value, b[idx]));
}

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState<T>(initial: T | (() => T)) {
    const [idx, value] = slot(() =>
      typeof initial === "function" ? (initial as () => T)() : initial,
    );
    return [
      value,
      (next: T | ((prev: T) => T)) => {
        slots[idx] =
          typeof next === "function" ? (next as (prev: T) => T)(slots[idx] as T) : next;
      },
    ];
  },
  useRef<T>(initial: T) {
    return slot(() => ({ current: initial }))[1];
  },
  useCallback<T>(callback: T, deps: readonly unknown[]) {
    const [idx, prev] = slot(() => ({ callback, deps }));
    if (sameDeps(prev.deps, deps)) return prev.callback;
    slots[idx] = { callback, deps };
    return callback;
  },
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
    const normalizedDeps = deps ?? [Symbol("always")];
    const [idx, prev] = slot<readonly unknown[] | null>(() => null);
    if (prev && sameDeps(prev, normalizedDeps)) return;
    slots[idx] = normalizedDeps;
    effects.push(() => {
      cleanups.get(idx)?.();
      cleanups.delete(idx);
      const cleanup = effect();
      if (cleanup) cleanups.set(idx, cleanup);
    });
  },
  useTransition() {
    return [
      false,
      (fn: () => void) => {
        fn();
      },
    ] as const;
  },
}));

function baseProps(overrides: Partial<VirtualEmbyPanelProps> = {}): VirtualEmbyPanelProps {
  return {
    initialEnabled: true,
    initialServerUrl: "http://192.168.10.10:3300",
    username: "default",
    isOwner: true,
    isRemote: false,
    counts: { movies: 12, series: 5, episodes: 84 },
    publicCounts: { movies: 8, series: 3, episodes: 57 },
    ...overrides,
  };
}

function mountCycle(props: VirtualEmbyPanelProps) {
  cursor = 0;
  const tree = VirtualEmbyPanel(props);
  while (effects.length > 0) {
    for (const effect of effects.splice(0)) effect();
    cursor = 0;
    VirtualEmbyPanel(props);
  }
  cursor = 0;
  return VirtualEmbyPanel(props);
}

function nodeText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children);
  return "";
}

interface ClickableProps {
  onClick?: ((e: MouseEvent<HTMLButtonElement>) => unknown) | undefined;
  disabled?: boolean | undefined;
  onValueChange?: (mode: string) => void;
  "aria-label"?: string;
  onClose?: () => void;
  onConfirm?: () => void;
  children?: ReactNode;
}

function findControls(node: ReactNode, out: Array<{ props: ClickableProps; text: string }> = []) {
  if (Array.isArray(node)) {
    for (const item of node) findControls(item, out);
    return out;
  }
  if (!isValidElement<ClickableProps>(node)) return out;
  if (node.type === "button" || node.type === Button || node.type === Tabs || node.type === Confirm) {
    out.push({ props: node.props, text: nodeText(node.props.children).trim() });
  }
  if (node.props.children !== undefined) {
    for (const child of Children.toArray(node.props.children)) {
      findControls(child, out);
    }
  }
  return out;
}

describe("VirtualEmbyPanel LAN / Public endpoint switcher", () => {
  const writeText = vi.fn<(value: string) => Promise<void>>();

  beforeEach(() => {
    resetHookRuntime();
    vi.clearAllMocks();
    writeText.mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
  });

  afterEach(() => {
    resetHookRuntime();
    vi.unstubAllGlobals();
  });

  it("stays backward-compatible when endpoints prop is omitted on LAN and on remote CF visits", () => {
    const lanHtml = renderToStaticMarkup(
      createElement(VirtualEmbyPanel, baseProps({ initialServerUrl: "http://192.168.10.10:3300", isRemote: false })),
    );
    expect(lanHtml).toContain("http://192.168.10.10:3300");
    expect(lanHtml).toContain("7 类网盘");
    expect(lanHtml).toContain('data-endpoint-mode="lan"');

    resetHookRuntime();
    const cfHtml = renderToStaticMarkup(
      createElement(
        VirtualEmbyPanel,
        baseProps({ initialServerUrl: "https://home.example.com", isRemote: true }),
      ),
    );
    // Remote CF origin is selected as Public and never mislabeled as LAN
    expect(cfHtml).toContain("https://home.example.com");
    expect(cfHtml).toContain('data-endpoint-mode="public"');
    expect(cfHtml).toContain("5 类直连网盘");
    expect(cfHtml).toContain("PikPak");
  });

  it("uses the viewer's route for Tailscale counts and drops a disconnected address", () => {
    const ip = "http://100.76.3.17";
    vi.stubGlobal("window", { location: { origin: ip }, isSecureContext: false });
    const endpoints = { lan: "http://192.168.10.10:3300", public: "https://cinema.example.net", tailscale: ip };
    const props = baseProps({ endpoints, initialServerUrl: ip, isRemote: true });
    const direct = renderToStaticMarkup(mountCycle({ ...props, tailnetMedia: true }));
    expect(direct).toContain('data-endpoint-mode="tailscale"');
    expect(direct).toContain("私网可播 12 部电影");
    expect(direct).toContain(ip);
    const relayed = renderToStaticMarkup(mountCycle({ ...props, tailnetMedia: false }));
    expect(relayed).toContain("私网可播 8 部电影");
    expect(relayed).not.toContain("12 部电影");
    const unknown = renderToStaticMarkup(mountCycle(props));
    expect(unknown).toContain("取决于观看设备");
    expect(unknown).not.toContain("12 部电影");
    const removed = renderToStaticMarkup(mountCycle({ ...props, endpoints: { ...endpoints, tailscale: null } }));
    expect(removed).not.toContain(ip);
    expect(removed).not.toContain('data-endpoint-mode="tailscale"');
  });

  it("switches LAN <-> Public coherently (full URL, host/IP, protocol, port, 7-drive vs 5-drive copy) without touching token, backend service, or session permissions", async () => {
    vi.stubGlobal("window", { location: { origin: "http://192.168.10.10:3300" }, isSecureContext: true });
    const props = baseProps({
      endpoints: {
        lan: "http://192.168.10.10:3300",
        public: "https://cinema.example.net:8443",
      },
      isRemote: false,
    });

    let tree = mountCycle(props);
    let html = renderToStaticMarkup(tree);

    // Defaults to LAN because current access is LAN
    expect(html).toContain("12 部电影 · 5 部剧集（84 集）");
    expect(html).toContain('data-endpoint-mode="lan"');
    expect(html).toContain("http://192.168.10.10:3300");
    expect(html).toContain(">HTTP<");
    expect(html).toContain(">192.168.10.10<");
    expect(html).toContain(">3300<");
    expect(html).toContain("全部 7 类网盘");
    expect(html).not.toContain("历史片源索引");
    expect(html).not.toContain("待补 2 个目录");

    // Copy LAN URL and LAN IP
    const lanButtons = findControls(tree);
    await lanButtons.find((b) => b.text === "复制")!.props.onClick!({} as MouseEvent<HTMLButtonElement>);
    expect(writeText).toHaveBeenLastCalledWith("http://192.168.10.10:3300");

    tree = mountCycle(props);
    expect(renderToStaticMarkup(tree)).toContain("已复制");

    await findControls(tree)
      .find((b) => b.text === "复制域名或 IP")!.props.onClick!({} as MouseEvent<HTMLButtonElement>);
    expect(writeText).toHaveBeenLastCalledWith("192.168.10.10");

    // Switch to Public
    findControls(tree)
      .find((b) => b.props.onValueChange)!.props.onValueChange!("public");

    tree = mountCycle(props);
    html = renderToStaticMarkup(tree);
    expect(html).toContain('data-endpoint-mode="public"');
    expect(html).toContain("https://cinema.example.net:8443");
    expect(html).toContain(">HTTPS<");
    expect(html).toContain(">cinema.example.net<");
    expect(html).toContain(">8443<");
    expect(html).toContain("8 部电影 · 3 部剧集（57 集）");
    expect(html).not.toContain("12 部电影");
    expect(html).toContain("5 类直连网盘");
    expect(html).not.toContain("已复制域名或 IP");

    // Copy Public URL and Public domain
    const pubButtons = findControls(tree);
    await pubButtons.find((b) => b.text === "复制")!.props.onClick!({} as MouseEvent<HTMLButtonElement>);
    expect(writeText).toHaveBeenLastCalledWith("https://cinema.example.net:8443");

    await findControls(tree)
      .find((b) => b.text === "复制域名或 IP")!.props.onClick!({} as MouseEvent<HTMLButtonElement>);
    expect(writeText).toHaveBeenLastCalledWith("cinema.example.net");

    // Token and backend services were never reset or mutated
    expect(actionsMock.regenerateVirtualEmbyTokenAction).not.toHaveBeenCalled();
    expect(actionsMock.setVirtualEmbyEnabledAction).not.toHaveBeenCalled();
    expect(actionsMock.routerRefresh).not.toHaveBeenCalled();
    expect(html).toContain("••••••••");
    expect(html).toContain("启用私人影院直连");
    expect(actionsMock.getVirtualEmbyTokenAction).not.toHaveBeenCalled();
  });

  it("does not display any administration data or controls for an unauthorized caller", () => {
    const tree = mountCycle(baseProps({ isOwner: false }));
    expect(renderToStaticMarkup(tree)).toBe("");
    expect(findControls(tree)).toEqual([]);
    expect(actionsMock.getVirtualEmbyTokenAction).not.toHaveBeenCalled();
  });

  it("reads only by explicit action, allows hiding, and requires a separate rotation confirmation", async () => {
    vi.stubGlobal("window", { location: { origin: "http://192.168.10.10" }, isSecureContext: true });
    const props = baseProps({ scope: "current" });
    const secret = "vemby_secret_token_9876";
    actionsMock.getVirtualEmbyTokenAction.mockResolvedValue({ ok: true, token: secret });
    actionsMock.regenerateVirtualEmbyTokenAction.mockResolvedValue({ ok: true, token: "replacement-key" });
    const controls = () => findControls(mountCycle(props));
    function click(label: string) {
      const button = controls().find(b => b.text === label || b.props["aria-label"] === label)!;
      button.props.onClick!({} as MouseEvent<HTMLButtonElement>);
    }
    const html = () => renderToStaticMarkup(mountCycle(props));
    expect(html()).not.toContain(secret);
    expect(actionsMock.getVirtualEmbyTokenAction).not.toHaveBeenCalled();
    click("显示密钥");
    await vi.waitFor(() => expect(html()).toContain(secret));
    click("隐藏密钥");
    expect(html()).not.toContain(secret);
    click("重置密钥");
    expect(actionsMock.regenerateVirtualEmbyTokenAction).not.toHaveBeenCalled();
    controls().find(b => b.props.onClose)!.props.onClose!();
    expect(actionsMock.regenerateVirtualEmbyTokenAction).not.toHaveBeenCalled();
    click("重置密钥");
    controls().find(b => b.props.onConfirm)!.props.onConfirm!();
    await vi.waitFor(() => expect(html()).toContain("replacement-key"));
    expect(actionsMock.regenerateVirtualEmbyTokenAction).toHaveBeenCalledExactlyOnceWith("current");
    click("隐藏密钥");
    actionsMock.getVirtualEmbyTokenAction.mockResolvedValueOnce({ ok: false, message: "已撤权" });
    click("复制密钥");
    await vi.waitFor(() => expect(html()).toContain("已撤权"));
    expect(writeText).not.toHaveBeenCalled();
    writeText.mockRejectedValueOnce(new Error("blocked"));
    click("复制密钥");
    await vi.waitFor(() => expect(html()).toContain("无法访问剪贴板"));
    expect(html()).not.toContain(secret);
  });

  it("reacts to dynamic endpoints prop updates (IPv6, LAN hostname, address change, and address disappearance)", () => {
    vi.stubGlobal("window", { location: { origin: "http://nas.local:3300" }, isSecureContext: true });
    let props = baseProps({
      initialServerUrl: "http://nas.local:3300",
      endpoints: {
        lan: "http://nas.local:3300",
        public: "https://old.example.com",
      },
    });

    let tree = mountCycle(props);
    // Switch to public
    findControls(tree)
      .find((b) => b.props.onValueChange)!.props.onValueChange!("public");
    tree = mountCycle(props);
    expect(renderToStaticMarkup(tree)).toContain("https://old.example.com");

    // Prop update 1: public rotates to IPv6 HTTPS with custom port
    props = {
      ...props,
      endpoints: {
        lan: "http://[fd00::99]:3300",
        public: "https://[2001:db8::88]:9443",
      },
    };
    tree = mountCycle(props);
    let html = renderToStaticMarkup(tree);
    expect(html).toContain('data-endpoint-mode="public"');
    expect(html).toContain("https://[2001:db8::88]:9443");
    expect(html).toContain(">[2001:db8::88]<");
    expect(html).toContain(">9443<");

    // Prop update 2: public endpoint disappears -> falls back automatically to available LAN IPv6
    props = {
      ...props,
      endpoints: {
        lan: "http://[fd00::99]:3300",
        public: null,
      },
    };
    tree = mountCycle(props);
    html = renderToStaticMarkup(tree);
    expect(html).toContain('data-endpoint-mode="lan"');
    expect(html).toContain("http://[fd00::99]:3300");
    expect(html).toContain(">[fd00::99]<");
    expect(html).toContain(">HTTP<");
    expect(html).toContain(">3300<");
    expect(html).toContain("全部 7 类网盘");

    // User clicks unconfigured Public tab on pure LAN: shows honest unavailable message without fake URL/copy button
    findControls(tree)
      .find((b) => b.props.onValueChange)!.props.onValueChange!("public");
    tree = mountCycle(props);
    html = renderToStaticMarkup(tree);
    expect(html).toContain('data-testid="virtual-emby-endpoint-unavailable"');
    expect(html).toContain("公网地址尚未配置或当前未在线");
    expect(html).not.toContain("复制域名或 IP");
    expect(html).toContain("5 类直连网盘");
  });

  it("rejects unsafe protocols, credentials, paths, and public-as-LAN mislabeling in props", () => {
    const html = renderToStaticMarkup(
      createElement(
        VirtualEmbyPanel,
        baseProps({
          endpoints: {
            lan: "https://public.example.com",
            public: "https://user:pass@public.example.com/emby",
          },
        }),
      ),
    );
    expect(html).toContain('data-testid="virtual-emby-endpoint-unavailable"');
    expect(html).not.toContain("public.example.com");
    expect(html).not.toContain("user:pass");
  });
});
