import fc from "fast-check";
import { expect, it } from "vitest";
import { activityStage } from "./activity-stage";

it("reports the actual stage after backtracking and only verified counts, without exposing a guessed total", () => {
  fc.assert(
    fc.property(fc.integer({ min: -10, max: 101 }), fc.integer({ min: 0, max: 500 }), (percent, obtained) => {
      const progress = { phase: "search", percent, obtained, needed: 18, activity: "untrusted", updatedAt: "" };
      const stage = activityStage(progress, false)!;
      expect(stage.label).toBe("查找片源");
      expect(stage.verified).toBe(obtained ? `已核实 ${obtained} 集` : "");
      expect(activityStage(progress, true)?.verified).toBe("");
      expect(stage.percent).toBe(percent > 0 ? Math.min(99, percent) : null);
    }),
  );
  expect(activityStage(null, false)).toBeNull();
});
