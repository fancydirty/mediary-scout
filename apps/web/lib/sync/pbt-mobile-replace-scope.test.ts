import { DEFAULT_ACCOUNT_ID, InMemoryWorkflowRepository, type WorkflowRunActivity } from "@media-track/workflow";
import { MOBILE_ACTIVE_RUNS_SETTING_KEY, parseMobileActiveRuns } from "@media-track/workflow/sync";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { loadPrimaryMobileSettings } from "./mobile-snapshots";

vi.mock("server-only", () => ({}));

it("the active phone snapshot never routes a single-episode replacement to the title lock season", async () => {
  const now = "2026-12-12T17:59:22.000Z";
  const accountId = DEFAULT_ACCOUNT_ID;
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 50 }), fc.integer({ min: 1, max: 99 }),
    fc.constantFrom("replace", "fill"), async (season, episode, op) => {
      const repo = new InMemoryWorkflowRepository();
      const row: WorkflowRunActivity = {
        workflowRun: { id: "specific", status: "queued", kind: "replace_request", trackedSeasonId: "ice_s1",
          startedAt: now, finishedAt: null, auditEvents: [] },
        connectedStorageId: "drive-a", seasonNumber: 1,
        title: { id: "ice", title: "冰之城墙", originalTitle: "氷の城壁", aliases: [], tmdbId: 283428, year: 2026, type: "anime" },
      };
      vi.spyOn(repo, "listWorkflowRunActivity").mockResolvedValue([row]);
      const work = { accountId, drive: "drive-a", titleKey: "ice" };
      const read = async () => {
        const settings = await loadPrimaryMobileSettings(repo, accountId, null, Date.parse(now));
        const value = settings.get(MOBILE_ACTIVE_RUNS_SETTING_KEY)!;
        expect(value).not.toContain("private note");
        return parseMobileActiveRuns(value)?.runs[0];
      };
      const tag = "S" + String(season).padStart(2, "0") + "E" + String(episode).padStart(2, "0");
      await repo.createUserMessage({ ...work, id: "msg_order_cue_" + op + "_a", episodeTags: [tag], body: "private note", now });
      await repo.createUserMessage({ ...work, drive: "drive-b", id: "other", episodeTags: ["S01E01"], body: "private note", now });
      expect(await read()).toMatchObject({ seasonNumber: season, status: "queued", phase: "queued" });
      await repo.claimUserMessages({ ...work, runId: "specific", now });
      row.workflowRun.status = "running";
      await repo.createUserMessage({ ...work, id: "different", episodeTags: ["S01E01"], body: "private note", now });
      expect(await read()).toMatchObject({ seasonNumber: season, status: "running" });
      await repo.releaseUserMessages({ runId: "specific", now });
      row.workflowRun.status = "queued";
      expect(await read()).toMatchObject({ seasonNumber: null });
    }), { numRuns: 14 });
});
