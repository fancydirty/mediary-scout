import { describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";

vi.mock("server-only", () => ({}));

import type { CinemaPosterEntry } from "../cinema-library";
import {
  CollectionSpecV3Schema,
  deleteCollection,
  listCollections,
  resolveCollectionLiveStatus,
  upsertCollection,
} from "./collections";

function makePosterEntry(
  overrides: Partial<CinemaPosterEntry> & Pick<CinemaPosterEntry, "tmdbId" | "type" | "title">,
): CinemaPosterEntry {
  return {
    tmdbId: overrides.tmdbId,
    title: overrides.title,
    year: overrides.year ?? 2024,
    type: overrides.type,
    posterPath: overrides.posterPath ?? `/p_${overrides.tmdbId}.jpg`,
    backdropPath: null,
    overview: "",
    state: overrides.state ?? "complete",
    airing: overrides.airing ?? false,
    seasonCount: 1,
    obtainedEpisodes: overrides.obtainedEpisodes ?? (overrides.type === "movie" ? 1 : 8),
    totalAiredEpisodes: 8,
    totalEpisodes: 8,
    releaseDate: "2024-01-01",
  };
}

describe("collections — CollectionSpecV3 round-trip & 3-state live status resolution", () => {
  it("validates CollectionSpecV3, preserves kind='collection' in repository, deduplicates items, and updates/deletes cleanly", async () => {
    const repo = new InMemoryWorkflowRepository();

    const created = await upsertCollection(repo, "acct_1", {
      title: "周末陪家人看",
      description: "轻松高分合家欢",
      items: [
        { tmdbId: 101, mediaType: "movie", title: "寻梦环游记", year: 2017, posterPath: "/coco.jpg" },
        // Duplicate movie:101 should be deduplicated
        { tmdbId: 101, mediaType: "movie", title: "寻梦环游记", year: 2017, posterPath: "/coco.jpg" },
        // Same tmdbId in tv namespace is distinct and kept!
        { tmdbId: 101, mediaType: "tv", title: "万物生灵", year: 2020, posterPath: "/acgas.jpg" },
      ],
    });

    expect(created.slug).toMatch(/^col_[a-f0-9]+$/);
    expect(created.items).toHaveLength(2);

    // Verify underlying MuseSpaceRecord retains kind === "collection" (not flattened to "custom")
    const rawSpaces = await repo.listMuseSpaces("acct_1");
    expect(rawSpaces).toHaveLength(1);
    expect(rawSpaces[0]?.kind).toBe("collection");
    expect(CollectionSpecV3Schema.safeParse(JSON.parse(rawSpaces[0]!.specJson)).success).toBe(true);

    // Creating a second collection with the same Chinese title generates a distinct slug
    const second = await upsertCollection(repo, "acct_1", {
      title: "周末陪家人看",
      items: [{ tmdbId: 202, mediaType: "movie", title: "心灵奇旅", year: 2020 }],
    });
    expect(second.slug).not.toBe(created.slug);

    const listed = await listCollections(repo, "acct_1");
    expect(listed).toHaveLength(2);

    // Update existing collection in-place by slug
    const updated = await upsertCollection(repo, "acct_1", {
      slug: created.slug,
      title: "周末合家欢精选",
      description: "已更新导语",
      items: created.items.slice(0, 1),
    });
    expect(updated.slug).toBe(created.slug);
    expect(updated.title).toBe("周末合家欢精选");
    expect(updated.items).toHaveLength(1);

    // Reject reserved built-in space slugs
    await expect(
      upsertCollection(repo, "acct_1", {
        slug: "tonight",
        title: "非法覆盖",
        items: [{ tmdbId: 1, mediaType: "movie", title: "Test" }],
      }),
    ).rejects.toThrow();

    // Delete by slug
    expect(await deleteCollection(repo, "acct_1", second.slug)).toBe(true);
    expect(await listCollections(repo, "acct_1")).toHaveLength(1);
  });

  it("persists genuine candidate, library title and cached backdrops independently of poster art", async () => {
    const repo = new InMemoryWorkflowRepository();
    const accountId = "acct_1";
    const now = "2026-12-03T10:00:00.000Z";
    const movie = { tmdbId: 101, mediaType: "movie" as const, title: "电影", posterPath: "/poster.jpg" };
    const tv = { tmdbId: 101, mediaType: "tv" as const, title: "剧集", posterPath: "/tv.jpg" };
    const cached = { tmdbId: 202, mediaType: "anime" as const, title: "动画", posterPath: "/anime.jpg" };
    await repo.upsertTmdbEnrichment({ tmdbKind: "tv", tmdbId: cached.tmdbId, seasonNumber: 0, fetchedAt: now,
      titleData: { genres: [], studios: [], people: [], backdropPath: "/anime-cached.jpg" } });
    const title = { ...tv, id: "tmdb_tv_101", type: "tv" as const, originalTitle: tv.title, year: 2026, aliases: [], backdropPath: "/from-library.jpg" };
    const season = { id: `${title.id}_s1`, mediaTitleId: title.id, seasonNumber: 1, status: "active" as const, qualityPreference: "any",
      storageDirectoryId: "dir", totalEpisodes: 1, latestAiredEpisode: 0, latestAiredSource: "metadata" as const };
    await repo.saveWorkflowRunSnapshot({ title, season, accountId, workflowRun: { id: "saved", kind: "type2_init", status: "succeeded",
      trackedSeasonId: season.id, startedAt: now, finishedAt: now, auditEvents: [] }, episodes: [], resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [] });
    const saved = await upsertCollection(repo, accountId, { title: "片单", items: [
      { ...movie, backdropPath: "/movie-candidate.jpg" }, tv, cached,
    ] }, now);
    expect(saved.items.map(item => item.backdropPath)).toEqual(["/movie-candidate.jpg", "/from-library.jpg", "/anime-cached.jpg"]);
    await upsertCollection(repo, accountId, { slug: saved.slug, title: "再次保存", items: [movie, tv, cached] }, now);
    const [reloaded] = await listCollections(repo, accountId);
    expect(reloaded?.items.map(item => [item.posterPath, item.backdropPath])).toEqual([
      ["/poster.jpg", "/movie-candidate.jpg"], ["/tv.jpg", "/from-library.jpg"], ["/anime.jpg", "/anime-cached.jpg"],
    ]);
  });

  it("resolves live 3-state status (playable / acquiring / unowned) with movie vs tv namespace isolation", () => {
    const collections = [
      {
        id: "c_1",
        slug: "col_test",
        title: "测试片单",
        description: "",
        pinned: false,
        updatedAt: "2026-12-02T00:00:00Z",
        items: [
          { tmdbId: 500, mediaType: "movie" as const, title: "已入库电影", year: 2023, posterPath: null },
          { tmdbId: 600, mediaType: "tv" as const, title: "正在获取剧集", year: 2024, posterPath: "/s.jpg" },
          { tmdbId: 500, mediaType: "tv" as const, title: "同名ID未入库剧集", year: 2022, posterPath: "/u.jpg" },
        ],
      },
    ];

    const libraryEntries: CinemaPosterEntry[] = [
      makePosterEntry({
        tmdbId: 500,
        type: "movie",
        title: "已入库电影",
        state: "complete",
        obtainedEpisodes: 1,
        posterPath: "/backfilled.jpg",
      }),
    ];

    const [view] = resolveCollectionLiveStatus(
      collections,
      libraryEntries,
      new Set(["tv:600"]),
    );

    expect(view?.playableCount).toBe(1);
    expect(view?.acquiringCount).toBe(1);
    expect(view?.unownedCount).toBe(1);
    expect(view?.items[0]?.liveStatus).toBe("playable");
    expect(view?.items[0]?.posterPath).toBe("/backfilled.jpg");
    expect(view?.items[1]?.liveStatus).toBe("acquiring");
    expect(view?.items[2]?.liveStatus).toBe("unowned");
  });
});
