import type { ActivityActiveRun, ActivityView } from "./activity-view";

export const ACTIVITY_CHANGE_EVENT = "mediary:activity-change";

export function activityKey(type: ActivityActiveRun["type"], tmdbId: number) {
  return `${type === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

// Match getInProgressTitles: replacements stay on the existing library card.
// A running duplicate wins over a queued one across seasons or drives.
export function libraryActivityRuns(active: ActivityActiveRun[], storageId?: string) {
  const byTitle = new Map<string, ActivityActiveRun>();
  for (const run of active) {
    if (run.kind === "replace_request" || (storageId && run.connectedStorageId !== storageId)) continue;
    const key = activityKey(run.type, run.tmdbId);
    if (!byTitle.has(key) || run.status === "running") byTitle.set(key, run);
  }
  return [...byTitle.values()];
}

export interface ActivityChange {
  completed: boolean;
  changedKeys: string[];
  activeKeys: string[];
  unidentified: boolean;
}

export interface ActivitySnapshot extends ActivityView, ActivityChange {
  sessionIds: ReadonlySet<string>;
  completionRevision: number;
}

// Notification times can predate the run finishing. Compare successful snapshots,
// including departures without a report (cancellation, truncated history, another drive).
export function createActivityObserver() {
  let previous: Map<string, ActivityActiveRun> | undefined;
  const seen = new Set<string>();
  const sessionIds = new Set<string>();
  let completionRevision = 0;

  return (view: ActivityView, requestedKeys: ReadonlySet<string> = new Set()): ActivitySnapshot => {
    const current = new Map(view.active.map(run => [run.runId, run]));
    const activeKeys = new Set(view.active.map(run => activityKey(run.type, run.tmdbId)));
    const changedKeys = new Set<string>();
    let completed = false;
    let unidentified = false;
    if (previous) {
      for (const run of previous.values()) {
        if (current.has(run.runId)) continue;
        changedKeys.add(activityKey(run.type, run.tmdbId));
        completed = true;
      }
      for (const run of current.values()) {
        const prior = previous.get(run.runId);
        if (prior?.status !== run.status || prior.queueLabel !== run.queueLabel) changedKeys.add(activityKey(run.type, run.tmdbId));
      }
    }
    // A local request may finish before the very first activity response.
    // Absence invalidates the old UI but never establishes success.
    for (const key of requestedKeys) {
      changedKeys.add(key);
      if (!activeKeys.has(key)) completed = true;
    }
    for (const item of view.recentCompleted) {
      const { workflowRunId: id, status, createdAt } = item;
      if (status === "retrying") continue;
      const identity = JSON.stringify([id, createdAt, status]);
      if (seen.has(identity)) continue;
      // Per-season receipts can be committed before the parent releases its lock.
      const parent = id.replace(/_s\d+$/, "");
      if (current.has(id) || current.has(parent)) continue;
      seen.add(identity);
      const key = item.mediaType && item.tmdbId ? activityKey(item.mediaType, item.tmdbId) : undefined;
      if (!previous && (!key || activeKeys.has(key) || !requestedKeys.has(key))) continue;
      sessionIds.add(id);
      completed = true;
      if (key) changedKeys.add(key);
      else if (!previous?.has(id) && !previous?.has(parent)) unidentified = true;
    }
    if (completed) completionRevision++;
    previous = current;
    return {
      ...view, completed, completionRevision, sessionIds: new Set(sessionIds),
      changedKeys: [...changedKeys], activeKeys: [...activeKeys], unidentified,
    };
  };
}
