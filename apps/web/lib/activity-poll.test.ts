import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_CHANGE_EVENT, type ActivitySnapshot } from "./activity-observation";
import { ACTIVITY_REFRESH_EVENT, CATALOG_CHANGE_EVENT, startActivityPoll } from "./activity-poll";

const idle = { active: [], recentCompleted: [] };
const run = { runId: "parent", type: "movie", tmdbId: 42, status: "running" };
const running = { active: [run], recentCompleted: [] };
const fetchActivity = vi.fn<typeof fetch>();
let page: EventTarget & { hidden: boolean };
let snapshots: ActivitySnapshot[];
let stop: () => void;

function visibility(hidden: boolean) {
  page.hidden = hidden;
  page.dispatchEvent(new Event("visibilitychange"));
}
function refresh(requestKey?: string) {
  window.dispatchEvent(new CustomEvent(ACTIVITY_REFRESH_EVENT, { detail: { requestKey } }));
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchActivity.mockReset();
  snapshots = [];
  page = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("fetch", fetchActivity);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", page);
});

afterEach(() => {
  stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("visible activity polling", () => {
  it("notifies the existing library and sheet once after an external playback change without creating another poll", async () => {
    const changed = vi.fn();
    window.addEventListener(CATALOG_CHANGE_EVENT, changed);
    let catalogRevision = 0;
    fetchActivity.mockImplementation(async () => Response.json({ ...idle, catalogRevision }));
    stop = startActivityPoll(undefined, s => snapshots.push(s), true);
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).not.toHaveBeenCalled();
    visibility(true);
    catalogRevision += 3;
    visibility(false);
    await vi.advanceTimersByTimeAsync(18000);
    expect(changed).toHaveBeenCalledOnce();
    expect(fetchActivity).toHaveBeenCalledTimes(3);
  });
  it("reconciles immediately on return, never polls while hidden, and emits once for a child receipt", async () => {
    const changes = vi.fn();
    window.addEventListener(ACTIVITY_CHANGE_EVENT, changes);
    const done = { active: [], recentCompleted: [{ workflowRunId: "parent_s1", status: "complete" }] };
    fetchActivity.mockResolvedValueOnce(Response.json(running)).mockImplementation(async () => Response.json(done));
    stop = startActivityPoll(undefined, s => snapshots.push(s), true);
    await vi.advanceTimersByTimeAsync(0);
    visibility(true);
    await vi.advanceTimersByTimeAsync(160000);
    expect(fetchActivity).toHaveBeenCalledTimes(1);
    visibility(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchActivity).toHaveBeenCalledTimes(2);
    expect(snapshots.at(-1)).toMatchObject({ completed: true, changedKeys: ["movie:42"], completionRevision: 1 });
    await vi.advanceTimersByTimeAsync(36000);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(fetchActivity).toHaveBeenCalledTimes(4);
    stop();
    visibility(false);
    refresh();
    await vi.advanceTimersByTimeAsync(36000);
    expect(fetchActivity).toHaveBeenCalledTimes(4);
  });

  it("retains a hidden local request when the next visible read fails, and discards late aborted responses", async () => {
    let resolve!: (response: Response) => void;
    fetchActivity.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }))
      .mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(Response.json(idle));
    stop = startActivityPoll("drive 1", s => snapshots.push(s), true);
    expect(fetchActivity.mock.calls[0]?.[0]).toBe("/api/activity?w=drive%201");
    visibility(true);
    refresh("movie:42");
    expect(fetchActivity.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    visibility(false);
    await vi.advanceTimersByTimeAsync(3500);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ completed: true, changedKeys: ["movie:42"] });
    resolve(Response.json(running));
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshots).toHaveLength(1);
  });

  it("recovers from a stalled request and does not allow it to overwrite a newer snapshot", async () => {
    let resolve!: (response: Response) => void;
    fetchActivity.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }))
      .mockResolvedValueOnce(Response.json(idle));
    stop = startActivityPoll(undefined, s => snapshots.push(s), true);
    await vi.advanceTimersByTimeAsync(18000);
    expect(fetchActivity.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    resolve(Response.json(running));
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.active).toEqual([]);
  });

  it("compares the first poll against initialCatalogRevision when provided", async () => {
    const changed = vi.fn();
    window.addEventListener(CATALOG_CHANGE_EVENT, changed);
    fetchActivity.mockResolvedValueOnce(Response.json({ ...idle, catalogRevision: 2 }))
      .mockResolvedValueOnce(Response.json({ ...idle, catalogRevision: 2 }));
    stop = startActivityPoll(undefined, s => snapshots.push(s), true, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(18000);
    expect(changed).toHaveBeenCalledOnce();
  });

  it("reconciles once when establishing the baseline after starting hidden or failing the initial poll", async () => {
    const changed = vi.fn();
    window.addEventListener(CATALOG_CHANGE_EVENT, changed);
    page.hidden = true;
    fetchActivity.mockResolvedValueOnce(Response.json({ ...idle, catalogRevision: 5 }))
      .mockResolvedValueOnce(Response.json({ ...idle, catalogRevision: 5 }));
    stop = startActivityPoll(undefined, s => snapshots.push(s), true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(fetchActivity).not.toHaveBeenCalled();
    visibility(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(18000);
    expect(changed).toHaveBeenCalledOnce();
    stop();

    changed.mockClear();
    fetchActivity.mockReset();
    fetchActivity.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ...idle, catalogRevision: 9 }))
      .mockResolvedValueOnce(Response.json({ ...idle, catalogRevision: 9 }));
    stop = startActivityPoll(undefined, s => snapshots.push(s), true);
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(18000);
    expect(changed).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(18000);
    expect(changed).toHaveBeenCalledOnce();
  });
});
