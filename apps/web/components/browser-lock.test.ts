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

const routerRefresh = vi.fn();
vi.mock("../lib/use-router", () => ({ useRouter: () => ({ refresh: routerRefresh }) }));

import {
  _resetBrowserLockTransitionsForTest,
  beginBrowserSessionTransition,
  BrowserLock,
  lockBrowser,
} from "./browser-lock";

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

function render(sessionKey: string | null, expiresAt: string | null, child: ReactNode = createElement("form", { id: "draft" })) {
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
    routerRefresh.mockReset();
    vi.useFakeTimers();
  });
  afterEach(() => {
    unmount();
    _resetBrowserLockTransitionsForTest();
    effects.length = 0;
    slots.length = 0;
    index = 0;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps the same shell but installs lock listeners only while LAN login is active", () => {
    const { win, doc } = setupBrowserEnv();
    const draft = createElement("form");
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    expect(findChildWrapper(render(null, null, draft))?.props.children).toBe(draft);
    expect(FakeChannel.instances.filter(c => c.name.startsWith("mediary:browser-lock:"))).toHaveLength(0);
    vi.advanceTimersByTime(60_000);
    expect(network).not.toHaveBeenCalled();
    expect(findChildWrapper(render("key", new Date(Date.now() + 3600_000).toISOString(), draft))?.props.children).toBe(draft);
    expect(FakeChannel.instances.filter(c => c.name.startsWith("mediary:browser-lock:"))).toHaveLength(1);
    render(null, null, draft);
    win.dispatchEvent(new Event("pagehide"));
    expect(doc.documentElement.dataset.browserHidden).toBeUndefined();
    expect(FakeChannel.instances.every(c => c.closed)).toBe(true);
  });

  it("covers a returning tab until the current session is confirmed, even if an old poll succeeds", async () => {
    const { win, doc, replace } = setupBrowserEnv();
    const key = "r".repeat(43);
    const expires = new Date(Date.now() + 3600_000).toISOString();
    const waiting: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(done => waiting.push(done))));
    render(key, expires);
    vi.advanceTimersByTime(60_000);
    win.dispatchEvent(new Event("pagehide"));
    expect(doc.documentElement.dataset.browserHidden).toBe("true");
    win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    expect(waiting).toHaveLength(2);
    waiting[0]!(Response.json({ key }));
    await Promise.resolve();
    expect(doc.documentElement.dataset.browserHidden).toBe("true");
    waiting[1]!(Response.json({ key: "replacement" }));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/login?locked=1"));
    expect(findChildWrapper(render(key, expires))).toBeNull();
  });

  it("hides and inerts portal overlays while keeping edited page drafts mounted across retry, and ignores late lock retries", async () => {
    const { doc } = setupBrowserEnv();
    const key = "b".repeat(43);
    const expires = new Date(Date.now() + 3600_000).toISOString();
    const attrs = new Map<string, string>();
    const portal = {
      role: "dialog",
      hidden: false,
      inert: false,
      getAttribute: (name: string) => attrs.get(name) ?? null,
      setAttribute: (name: string, value: string) => { attrs.set(name, value); },
      removeAttribute: (name: string) => { attrs.delete(name); },
    };
    const escSpy = vi.fn();
    doc.addEventListener("keydown", escSpy);
    Object.assign(doc, { querySelectorAll: () => [portal] });
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({ key }));
    vi.stubGlobal("fetch", fetchMock);
    const editedDraft = createElement("input", { id: "edited-field", defaultValue: "unsaved text" });
    render(key, expires, editedDraft);
    vi.advanceTimersByTime(60_000);
    await vi.waitFor(() => expect(findByText(render(key, expires, editedDraft), "暂时无法确认访问状态")).toBe(true));
    const hiddenWrapper = findChildWrapper(render(key, expires, editedDraft));
    expect(hiddenWrapper?.props.hidden).toBe(true);
    expect(hiddenWrapper?.props.inert).toBe(true);
    expect(hiddenWrapper?.props.children).toBe(editedDraft);
    expect(portal.hidden).toBe(true);
    expect(portal.inert).toBe(true);
    expect(attrs.get("aria-hidden")).toBe("true");
    if (typeof KeyboardEvent === "function") expect(escSpy).toHaveBeenCalled();

    // Retry recovers the exact same edited page draft and restores portal attributes
    findButton(render(key, expires, editedDraft), "重试")?.();
    await vi.waitFor(() => expect(findChildWrapper(render(key, expires, editedDraft))?.props.hidden).toBe(false));
    expect(findChildWrapper(render(key, expires, editedDraft))?.props.children).toBe(editedDraft);
    expect(portal.hidden).toBe(false);
    expect(portal.inert).toBe(false);
    expect(attrs.has("aria-hidden")).toBe(false);

    const peer = new FakeChannel("mediary:browser-lock:" + key);
    peer.postMessage("locked");
    peer.postMessage("retry");
    expect(findByText(render(key, expires, editedDraft), "此浏览器已锁定")).toBe(true);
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

  it("resets unreachable phase, verification callback, and hidden portals when LAN auth is disabled (null session)", async () => {
    const { doc } = setupBrowserEnv();
    const key = "u".repeat(43);
    const expires = new Date(Date.now() + 3600_000).toISOString();
    const attrs = new Map<string, string>();
    const portal = {
      role: "dialog",
      hidden: false,
      inert: false,
      getAttribute: (name: string) => attrs.get(name) ?? null,
      setAttribute: (name: string, value: string) => { attrs.set(name, value); },
      removeAttribute: (name: string) => { attrs.delete(name); },
    };
    Object.assign(doc, { querySelectorAll: () => [portal] });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("offline")));
    const draft = createElement("form", { id: "settings-draft" });

    render(key, expires, draft);
    vi.advanceTimersByTime(60_000);
    await vi.waitFor(() => expect(findByText(render(key, expires, draft), "暂时无法确认访问状态")).toBe(true));
    expect(portal.hidden).toBe(true);
    expect(portal.inert).toBe(true);
    expect(attrs.get("aria-hidden")).toBe("true");

    // LAN auth disabled or password cleared -> refreshed layout renders null session
    const recovered = render(null, null, draft);
    expect(findByText(recovered, "暂时无法确认访问状态")).toBe(false);
    const wrapper = findChildWrapper(recovered);
    expect(wrapper?.props.hidden).toBe(false);
    expect(wrapper?.props.inert).toBeUndefined();
    expect(wrapper?.props.children).toBe(draft);
    expect(portal.hidden).toBe(false);
    expect(portal.inert).toBe(false);
    expect(attrs.has("aria-hidden")).toBe(false);
  });

  it("invalidates in-flight polls and suppresses periodic/visibility checks during LAN session renewal until refreshed key arrives", async () => {
    const { doc, replace } = setupBrowserEnv();
    const oldKey = "a".repeat(43);
    const newKey = "b".repeat(43);
    const expires = new Date(Date.now() + 3600_000).toISOString();
    const pendingPolls: Array<(res: Response) => void> = [];
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => pendingPolls.push(resolve)));
    vi.stubGlobal("fetch", fetchMock);

    render(oldKey, expires);
    // Start an overlapping background poll right before password rotation
    vi.advanceTimersByTime(60_000);
    expect(pendingPolls).toHaveLength(1);

    const transition = beginBrowserSessionTransition();
    // In-flight poll completes with 401 (old session revoked) or replacement key while rotation is in progress
    pendingPolls[0]!(new Response(JSON.stringify({ key: newKey }), { status: 200 }));
    await Promise.resolve();
    expect(replace).not.toHaveBeenCalled();

    // Periodic and visibility checks while request is in flight are suppressed
    vi.advanceTimersByTime(60_000);
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(doc.documentElement.dataset.browserHidden).toBeUndefined();
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Password request succeeds and commits transition while router.refresh() is still in flight
    transition.commit();
    vi.advanceTimersByTime(10_000);
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();

    // router.refresh() delivers the replacement sessionKey -> monitoring resumes cleanly
    render(newKey, expires);
    vi.advanceTimersByTime(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    pendingPolls[1]!(new Response(JSON.stringify({ key: newKey }), { status: 200 }));
    await Promise.resolve();
    expect(replace).not.toHaveBeenCalled();

    // Later real revocation of newKey still locks the browser
    vi.advanceTimersByTime(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    pendingPolls[2]!(new Response(null, { status: 401 }));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/login?locked=1"));
  });

  it("notifies sibling tabs via BroadcastChannel to pause old session checks and refresh in place on LAN renewal", () => {
    const { replace } = setupBrowserEnv();
    const oldKey = "s".repeat(43);
    const expires = new Date(Date.now() + 3600_000).toISOString();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(oldKey, expires);
    vi.advanceTimersByTime(50_000);
    const peerTransition = new FakeChannel("mediary:browser-session-transition");
    peerTransition.postMessage({ kind: "pause", supersededKey: oldKey });
    // Crosses the 60s periodic poll boundary while still inside the 15s peer pause window
    vi.advanceTimersByTime(12_000);
    expect(fetchMock).not.toHaveBeenCalled();

    peerTransition.postMessage({ kind: "commit", supersededKey: oldKey });
    expect(routerRefresh).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
  });

  it("recovers verification via watchdog if a peer tab closes after broadcasting pause without commit or resume", async () => {
    const { replace } = setupBrowserEnv();
    const oldKey = "w".repeat(43);
    const expires = new Date(Date.now() + 3600_000).toISOString();
    const fetchMock = vi.fn(async () => new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    render(oldKey, expires);
    const peerTransition = new FakeChannel("mediary:browser-session-transition");
    peerTransition.postMessage({ kind: "pause", supersededKey: oldKey });
    peerTransition.close();

    vi.advanceTimersByTime(14_999);
    expect(fetchMock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/login?locked=1"));
  });
});
