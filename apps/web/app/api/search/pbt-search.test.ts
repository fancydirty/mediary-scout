import { NextRequest } from "next/server";
import fc from "fast-check";
import { beforeEach, expect, it, vi } from "vitest";
import { GET, type DualSearchResponse } from "./route";

const scope = { accountId: "a", connectedStorageId: "disk" };
const states = vi.fn();
const provider = vi.fn();
const active = vi.fn();
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()), connection: async () => undefined,
}));
vi.mock("../../../lib/demo-mode", () => ({ isDemoMode: () => false }));
vi.mock("../../../lib/search-page", () => ({ getSearchView: (q: string, w: string) => provider(q, w) }));
vi.mock("../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => scope.accountId,
  resolveGlobalWorkspace: async (w: string) => ({ ...scope, connectedStorageId: w === "disk" ? "disk" : null }),
  ensureDemoSeeded: async () => undefined,
  getWorkflowRepository: () => ({ listTrackedSeasonStates: states }),
}));
vi.mock("../../../lib/library-catalog", () => ({
  getLibraryWall: async () => [], getInProgressTitles: (w: string) => active(w),
}));

async function search(q: string, w = "disk"): Promise<DualSearchResponse> {
  const res = await GET(new NextRequest("https://example.test/api/search?" + new URLSearchParams({ q, w })));
  expect(res.status).toBe(200);
  return res.json();
}

function local(id: number, seasonNumber: number, type = "anime") {
  return {
    title: { tmdbId: id, title: "冰之城墙", originalTitle: "氷の城壁", aliases: ["The Ice Wall"], type, year: 2026, posterPath: null },
    season: { seasonNumber },
  };
}
function remote(id: number, mediaType = "tv") {
  return { id: mediaType + id, tmdbId: id, mediaType, title: "冰之城墙", year: 2026, posterPath: "/ice.jpg",
    overview: "", seasonNumbers: [1], action: { state: "can_request", label: "获取", disabled: false } };
}

beforeEach(() => {
  vi.resetAllMocks();
  provider.mockResolvedValue({ state: "ready", candidates: [] });
  states.mockResolvedValue([]);
  active.mockResolvedValue([]);
});

it("searches local names, original names and aliases in scope even during a TMDB outage", async () => {
  provider.mockResolvedValue({ state: "provider_error", candidates: [], providerError: "offline" });
  states.mockResolvedValue([local(5, 2), local(5, 1)]);
  for (const q of ["城墙", "氷の城壁", "ice wall"]) {
    const result = await search(q);
    expect(result.providerError).toBe("offline");
    expect(result.external).toMatchObject([{ tmdbId: 5, mediaType: "tv", title: "冰之城墙", seasonNumbers: [1, 2],
      inLibrary: true, actionDisabled: true }]);
    expect(states).toHaveBeenCalledWith(scope);
    expect(active).toHaveBeenCalledWith("disk");
  }
});

it("keeps both TMDB namespaces and every local season once, independent of remote rank and drive duplicates", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 50, max: 1000000 }), fc.integer({ min: 0, max: 16 }),
    fc.array(fc.integer({ min: 1, max: 9 }), { minLength: 1, maxLength: 10 }), async (id, rank, seasons) => {
      states.mockResolvedValue([local(id, 2), ...seasons.map(n => local(id, n))]);
      const others = Array.from({ length: rank }, (_, i) => remote(i + 1));
      provider.mockResolvedValue({ state: "ready", candidates: [remote(id, "movie"), ...others, remote(id), remote(id)] });
      const { external } = await search("冰之城墙");
      expect(external[0]).toMatchObject({ tmdbId: id, mediaType: "tv", inLibrary: true,
        seasonNumbers: [...new Set([2, ...seasons])].sort((a, b) => a - b) });
      expect(external.filter(row => row.tmdbId === id)).toMatchObject([
        { mediaType: "tv", inLibrary: true }, { mediaType: "movie", inLibrary: false, actionState: "can_request" },
      ]);
    }), { numRuns: 32 });
});

it("never widens a missing explicit drive and never claims a catalog match on unrelated text", async () => {
  states.mockResolvedValue([local(5, 2)]);
  expect((await search("冰之城墙", "unknown")).external).toEqual([]);
  expect(states).not.toHaveBeenCalled();
  expect(provider).not.toHaveBeenCalled();
  expect((await search("千与千寻")).external).toEqual([]);
});

it("refreshes only the requested local keys without rerunning external search", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 999999 }), async id => {
    states.mockResolvedValue([local(id, 3), local(id, 2), local(id + 1, 1)]);
    active.mockResolvedValue([{ tmdbId: id, type: "movie", status: "running" }]);
    const url = new URL("https://example.test/api/search?w=disk");
    url.searchParams.append("status", `movie:${id}`);
    url.searchParams.append("status", `tv:${id}`);
    const res = await GET(new NextRequest(url));
    expect(await res.json()).toEqual([
      { id: `movie:${id}`, inLibrary: false, acquisitionStatus: "running" },
      { id: `tv:${id}`, inLibrary: true, libraryType: "anime", seasonNumbers: [2, 3] },
    ]);
    expect(provider).not.toHaveBeenCalled();
    expect(states).toHaveBeenCalledWith(scope);
    expect(active).toHaveBeenCalledWith("disk");
  }), { numRuns: 12 });
});

it("never widens unknown drives or accepts unbounded local status batches", async () => {
  const read = (query: string) => GET(new NextRequest("https://example.test/api/search?" + query));
  expect((await read("status=movie:23&w=unknown")).status).toBe(404);
  expect((await read("status=movie:0")).status).toBe(400);
  expect((await read(Array.from({ length: 33 }, (_, i) => `status=movie:${i + 1}`).join("&"))).status).toBe(400);
  expect(states).not.toHaveBeenCalled();
  expect(active).not.toHaveBeenCalled();
  expect(provider).not.toHaveBeenCalled();
});
