import { setImmediate } from "node:timers/promises";
import fc from "fast-check";
import { expect, it } from "vitest";
import { interpretTool, interpretToolEnd } from "../src/acquisition-v2/activity.js";
import { makeProgressSink } from "../src/acquisition-v2/progress-sink.js";
import type { WorkflowRunProgress } from "../src/domain.js";

it("only counts each verified binding once, never on a start, rejected mark or unbound code", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.record({
          episode: fc.integer({ min: 1, max: 5 }),
          ok: fc.boolean(),
          bound: fc.boolean(),
        }),
        { minLength: 1, maxLength: 12 },
      ),
      async (attempts) => {
        const writes: WorkflowRunProgress[] = [];
        const sink = makeProgressSink({
          workflowRunId: "progress",
          neededHint: 5,
          repository: {
            async updateWorkflowRunProgress(_id, progress) {
              writes.push(progress);
            },
          },
        });
        const confirmed = new Set<string>();
        for (const { episode, ok, bound } of attempts) {
          const code = `S01E0${episode}`;
          const args = bound ? { episodes: [{ code, videoFileIds: ["file"] }] } : { codes: [code] };
          sink({ stage: "start", toolName: "markObtained", args, ...interpretTool("markObtained", args) });
          await setImmediate();
          expect(writes.at(-1)?.obtained).toBe(confirmed.size);
          expect(writes.at(-1)?.activity).not.toMatch(/已确认|已入库/);
          sink({
            stage: "end",
            toolName: "markObtained",
            args,
            ok,
            ...(interpretToolEnd("markObtained", args, { ok }) ?? { phase: "mark", activity: "", silent: true }),
          });
          await setImmediate();
          if (bound && ok) confirmed.add(code);
          expect(writes.at(-1)?.obtained).toBe(confirmed.size);
          expect(writes.at(-1)?.percent).toBeLessThan(100);
        }
      },
    ),
  );
});
