import { afterEach, describe, expect, it, vi } from "vitest";
import { PanSouResourceProvider } from "@media-track/workflow";
import { buildPanSouProviderChain, observeHealth, resolveUserPanSouBaseUrl } from "./pansou-chain";

vi.mock("@media-track/workflow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@media-track/workflow")>()),
  isRetiredPanSouBaseUrl: (url: string) => url === "https://retired.example.test",
}));

afterEach(() => vi.unstubAllGlobals());

const healthySnapshot = {
  id: "s1",
  provider: "pansou",
  keyword: "k",
  candidates: [],
  createdAt: "2026-08-06T00:00:00.000Z",
  sourceHealth: { status: "healthy" as const, unhealthySources: [] },
};

describe("buildPanSouProviderChain", () => {
  it.each(["", "  ", "https://retired.example.test"])("does not mount an absent or retired source (%s)", (userBaseURL) => {
    expect(buildPanSouProviderChain({ userBaseURL, allowedTypes: [] })).toBeNull();
  });

  it.each(["http://pansou", "https://search.example.test/"])("mounts only the configured source (%s)", (userBaseURL) => {
    expect(buildPanSouProviderChain({ userBaseURL, allowedTypes: [] })).toBeInstanceOf(PanSouResourceProvider);
  });

  it("reports a failure without falling back to another host", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("connection refused"));
    vi.stubGlobal("fetch", fetch);
    const onSourceHealth = vi.fn();
    const provider = buildPanSouProviderChain({ userBaseURL: "https://search.example.test/", allowedTypes: [], onSourceHealth });
    const result = await provider!.search({ keyword: "k" });
    expect(result.candidates).toEqual([]);
    expect(result.sourceHealth?.status).toBe("unreachable");
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://search.example.test/api/search", expect.anything());
    expect(onSourceHealth).toHaveBeenCalledExactlyOnceWith(false);
  });
});

describe("resolveUserPanSouBaseUrl", () => {
  it("prefers the DB setting over env", () => {
    expect(resolveUserPanSouBaseUrl(" https://search.example.test ", { PANSOU_BASE_URL: "http://pansou" })).toBe("https://search.example.test");
  });

  it("keeps the env tier when the DB setting is blank", () => {
    expect(resolveUserPanSouBaseUrl(null, { PANSOU_BASE_URL: " http://pansou " })).toBe("http://pansou");
  });

  it("returns empty when neither tier is configured", () => {
    expect(resolveUserPanSouBaseUrl(null, {})).toBe("");
  });
});

describe("observeHealth", () => {
  it("returns the original healthy snapshot", async () => {
    const report = vi.fn();
    const wrapped = observeHealth({ search: async () => healthySnapshot }, report);
    expect(await wrapped.search({ keyword: "k" })).toBe(healthySnapshot);
    expect(report).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("reports degraded as usable", async () => {
    const report = vi.fn();
    const wrapped = observeHealth({
      search: async () => ({
        ...healthySnapshot,
        sourceHealth: { status: "degraded", unhealthySources: ["prowlarr"] },
      }),
    }, report);
    await wrapped.search({ keyword: "k" });
    expect(report).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("reports failures and rethrows the original error", async () => {
    const report = vi.fn();
    const boom = new Error("connect ECONNREFUSED");
    const wrapped = observeHealth({ search: async () => { throw boom; } }, report);
    await expect(wrapped.search({ keyword: "k" })).rejects.toBe(boom);
    expect(report).toHaveBeenCalledExactlyOnceWith(false);
  });
});
