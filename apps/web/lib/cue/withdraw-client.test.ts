import { describe, expect, it, vi } from "vitest";
import { shouldReplaceCueHistoryWindow, withdrawCueTurn } from "./withdraw-client";

describe("Cue withdraw reconciliation", () => {
  it.each(["missing target", "HTTP failure", "network failure"] as const)(
    "replaces the local window from the server after %s rather than reporting success", async (outcome) => {
      // Missing/archived means the server may retain the window. A failed request
      // can instead have partially or fully committed the deletion.
      const history = { messages: outcome === "missing target" ? [{ id: "kept" }] : [], threadEpoch: "4" };
      const fetchImpl = vi.fn<typeof fetch>();
      if (outcome === "missing target") fetchImpl.mockResolvedValueOnce(Response.json({ ok: true, action: "withdraw", deletedCount: 0 }));
      else if (outcome === "HTTP failure") fetchImpl.mockResolvedValueOnce(new Response(null, { status: 500 }));
      else fetchImpl.mockRejectedValueOnce(new Error("network error after submit"));
      fetchImpl.mockResolvedValueOnce(Response.json(history));
      await expect(withdrawCueTurn("u1", "drive_a", fetchImpl)).resolves.toEqual({ withdrawn: false, history });
      expect(fetchImpl).toHaveBeenNthCalledWith(2, "/api/cue/history?limit=40&daily=1&w=drive_a", { cache: "no-store" });
    },
  );

  it("confirms only a positive deletion count and leaves failed reloads for polling to retry", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true, action: "withdraw", deletedCount: 2 }))
      .mockRejectedValueOnce(new Error("history temporarily unavailable"));
    await expect(withdrawCueTurn("u2", undefined, fetchImpl)).resolves.toEqual({ withdrawn: true, history: null });
  });

  it("replaces on a cross-tab epoch change even when the segment boundary is unchanged", () => {
    const boundary = { id: "archived", createdAt: "2026-12-03T00:00:00.000Z", rolledAt: "2026-12-04T00:00:00.000Z" };
    const known = { boundaryId: boundary.id, threadEpoch: "1" };
    expect(shouldReplaceCueHistoryWindow(known, { segmentBoundary: boundary, threadEpoch: "2" })).toBe(true);
    expect(shouldReplaceCueHistoryWindow(known, { segmentBoundary: boundary, threadEpoch: "1" })).toBe(false);
    expect(shouldReplaceCueHistoryWindow(known, { segmentBoundary: boundary })).toBe(false);
    expect(shouldReplaceCueHistoryWindow(known, { segmentBoundary: null, threadEpoch: "1" })).toBe(true);
  });
});
