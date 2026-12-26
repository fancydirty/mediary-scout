import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { TmdbEnrichmentRecord, TmdbPersonDetail } from "@media-track/workflow";
import { managedSession } from "../../../../../../lib/sync/v2-access";

let mockAccountId = "acct_default";
let mockDemoMode = false;
let mockEnrichments: TmdbEnrichmentRecord[] = [];
let mockEnrichmentError: Error | null = null;
let mockOnEnrichmentRead: (() => void) | null = null;
let mediaOwner: { signal: AbortSignal; mediaScope: string; start: () => Promise<void>; decision: () => Promise<unknown> } | undefined;
const fetchPersonMock = vi.fn<(accountId: string, personId: number, options?: unknown) => Promise<TmdbPersonDetail | null>>(async () => null);

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn(async () => undefined) };
});

vi.mock("../../../../../../lib/demo-mode", () => ({
  isDemoMode: () => mockDemoMode,
}));

// @ts-expect-error Vitest virtual module
vi.mock("server-only", () => ({}), { virtual: true });

vi.mock("../../../../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => mockAccountId,
  fetchTmdbPersonDetails: (accountId: string, personId: number, options?: unknown) => fetchPersonMock(accountId, personId, options),
  getWorkflowRepository: () => ({
    ...(mediaOwner ? { [managedSession]: mediaOwner } : {}),
    listTmdbEnrichments: async (keys: ReadonlyArray<{ tmdbKind: "movie" | "tv"; tmdbId: number; seasonNumber: number }>) => {
      mockOnEnrichmentRead?.();
      if (mockEnrichmentError) throw mockEnrichmentError;
      return mockEnrichments.filter((row) =>
        keys.some((k) => k.tmdbKind === row.tmdbKind && k.tmdbId === row.tmdbId && k.seasonNumber === row.seasonNumber),
      );
    },
  }),
}));

import { clearPersonDetailCacheForTests, GET, type MediaPersonResponse } from "./route";

const actorDetail: TmdbPersonDetail = {
  id: 901,
  name: "杉田智和",
  originalName: "杉田 智和",
  biography: "日本男性声优。",
  birthday: "1980-10-11",
  placeOfBirth: "埼玉县",
  knownForDepartment: "Acting",
  profilePath: "/actor_901.jpg",
  knownFor: [{ tmdbId: 500, mediaType: "tv", title: "银魂", year: 2006, character: "坂田银时", posterPath: "/g.jpg" }],
};

describe("GET /api/media/[tmdbId]/person/[personId]", () => {
  beforeEach(() => {
    clearPersonDetailCacheForTests();
    mockAccountId = "acct_default";
    mockDemoMode = false;
    mockEnrichmentError = null;
    mockOnEnrichmentRead = null;
    mediaOwner = undefined;
    fetchPersonMock.mockReset();
    fetchPersonMock.mockResolvedValue(actorDetail);
    mockEnrichments = [
      {
        tmdbKind: "tv",
        tmdbId: 42,
        seasonNumber: 0,
        fetchedAt: "2026-12-01T00:00:00.000Z",
        titleData: {
          genres: ["动画"],
          studios: [],
          people: [
            { id: 901, name: "杉田智和", role: "佐佐木", type: "Actor", profilePath: "/actor_901.jpg" },
          ],
        },
      },
    ];
    vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "tmdb");
  });

  it("enforces 401 before checking credits and 403 on mismatched view scope", async () => {
    mockAccountId = "acct_unauthenticated";
    const unauth = await GET(new NextRequest("http://localhost/api/media/42/person/901?t=tv"), {
      params: Promise.resolve({ tmdbId: "42", personId: "901" }),
    });
    expect(unauth.status).toBe(401);
    expect(fetchPersonMock).not.toHaveBeenCalled();

    mockAccountId = "acct_default";
    mediaOwner = {
      mediaScope: "scope-B",
      signal: new AbortController().signal,
      start: async () => {},
      decision: async () => ({ access: { view: "solo" } }),
    };
    const stale = await GET(
      new NextRequest("http://localhost/api/media/42/person/901?t=tv", { headers: { "X-Mediary-View": "scope-A" } }),
      { params: Promise.resolve({ tmdbId: "42", personId: "901" }) },
    );
    expect(stale.status).toBe(403);
    expect(fetchPersonMock).not.toHaveBeenCalled();
  });

  it("refuses arbitrary person IDs not present in this title's verified credits", async () => {
    const res = await GET(new NextRequest("http://localhost/api/media/42/person/999999?t=tv"), {
      params: Promise.resolve({ tmdbId: "42", personId: "999999" }),
    });
    expect(res.status).toBe(404);
    expect(fetchPersonMock).not.toHaveBeenCalled();
  });

  it("fetches once, serves subsequent hits from bounded cache, and isolates scopes", async () => {
    const first = await GET(new NextRequest("http://localhost/api/media/42/person/901?t=tv"), {
      params: Promise.resolve({ tmdbId: "42", personId: "901" }),
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    const firstBody = (await first.json()) as MediaPersonResponse;
    expect(firstBody.source).toBe("fetched");
    expect(firstBody.person.biography).toBe("日本男性声优。");
    expect(firstBody.person.knownFor[0]?.title).toBe("银魂");
    expect(fetchPersonMock).toHaveBeenCalledTimes(1);
    expect(fetchPersonMock).toHaveBeenCalledWith("acct_default", 901, expect.objectContaining({ timeoutMs: 2500 }));

    const second = await GET(new NextRequest("http://localhost/api/media/42/person/901?t=tv"), {
      params: Promise.resolve({ tmdbId: "42", personId: "901" }),
    });
    expect(((await second.json()) as MediaPersonResponse).source).toBe("cached");
    expect(fetchPersonMock).toHaveBeenCalledTimes(1);
    expect(fetchPersonMock).toHaveBeenCalledWith("acct_default", 901, expect.objectContaining({ timeoutMs: 2500 }));
  });

  it("degrades cleanly to credit_only when upstream fails or demo mode is active", async () => {
    fetchPersonMock.mockRejectedValueOnce(new Error("timeout"));
    const fallback = await GET(new NextRequest("http://localhost/api/media/42/person/901?t=tv"), {
      params: Promise.resolve({ tmdbId: "42", personId: "901" }),
    });
    expect(fallback.status).toBe(200);
    expect((await fallback.json()) as MediaPersonResponse).toMatchObject({
      source: "credit_only",
      person: { id: 901, name: "杉田智和", role: "佐佐木", biography: null, knownFor: [] },
    });

    mockDemoMode = true;
    const demo = await GET(new NextRequest("http://localhost/api/media/42/person/901?t=tv"), {
      params: Promise.resolve({ tmdbId: "42", personId: "901" }),
    });
    expect(demo.status).toBe(200);
    expect(((await demo.json()) as MediaPersonResponse).source).toBe("credit_only");
    expect(fetchPersonMock).toHaveBeenCalledTimes(1);
    expect(fetchPersonMock).toHaveBeenCalledWith("acct_default", 901, expect.objectContaining({ timeoutMs: 2500 }));
  });

  it("withholds person details if partition authorization is revoked during fetch", async () => {
    let revoked = false;
    mediaOwner = {
      mediaScope: "scope-A",
      signal: new AbortController().signal,
      start: async () => {},
      decision: async () => ({ access: revoked ? { view: "locked", cause: "expired" } : { view: "solo" } }),
    };
    fetchPersonMock.mockImplementationOnce(async () => {
      revoked = true;
      return actorDetail;
    });
    const res = await GET(
      new NextRequest("http://localhost/api/media/42/person/901?t=tv", { headers: { "X-Mediary-View": "scope-A" } }),
      { params: Promise.resolve({ tmdbId: "42", personId: "901" }) },
    );
    expect(res.status).toBe(402);
    expect(await res.text()).not.toContain("杉田智和");
  });

  it("returns retryable 503 with no-store on repository failure and 403 if scope changed during failure", async () => {
    mockEnrichmentError = new Error("db unavailable");
    const errRes = await GET(new NextRequest("http://localhost/api/media/42/person/901?t=tv"), {
      params: Promise.resolve({ tmdbId: "42", personId: "901" }),
    });
    expect(errRes.status).toBe(503);
    expect(errRes.headers.get("cache-control")).toBe("private, no-store");
    expect(await errRes.json()).toEqual({ error: "repository_unavailable" });
    expect(fetchPersonMock).not.toHaveBeenCalled();

    const ac = new AbortController();
    let currentScope = "scope-A";
    mediaOwner = {
      get mediaScope() {
        return currentScope;
      },
      signal: ac.signal,
      start: async () => {},
      decision: async () => ({ access: { view: "solo" } }),
    };
    mockEnrichmentError = new Error("aborted on switch");
    // Abort/switch partition right as the repository read fails.
    ac.abort();
    currentScope = "scope-B";
    const switchedRes = await GET(
      new NextRequest("http://localhost/api/media/42/person/901?t=tv", { headers: { "X-Mediary-View": "scope-A" } }),
      { params: Promise.resolve({ tmdbId: "42", personId: "901" }) },
    );
    expect(switchedRes.status).toBe(403);
    expect(await switchedRes.json()).toEqual({ error: "partition_changed" });

    // Also test switching mid-flight inside listTmdbEnrichments itself (passes initial header check).
    const ac2 = new AbortController();
    currentScope = "scope-A";
    mediaOwner = {
      get mediaScope() {
        return currentScope;
      },
      signal: ac2.signal,
      start: async () => {},
      decision: async () => ({ access: { view: "solo" } }),
    };
    mockOnEnrichmentRead = () => {
      currentScope = "scope-B";
      ac2.abort();
    };
    const midFlightRes = await GET(
      new NextRequest("http://localhost/api/media/42/person/901?t=tv", { headers: { "X-Mediary-View": "scope-A" } }),
      { params: Promise.resolve({ tmdbId: "42", personId: "901" }) },
    );
    expect(midFlightRes.status).toBe(403);
    expect(await midFlightRes.json()).toEqual({ error: "partition_changed" });
    mockOnEnrichmentRead = null;
    mockEnrichmentError = null;
  });
});
