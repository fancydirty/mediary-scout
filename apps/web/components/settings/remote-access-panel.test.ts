import { createElement, isValidElement, type ReactNode } from "react";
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

interface HookCtx {
  slots: unknown[];
  cleanups: Map<number, () => void>;
  effects: Array<() => void>;
  index: number;
  onUpdate?: () => void;
}

const defaultCtx: HookCtx = {
  slots: [],
  cleanups: new Map(),
  effects: [],
  index: 0,
};
let activeCtx: HookCtx = defaultCtx;

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useRef(value: unknown) {
    return (activeCtx.slots[activeCtx.index++] ??= { current: value });
  },
  useCallback(fn: unknown, deps: unknown[]) {
    const i = activeCtx.index++;
    const previous = activeCtx.slots[i] as { fn: unknown; deps: unknown[] } | undefined;
    if (previous && previous.deps.length === deps.length && previous.deps.every((v, n) => Object.is(v, deps[n]))) {
      return previous.fn;
    }
    activeCtx.slots[i] = { fn, deps };
    return fn;
  },
  useState(value: unknown) {
    const ctx = activeCtx;
    const i = ctx.index++;
    if (!(i in ctx.slots)) ctx.slots[i] = value;
    return [
      ctx.slots[i],
      (v: unknown) => {
        const next = typeof v === "function" ? (v as (prev: unknown) => unknown)(ctx.slots[i]) : v;
        if (!Object.is(ctx.slots[i], next)) {
          ctx.slots[i] = next;
          ctx.onUpdate?.();
        }
      },
    ];
  },
  useEffect(effect: () => (() => void) | void, deps: unknown[]) {
    const ctx = activeCtx;
    const i = ctx.index++;
    const previous = ctx.slots[i] as unknown[] | undefined;
    if (previous && previous.length === deps.length && previous.every((v, n) => Object.is(v, deps[n]))) return;
    ctx.slots[i] = deps;
    ctx.effects.push(() => {
      ctx.cleanups.get(i)?.();
      ctx.cleanups.delete(i);
      const cleanup = effect();
      if (cleanup) ctx.cleanups.set(i, cleanup);
    });
  },
}));

import { RemoteAccessPanel, RemoteAccessRow } from "./remote-access-panel";
import type { TailnetStatus } from "../../lib/tailnet-access";
import type { RemoteStatus } from "../../lib/remote-access";

function render(props: Parameters<typeof RemoteAccessPanel>[0]) {
  activeCtx = defaultCtx;
  defaultCtx.index = 0;
  const tree = RemoteAccessPanel(props);
  for (const effect of defaultCtx.effects.splice(0)) effect();
  return tree;
}

function collectText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (!isValidElement<{ children?: ReactNode; value?: string }>(node)) return "";
  return (node.props.value ?? "") + collectText((node.props as { hint?: ReactNode }).hint) + collectText(node.props.children);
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
  for (const cleanup of defaultCtx.cleanups.values()) cleanup();
  defaultCtx.cleanups.clear();
  defaultCtx.effects.length = 0;
  defaultCtx.slots.length = 0;
  defaultCtx.index = 0;
  activeCtx = defaultCtx;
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

  it("aborts an open status poll on dismissal and ignores a late authorisation response", async () => {
    const initial: TailnetStatus = { enabled: true, phase: "login", https: false, authUrl: "https://login.tailscale.com/a/isolated" };
    let done!: (response: Response) => void;
    const fetchMock = vi.fn((_url: string, _options: RequestInit) => new Promise<Response>(resolve => { done = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    const tree = render({ kind: "tailscale", current: false, initial });
    expect(findElement<{ href?: string }>(tree, el => el.props.href === initial.authUrl)).not.toBeNull();
    vi.advanceTimersByTime(1800);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const signal = fetchMock.mock.calls[0]![1].signal;
    for (const cleanup of defaultCtx.cleanups.values()) cleanup();
    expect(signal?.aborted).toBe(true);
    done(Response.json({ ...initial, phase: "online", address: "https://new.ts.net" }));
    await vi.advanceTimersByTimeAsync(60_001);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("never opens OpenTunnel after leaving the screen during the first password save", async () => {
    const props = { initial: { phase: "off", enabled: false, address: null, lan: null }, kind: "opentunnel", current: false, passwordSet: false } as const;
    let saved!: () => void;
    submitPassword.mockImplementationOnce(() => new Promise(resolve => { saved = () => resolve({ ok: true }); }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const tree = render(props);
    findElement<{ onCheckedChange?: () => void }>(tree, el => !!el.props.onCheckedChange)!.props.onCheckedChange!();
    const promise = findElement<{ submit?: (password: string) => Promise<void> }>(render(props), el => !!el.props.submit)!.props.submit!("temporary");
    for (const cleanup of defaultCtx.cleanups.values()) cleanup();
    saved();
    await promise;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("warns before closing the current entrance and does not send anything if cancelled", () => {
    const props = { initial: { phase: "online", enabled: true, address: "https://unit.opentunnel.xyz", lan: null },
      kind: "opentunnel", current: true, passwordSet: true } as const;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const tree = render(props);
    expect(findElement(tree, el => el.type === "input")).toBeNull();
    findElement<{ onCheckedChange?: () => void }>(tree, el => !!el.props.onCheckedChange)!.props.onCheckedChange!();
    const confirmation = findElement<{ body?: string; onClose?: () => void }>(render(props), el => !!el.props.onClose)!;
    expect(confirmation.props.body).toContain("中断当前连接");
    confirmation.props.onClose!();
    expect(findElement<{ onClose?: () => void }>(render(props), el => !!el.props.onClose)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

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

  it("fetches status only once when opening OpenTunnel or Tailscale details with repeated off responses (Minor #1)", async () => {
    for (const kind of ["opentunnel", "tailscale"] as const) {
      const offPayload = kind === "tailscale"
        ? { enabled: false, phase: "off" as const, https: false }
        : { enabled: false, phase: "off" as const, address: null, lan: null };
      const fetchMock = vi.fn(async () => new Response(JSON.stringify(offPayload), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      const fibers = new Map<string, HookCtx>();
      let dirty = true;
      const getFiber = (path: string): HookCtx => {
        let fiber = fibers.get(path);
        if (!fiber) {
          fiber = { slots: [], cleanups: new Map(), effects: [], index: 0, onUpdate: () => { dirty = true; } };
          fibers.set(path, fiber);
        }
        return fiber;
      };
      const expand = (node: ReactNode, path: string): ReactNode => {
        if (Array.isArray(node)) return node.map((item, idx) => expand(item, `${path}[${idx}]`));
        if (!isValidElement<{ children?: ReactNode; footer?: ReactNode }>(node)) return node;
        if (typeof node.type === "function" && ["RemoteAccessRow", "RemoteAccessDetails", "RemoteAccessPanel"].includes(node.type.name)) {
          const fiber = getFiber(`${path}/${node.type.name}`);
          const prevCtx = activeCtx;
          activeCtx = fiber;
          fiber.index = 0;
          const rendered = (node.type as (p: unknown) => ReactNode)(node.props);
          activeCtx = prevCtx;
          return expand(rendered, `${path}/${node.type.name}`);
        }
        if (node.props.children !== undefined) {
          return { ...node, props: { ...node.props, children: expand(node.props.children, `${path}/child`) } };
        }
        return node;
      };
      const flush = () => {
        let tree: ReactNode = null;
        for (let pass = 0; pass < 12 && dirty; pass += 1) {
          dirty = false;
          tree = expand(createElement(RemoteAccessRow, { kind, phase: "off", current: false, passwordSet: true }), "root");
          for (const fiber of fibers.values()) {
            const prevCtx = activeCtx;
            activeCtx = fiber;
            for (const effect of fiber.effects.splice(0)) effect();
            activeCtx = prevCtx;
          }
        }
        return tree;
      };

      const initialTree = flush();
      const row = findElement<{ onClick?: () => void }>(initialTree, el => typeof el.props.onClick === "function");
      expect(row).not.toBeNull();
      row!.props.onClick!();

      for (let settle = 0; settle < 10; settle += 1) {
        flush();
        await Promise.resolve();
        await Promise.resolve();
      }

      expect(fetchMock, kind).toHaveBeenCalledTimes(1);
      for (const fiber of fibers.values()) {
        for (const cleanup of fiber.cleanups.values()) cleanup();
      }
      reset();
      vi.useFakeTimers();
      vi.stubGlobal("document", { hidden: false });
    }
  });

  it("fetches status only once on open when phase transitions off -> online before the scheduled poll timer", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      enabled: true,
      phase: "online",
      address: "https://abc.opentunnel.xyz",
      lan: null,
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const fibers = new Map<string, HookCtx>();
    let dirty = true;
    const getFiber = (path: string): HookCtx => {
      let fiber = fibers.get(path);
      if (!fiber) {
        fiber = { slots: [], cleanups: new Map(), effects: [], index: 0, onUpdate: () => { dirty = true; } };
        fibers.set(path, fiber);
      }
      return fiber;
    };
    const expand = (node: ReactNode, path: string): ReactNode => {
      if (Array.isArray(node)) return node.map((item, idx) => expand(item, `${path}[${idx}]`));
      if (!isValidElement<{ children?: ReactNode }>(node)) return node;
      if (typeof node.type === "function" && ["RemoteAccessRow", "RemoteAccessDetails", "RemoteAccessPanel"].includes(node.type.name)) {
        const fiber = getFiber(`${path}/${node.type.name}`);
        const prevCtx = activeCtx;
        activeCtx = fiber;
        fiber.index = 0;
        const rendered = (node.type as (p: unknown) => ReactNode)(node.props);
        activeCtx = prevCtx;
        return expand(rendered, `${path}/${node.type.name}`);
      }
      if (node.props.children !== undefined) {
        return { ...node, props: { ...node.props, children: expand(node.props.children, `${path}/child`) } };
      }
      return node;
    };
    const flush = () => {
      let tree: ReactNode = null;
      for (let pass = 0; pass < 12 && dirty; pass += 1) {
        dirty = false;
        tree = expand(createElement(RemoteAccessRow, { kind: "opentunnel", phase: "off", current: false, passwordSet: true }), "root");
        for (const fiber of fibers.values()) {
          const prevCtx = activeCtx;
          activeCtx = fiber;
          for (const effect of fiber.effects.splice(0)) effect();
          activeCtx = prevCtx;
        }
      }
      return tree;
    };

    const row = findElement<{ onClick?: () => void }>(flush(), el => typeof el.props.onClick === "function");
    expect(row).not.toBeNull();
    row!.props.onClick!();
    for (let settle = 0; settle < 10; settle += 1) {
      flush();
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(30_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const fiber of fibers.values()) {
      for (const cleanup of fiber.cleanups.values()) cleanup();
    }
  });
});
