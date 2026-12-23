import type { WorkflowRepository } from "@media-track/workflow";
import type { CinemaRole } from "../sync-types";
import { managedSession } from "./v2-access";

/** Isolate the authorization decision in consumers that do not run a Worker.
 * End-to-end signed grants are covered by test-worker and pbt-sync-origin. */
export function bindTestMembership(repo: WorkflowRepository, role: CinemaRole) {
  let access: { view: string; [key: string]: unknown };
  if (role === "quarantined") {
    access = { view: "locked", cause: "removed" };
  } else if (role === "standalone") {
    access = { view: "solo", scope: "local", cloud: false };
  } else {
    access = { view: "cinema", role, epoch: 1, until: Date.now() + 60000 };
  }
  Object.defineProperty(repo, managedSession, { configurable: true, value: {
    attached: role !== "standalone", role, start: async () => undefined,
    decision: async () => ({ access }), maySchedule: async () => role === "host" || role === "standalone",
  } });
}
