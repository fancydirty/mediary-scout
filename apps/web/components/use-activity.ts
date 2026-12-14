"use client";

import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ActivitySnapshot } from "../lib/activity-observation";
import { startActivityPoll } from "../lib/activity-poll";
import { useRouter } from "../lib/use-router";

export const ActivityContext = createContext<{
  storageId?: string | undefined;
  snapshot: ActivitySnapshot | null;
} | null>(null);

export function useActivityPoll(storageId?: string, broadcast = true) {
  const shared = useContext(ActivityContext);
  const reuse = shared && storageId === shared.storageId;
  const [snapshot, setSnapshot] = useState<ActivitySnapshot | null>(null);
  useEffect(() => {
    if (reuse) return;
    setSnapshot(null);
    return startActivityPoll(storageId, setSnapshot, broadcast);
  }, [storageId, reuse, broadcast]);
  return reuse ? shared.snapshot : snapshot;
}

// A completed job can land while the server page is streaming or hidden in
// Next's route cache. Reconcile its pending titles against the first live view.
// Further polls only invalidate on actual transitions, never on progress text.
export function useActivityPageRefresh(expectedKeys: readonly string[] = []) {
  const snapshot = useContext(ActivityContext)?.snapshot;
  const router = useRouter();
  const revision = snapshot?.completionRevision ?? 0;
  const lastRevision = useRef(revision);
  const firstObservation = useRef(true);
  const stale = snapshot && expectedKeys.some(key => !snapshot.activeKeys.includes(key));
  useEffect(() => {
    if (stale == null) return;
    const refresh = revision !== lastRevision.current || (firstObservation.current && stale);
    firstObservation.current = false;
    lastRevision.current = revision;
    if (refresh) router.refresh();
  }, [stale, revision, router]);
  return snapshot;
}
