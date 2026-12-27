import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import AppError from "../error";
import {
  CHUNK_RELOAD_KEY,
  clearStaleBuildReloadMark,
  isStaleBuildError,
  tryReloadOnceForStaleBuild,
} from "../../lib/stale-build-error";

const mocked = vi.hoisted(() => ({
  getHasSpaceAttention: vi.fn<(storageId?: string) => Promise<boolean>>(),
  loadCueHistoryData: vi.fn<(opts: { storageId?: string; daily?: boolean; allowProxyStreams?: boolean }) => Promise<unknown>>(),
  listConnectedStorages: vi.fn<() => Promise<Array<{ id: string; providerUid: string }>>>(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ connection: async () => undefined }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => "acct_default",
  getWorkflowRepository: () => ({ listConnectedStorages: mocked.listConnectedStorages }),
  isRemoteRequest: () => false,
}));
vi.mock("../../lib/tailnet-media", () => ({ allowsTailnetMedia: () => false }));
vi.mock("../../lib/cinema-library", () => ({ getHasSpaceAttention: mocked.getHasSpaceAttention }));
vi.mock("../../lib/cue/history-loader", () => ({ loadCueHistoryData: mocked.loadCueHistoryData }));
vi.mock("../../components/cinema-shell", () => ({
  CinemaShell: ({ children, storageId, hasSpaceAttention }: { children: unknown; storageId?: string; hasSpaceAttention?: boolean }) =>
    createElement("div", { "data-shell-storage": storageId ?? "", "data-attention": String(!!hasSpaceAttention) }, children as never),
}));
vi.mock("../../components/cue/cue-chat-client", () => ({
  CueChatClient: ({ storageId }: { storageId?: string }) =>
    createElement("div", { "data-client-storage": storageId ?? "" }),
}));

import CuePage from "./page";

describe("/cue invalid ?w= handling and root error boundary", () => {
  beforeEach(() => {
    mocked.getHasSpaceAttention.mockReset().mockRejectedValue(new Error("drive missing"));
    mocked.loadCueHistoryData.mockReset().mockResolvedValue({ messages: [] });
    mocked.listConnectedStorages.mockReset().mockResolvedValue([
      { id: "cs_real", providerUid: "uid_real" },
    ]);
  });

  it("drops invalid/stale ?w= params and catches getHasSpaceAttention rejections without crashing", async () => {
    const pageEl = CuePage({ searchParams: Promise.resolve({ w: "nonexistent" }) });
    const suspenseProps = pageEl.props as { children: { type: (p: unknown) => Promise<unknown>; props: unknown } };
    const rendered = await suspenseProps.children.type(suspenseProps.children.props);
    const html = renderToStaticMarkup(rendered as never);

    expect(mocked.getHasSpaceAttention).toHaveBeenCalledWith(undefined);
    expect(mocked.loadCueHistoryData).toHaveBeenCalledWith({
      storageId: undefined,
      daily: true,
      allowProxyStreams: true,
    });
    expect(html).toContain('data-shell-storage=""');
    expect(html).toContain('data-client-storage=""');
    expect(html).toContain('data-attention="false"');
  });

  it("detects stale build errors, guards sessionStorage failures, prevents infinite reloads past cooldown, and resets on healthy load", () => {
    for (const err of [
      Object.assign(new Error("boom"), { name: "ChunkLoadError" }),
      new Error("Loading chunk 42 failed."),
      new Error("Failed to fetch dynamically imported module: /_next/static/chunk.js"),
      new Error("Failed to find Server Action \"abc\""),
      new Error("Server Action \"40abc123\" was not found on the server."),
      new Error("Server Action was not found on the server"),
    ]) {
      expect(isStaleBuildError(err), err.message).toBe(true);
    }
    expect(isStaleBuildError(new Error("ordinary render error"))).toBe(false);

    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    const reload = vi.fn();
    const err = new Error("Loading chunk 99 failed.");

    // Missing/null storage must NOT reload unconditionally.
    expect(tryReloadOnceForStaleBuild(err, { storage: null, reload, now: 1_000, pathname: "/cue" })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(0);

    // Throwing window.sessionStorage getter must NOT throw or reload.
    const hadWindow = "window" in globalThis;
    const prevWindow = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        get sessionStorage() {
          throw new DOMException("Access denied", "SecurityError");
        },
        location: { pathname: "/cue", reload },
      },
    });
    try {
      expect(tryReloadOnceForStaleBuild(err, { reload, now: 1_000, pathname: "/cue" })).toBe(false);
      expect(reload).toHaveBeenCalledTimes(0);
    } finally {
      if (hadWindow) Object.defineProperty(globalThis, "window", { configurable: true, value: prevWindow });
      else delete (globalThis as { window?: unknown }).window;
    }

    expect(tryReloadOnceForStaleBuild(err, { storage, reload, now: 1_000, pathname: "/cue" })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(store.get(CHUNK_RELOAD_KEY)!)).toMatchObject({
      signature: "/cue|Error:Loading chunk 99 failed.",
      at: 1_000,
    });

    // Second hit inside cooldown must NOT loop reload.
    expect(tryReloadOnceForStaleBuild(err, { storage, reload, now: 10_000, pathname: "/cue" })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // Same path + error after cooldown MUST still NOT loop reload infinitely.
    expect(tryReloadOnceForStaleBuild(err, { storage, reload, now: 35_000, pathname: "/cue" })).toBe(false);
    expect(tryReloadOnceForStaleBuild(err, { storage, reload, now: 120_000, pathname: "/cue" })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // A different error/path after cooldown may attempt one reload.
    expect(tryReloadOnceForStaleBuild(new Error("Loading chunk 100 failed."), { storage, reload, now: 120_000, pathname: "/cue" })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);

    // Clearing the mark on a healthy page load allows future stale-build recovery.
    clearStaleBuildReloadMark(storage);
    expect(store.has(CHUNK_RELOAD_KEY)).toBe(false);
    expect(tryReloadOnceForStaleBuild(err, { storage, reload, now: 125_000, pathname: "/cue" })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(3);

    const html = renderToStaticMarkup(createElement(AppError, { error: err }));
    expect(html).toContain("页面暂时加载失败");
    expect(html).toContain("页面加载遇到问题，请刷新重试或返回片库。");
    expect(html).toContain("刷新重试");
    expect(html).not.toMatch(/TMDB|未配置代理|国内网络/);
  });
});
