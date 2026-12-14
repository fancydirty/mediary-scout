import { beforeEach, expect, it, vi } from "vitest";
import { createActivityObserver, type ActivitySnapshot } from "../lib/activity-observation";
import type { ActivityActiveRun } from "../lib/activity-view";
import { useActivityPageRefresh } from "./use-activity";

// Exercise the hook's refs and effects, including effect replay. The real
// observation logic consumes the same API snapshots as the persistent shell.
const refresh = vi.fn();
let snapshot: ActivitySnapshot | null;
let cursor = 0;
const refs: { current: unknown }[] = [];
vi.mock("../lib/use-router", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("react", async original => ({
  ...(await original<typeof import("react")>()),
  useContext: () => ({ snapshot }),
  useRef: (initial: unknown) => refs[cursor++] ??= { current: initial },
  useEffect: (effect: () => void) => { effect(); effect(); },
}));
function render(next: ActivitySnapshot | null, pending: string[] = []) {
  snapshot = next;
  cursor = 0;
  useActivityPageRefresh(pending);
}

beforeEach(() => {
  refs.length = 0;
  refresh.mockClear();
});

it("refreshes once when the first activity read has already lost a server-rendered pending title", () => {
  const observe = createActivityObserver();
  const idle = { active: [], recentCompleted: [] };
  render(null, ["movie:9"]);
  render(observe(idle), ["movie:9"]);
  render(observe(idle), ["movie:9"]);
  render(observe(idle));
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("updates in-flight UI without router calls and refreshes once when the job disappears", () => {
  const observe = createActivityObserver();
  const idle = { active: [], recentCompleted: [] };
  render(observe(idle));
  const run = { runId: "r", type: "movie", tmdbId: 9, status: "queued" } as ActivityActiveRun;
  render(observe({ ...idle, active: [run] }));
  render(observe({ ...idle, active: [{ ...run, status: "running" }] }));
  expect(refresh).not.toHaveBeenCalled();
  render(observe(idle));
  render(observe(idle));
  expect(refresh).toHaveBeenCalledTimes(1);
  // Another request finishes while this page is cached. The following poll is
  // identical, but returning to the page must still consume that completion.
  observe({ ...idle, active: [run] });
  observe(idle);
  render(observe(idle));
  expect(refresh).toHaveBeenCalledTimes(2);
});
