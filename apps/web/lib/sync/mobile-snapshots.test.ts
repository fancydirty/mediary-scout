import { DEFAULT_ACCOUNT_ID, InMemoryWorkflowRepository, type NotificationEvent } from "@media-track/workflow";
import { MOBILE_FEED_DIGEST_SETTING_KEY, parseMobileFeedDigest } from "@media-track/workflow/sync";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { loadPrimaryMobileSettings } from "./mobile-snapshots";

vi.mock("server-only", () => ({}));

it("bounds UTF-8/JSON-escaped digest size and keeps idle output stable across clock and repository order", async () => {
  const now = Date.parse("2026-12-12T04:00:00.000Z");
  const createdAt = new Date(now - 60_000).toISOString();
  const utf8 = new TextEncoder();
  const repo = new InMemoryWorkflowRepository();
  const accountId = DEFAULT_ACCOUNT_ID;
  const read = vi.spyOn(repo, "listNotifications");
  await fc.assert(fc.asyncProperty(fc.constantFrom("电影", "🎬👩‍🚀", '"a\\b"', "转存"), fc.integer({ min: 60, max: 90 }), async (prefix, count) => {
    const notifications = Array.from({ length: count }, (_, i): NotificationEvent => {
      const failed = i % 3 === 0;
      const title = `${prefix.repeat(170)} ${i}`;
      const lines = [`${prefix.repeat(400)} ${i}`];
      return { id: `notice-${i}`, workflowRunId: `run-${i}`, title, body: lines[0]!, createdAt,
        kind: failed ? "transfer_failed" : "movie_acquired", report: { tmdbId: i + 1, mediaType: "movie", titleName: title, seasonLabel: null,
          status: failed ? "failed" : "acquired", lines, newlyObtained: [], realMissing: [] } };
    });
    read.mockResolvedValue(notifications);
    const first = await loadPrimaryMobileSettings(repo, accountId, null, now);
    read.mockResolvedValue([...notifications].reverse());
    const next = await loadPrimaryMobileSettings(repo, accountId, null, now + 59_000);
    expect(next).toEqual(first);
    const value = first.get(MOBILE_FEED_DIGEST_SETTING_KEY)!;
    expect(utf8.encode(JSON.stringify({ value })).byteLength).toBeLessThan(40_000);
    const digest = parseMobileFeedDigest(value)!;
    expect(digest.generatedAt).toBe(createdAt);
    expect(digest.attention.length).toBeGreaterThan(0);
    expect(digest.attention.length).toBeLessThanOrEqual(20);
    expect(digest.landed.length).toBeGreaterThan(0);
    expect(digest.landed.length).toBeLessThanOrEqual(35);
  }), { numRuns: 20 });
});
