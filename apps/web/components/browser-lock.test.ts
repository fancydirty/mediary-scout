import { createElement, isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { BrowserLock, lockBrowser } from "./browser-lock";

class FakeEventTarget {
  private listeners = new Map<string, Set<EventListener>>();
  addEventListener(type: string, cb: EventListener) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }
  removeEventListener(type: string, cb: EventListener) {
    this.listeners.get(type)?.delete(cb);
  }
  dispatchEvent(event: Event) {
    for (const cb of this.listeners.get(event.type) ?? []) cb(event);
    return true;
  }
}

class FakeChannel {
  static instances: FakeChannel[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;
  posted: unknown[] = [];
  constructor(public readonly name: string) {
    FakeChannel.instances.push(this);
  }
  postMessage(data: unknown) {
    if (this.closed) throw new DOMException("Channel is closed", "InvalidStateError");
    this.posted.push(data);
    for (const other of FakeChannel.instances) {
      if (other !== this && !other.closed && other.name === this.name) {
        other.onmessage?.({ data } as MessageEvent);
      }
    }
  }
  close() {
    this.closed = true;
  }
}

function setupBrowserEnv() {
  const win = new FakeEventTarget();
  const doc = new FakeEventTarget() as FakeEventTarget & {
    hidden: boolean;
    documentElement: { dataset: Record<string, string> };
  };
  doc.hidden = false;
  doc.documentElement = { dataset: {} };
  const store = new Map<string, string>();
  const replace = vi.fn();
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };
  Object.assign(win, { localStorage, location: { replace } });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("location", { replace });
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  return { win, doc, store, replace };
}

function render(sessionKey: string, expiresAt: string, child: ReactNode = createElement("form", { id: "draft" })) {
  index = 0;
  const tree = BrowserLock({ sessionKey, expiresAt, children: child });
  for (const effect of effects.splice(0)) effect();
  return tree;
}

function unmount() {
  for (const cleanup of cleanups.values()) cleanup();
  cleanups.clear();
}

function findByText(node: ReactNode, text: string): boolean {
  if (typeof node === "string") return node.includes(text);
  if (Array.isArray(node)) return node.some((n) => findByText(n, text));
  if (!isValidElement<{ children?: ReactNode }>(node)) return false;
  return findByText(node.props.children, text);
}

function findChildWrapper(tree: ReactNode) {
  if (!isValidElement<{ children?: ReactNode }>(tree)) return null;
  const kids = Array.isArray(tree.props.children) ? tree.props.children : [tree.props.children];
  return kids.find(
    (k): k is React.ReactElement<{ hidden?: boolean; inert?: boolean; style?: { display?: string }; children?: ReactNode }> =>
      isValidElement(k) && k.type === "div",
  ) ?? null;
}

function findButton(node: ReactNode, label: string): (() => void) | null {
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findButton(n, label);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement<{ onClick?: () => void; children?: ReactNode }>(node)) return null;
  if (node.props.onClick && findByText(node.props.children, label)) return node.props.onClick;
  return findButton(node.props.children, label);
}

describe("BrowserLock", () => {
  beforeEach(() => {
    FakeChannel.instances = [];
    vi.useFakeTimers();
  });
  afterEach(() => {
    unmount();
    effects.length = 0;
    slots.length = 0;
    index = 0;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("transitions a peer tab from locking to retry if the initiator closes before broadcasting completion", () => {
    const env = setupBrowserEnv();
    const key = "k".repeat(43);
    const expires = new Date(Date.now() + 3600_000).toISOString();
    render(key, expires);
    const initiator = new FakeChannel("mediary:browser-lock:" + key);
    initiator.postMessage("locking");
    initiator.close();

    expect(findByText(render(key, expires), "正在锁定此浏览器…")).toBe(true);
    vi.advanceTimersByTime(14_001);
    const after = render(key, expires);
    expect(findByText(after, "暂时无法确认锁定")).toBe(true);
    expect(findButton(after, "重试锁定")).not.toBeNull();
    expect(env.replace).not.toHaveBeenCalled();
  });

  it("keeps the shell mounted, hidden and inert during transient unreachable poll failures", async () => {
    const key = "m".repeat(43);
    setupBrowserEnv();
    const expires = new Date(Date.now() + 3600_000).toISOString();
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ key }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const draft = createElement("form", { id: "unsaved-edit" });
    let tree = render(key, expires, draft);
    const initialWrapper = findChildWrapper(tree);
    expect(initialWrapper?.props.hidden).toBe(false);
    expect(initialWrapper?.props.inert).toBeUndefined();

    // Background poll fails
    vi.advanceTimersByTime(60_000);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    tree = render(key, expires, draft);
    const hiddenWrapper = findChildWrapper(tree);
    expect(hiddenWrapper).not.toBeNull();
    expect(hiddenWrapper?.props.hidden).toBe(true);
    expect(hiddenWrapper?.props.inert).toBe(true);
    expect(hiddenWrapper?.props.children).toBe(draft);
    expect(findByText(tree, "暂时无法确认访问状态")).toBe(true);

    // Retry succeeds -> back to open with the exact same mounted child
    findButton(tree, "重试")?.();
    await vi.waitFor(() => {
      tree = render(key, expires, draft);
      expect(findChildWrapper(tree)?.props.hidden).toBe(false);
    });
    const restoredWrapper = findChildWrapper(tree);
    expect(restoredWrapper?.props.children).toBe(draft);
    expect(findByText(tree, "暂时无法确认访问状态")).toBe(false);
  });

  it("preserves a completed locked result if the effect cleans up before logout resolves", async () => {
    const env = setupBrowserEnv();
    const key = "n".repeat(43);
    const expires = new Date(Date.now() + 3600_000).toISOString();
    let resolveLogout!: (r: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => { resolveLogout = r; })));

    render(key, expires);
    lockBrowser();
    // Unmount closes the BroadcastChannel while logout is still in flight
    unmount();
    resolveLogout(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await vi.waitFor(() => expect(env.store.get("mediary:browser-lock:" + key)).toBe("locked"));
    expect(env.store.get("mediary:browser-lock:" + key)).not.toBe("retry");
  });

  it("treats a 409 sessionKey mismatch on logout as locked without retrying", async () => {
    const env = setupBrowserEnv();
    const key = "p".repeat(43);
    const expires = new Date(Date.now() + 3600_000).toISOString();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({ sessionKey: key });
      return new Response(JSON.stringify({ ok: false, mismatch: true }), { status: 409 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(key, expires);
    lockBrowser();
    await vi.waitFor(() => expect(env.replace).toHaveBeenCalledWith("/login?locked=1"));
    expect(env.store.get("mediary:browser-lock:" + key)).toBe("locked");
  });
});
