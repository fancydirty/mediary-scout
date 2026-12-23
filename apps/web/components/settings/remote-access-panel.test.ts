import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const router = { refresh: vi.fn() };
const submitPassword = vi.fn();

vi.mock("../../lib/use-router", () => ({ useRouter: () => router }));
vi.mock("./access-password-card", () => ({
  PasswordForm: (props: { submit: (pw: string) => void; button: string }) => ({
    $$typeof: Symbol.for("react.element"),
    type: "PasswordForm",
    props,
    key: null,
  }),
  submitAccessPasswordRequest: (...args: unknown[]) => submitPassword(...args),
}));

let index = 0;
const slots: unknown[] = [];
const cleanups = new Map<number, () => void>();
const effects: Array<() => void> = [];

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useRef(value: unknown) {
    return (slots[index++] ??= { current: value });
  },
  useState(value: unknown) {
    const i = index++;
    if (!(i in slots)) slots[i] = value;
    return [
      slots[i],
      (v: unknown) => {
        slots[i] = typeof v === "function" ? (v as (prev: unknown) => unknown)(slots[i]) : v;
      },
    ];
  },
  useEffect(effect: () => (() => void) | void, deps: unknown[]) {
    const i = index++;
    const previous = slots[i] as unknown[] | undefined;
    if (previous && previous.length === deps.length && previous.every((v, n) => Object.is(v, deps[n]))) return;
    slots[i] = deps;
    effects.push(() => {
      cleanups.get(i)?.();
      cleanups.delete(i);
      const cleanup = effect();
      if (cleanup) cleanups.set(i, cleanup);
    });
  },
}));

import { RemoteAccessPanel } from "./remote-access-panel";
import type { TailnetStatus } from "../../lib/tailnet-access";
import type { RemoteStatus } from "../../lib/remote-access";

function render(props: Parameters<typeof RemoteAccessPanel>[0]) {
  index = 0;
  const tree = RemoteAccessPanel(props);
  for (const effect of effects.splice(0)) effect();
  return tree;
}

function collectText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (!isValidElement<{ children?: ReactNode; value?: string }>(node)) return "";
  return (node.props.value ?? "") + collectText(node.props.children);
}

function findElement<P extends object>(
  node: ReactNode,
  predicate: (el: React.ReactElement<P>) => boolean,
): React.ReactElement<P> | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findElement<P>(item, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement<P & { children?: ReactNode }>(node)) return null;
  if (predicate(node)) return node;
  return findElement<P>(node.props.children, predicate);
}

function reset() {
  for (const cleanup of cleanups.values()) cleanup();
  cleanups.clear();
  effects.length = 0;
  slots.length = 0;
  index = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
}

describe("RemoteAccessPanel", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("document", { hidden: false });
  });
  afterEach(reset);

  it("distinguishes needs-https with canHttps=false and shows MagicDNS guidance", () => {
    const initial: TailnetStatus = {
      enabled: true,
      https: true,
      phase: "needs-https",
      canHttps: false,
      ipAddress: "http://100.77.55.1",
    };
    const text = collectText(render({ kind: "tailscale", initial, current: false }));
    expect(text).toContain("tailnet 未开启 HTTPS");
    expect(text).toContain("MagicDNS");
    expect(text).not.toContain("正在等待证书");

    reset();
    vi.useFakeTimers();
    vi.stubGlobal("document", { hidden: false });
    const pendingCert: TailnetStatus = { ...initial, canHttps: true };
    const certText = collectText(render({ kind: "tailscale", initial: pendingCert, current: false }));
    expect(certText).toContain("正在等待证书");
  });

  it("reconciles fresh initial props when no mutation is pending", () => {
    const off: RemoteStatus = { enabled: false, phase: "off", address: null, lan: null };
    const on: RemoteStatus = { enabled: true, phase: "online", address: "https://abc.opentunnel.xyz", lan: null };
    let tree = render({ kind: "opentunnel", initial: off, current: false, passwordSet: true });
    expect(collectText(tree)).not.toContain("https://abc.opentunnel.xyz");

    tree = render({ kind: "opentunnel", initial: on, current: false, passwordSet: true });
    // Flush effect state update
    tree = render({ kind: "opentunnel", initial: on, current: false, passwordSet: true });
    expect(collectText(tree)).toContain("https://abc.opentunnel.xyz");
  });

  it("keeps an action error visible across subsequent successful status polls", async () => {
    const initial: TailnetStatus = {
      enabled: true,
      https: false,
      phase: "online",
      canHttps: true,
      ipAddress: "http://100.77.55.1",
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ error: "切换失败" }), { status: 500 });
      }
      return new Response(JSON.stringify(initial), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    let tree = render({ kind: "tailscale", initial, current: false });
    const sw = findElement<{ onCheckedChange?: () => void }>(
      tree,
      (el) => typeof el.props.onCheckedChange === "function",
    );
    sw?.props.onCheckedChange?.();
    tree = render({ kind: "tailscale", initial, current: false });
    const confirm = findElement<{ onClick?: () => void; children?: ReactNode }>(
      tree,
      (el) => typeof el.props.onClick === "function" && collectText(el.props.children).includes("确认"),
    );
    confirm?.props.onClick?.();
    await vi.waitFor(() => {
      tree = render({ kind: "tailscale", initial, current: false });
      expect(collectText(tree)).toContain("切换失败");
    });

    // Successful background poll clears only pollError, NOT actionError
    vi.advanceTimersByTime(30_000);
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2));
    await Promise.resolve();
    await Promise.resolve();
    tree = render({ kind: "tailscale", initial, current: false });
    expect(collectText(tree)).toContain("切换失败");
  });

  it("tracks password creation locally so retrying a failed OpenTunnel enable does not re-submit password", async () => {
    const initial: RemoteStatus = { enabled: false, phase: "off", address: null, lan: null };
    submitPassword.mockResolvedValueOnce({ ok: true, passwordSet: true, notice: "ok" });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "隧道暂不可用" }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ enabled: true, phase: "starting", address: null, lan: null }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    let tree = render({ kind: "opentunnel", initial, current: false, passwordSet: false });
    const sw = findElement<{ onCheckedChange?: () => void }>(
      tree,
      (el) => typeof el.props.onCheckedChange === "function",
    );
    sw?.props.onCheckedChange?.();
    tree = render({ kind: "opentunnel", initial, current: false, passwordSet: false });

    const form = findElement<{ submit?: (pw: string) => void }>(
      tree,
      (el) => typeof el.props.submit === "function",
    );
    expect(form).not.toBeNull();
    form!.props.submit!("secret-123");
    await vi.waitFor(() => {
      tree = render({ kind: "opentunnel", initial, current: false, passwordSet: false });
      expect(collectText(tree)).toContain("访问密码已设置，但开启未完成");
    });
    expect(findElement<{ submit?: (pw: string) => void }>(tree, (el) => typeof el.props.submit === "function")).toBeNull();

    const retryBtn = findElement<{ onClick?: () => void; children?: ReactNode }>(
      tree,
      (el) => typeof el.props.onClick === "function" && collectText(el.props.children) === "确认",
    );
    expect(retryBtn).not.toBeNull();
    retryBtn!.props.onClick?.();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(submitPassword).toHaveBeenCalledTimes(1);
  });
});
