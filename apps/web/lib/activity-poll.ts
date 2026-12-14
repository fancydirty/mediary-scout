import { ACTIVITY_CHANGE_EVENT, createActivityObserver, type ActivityChange, type ActivitySnapshot } from "./activity-observation";
import type { ActivityView } from "./activity-view";

export const ACTIVITY_REFRESH_EVENT = "mediary:activity-refresh";

export function startActivityPoll(
  storageId: string | undefined,
  publish: (snapshot: ActivitySnapshot) => void,
  broadcast: boolean,
) {
  const observe = createActivityObserver();
  const requests = new Set<string>();
  const url = storageId ? `/api/activity?w=${encodeURIComponent(storageId)}` : "/api/activity";
  let pending: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  const stop = () => {
    clearTimeout(timer);
    pending?.abort();
    pending = undefined;
  };

  const poll = async () => {
    stop();
    if (document.hidden) return;
    const controller = new AbortController();
    pending = controller;
    // A stalled read must not own the only poll forever.
    timer = setTimeout(() => void poll(), 15000);
    try {
      const res = await fetch(url, { cache: "no-store", signal: controller.signal });
      if (!res.ok || controller.signal.aborted) return;
      const view = await res.json() as ActivityView;
      if (controller.signal.aborted || document.hidden) return;
      const snapshot = observe(view, requests);
      requests.clear();
      active = snapshot.active.length > 0;
      publish(snapshot);
      const { completed, changedKeys, activeKeys, unidentified } = snapshot;
      if (broadcast && (completed || changedKeys.length)) {
        window.dispatchEvent(new CustomEvent<ActivityChange>(ACTIVITY_CHANGE_EVENT, {
          detail: { completed, changedKeys, activeKeys, unidentified },
        }));
      }
    } catch {
      // Keep the last successful snapshot across disconnections and cancelled reads.
    } finally {
      if (pending === controller) {
        pending = undefined;
        clearTimeout(timer);
        timer = setTimeout(() => void poll(), active || requests.size ? 3500 : 18000);
      }
    }
  };
  const refresh = (event: Event) => {
    const key = (event as CustomEvent<{ requestKey?: string }>).detail?.requestKey;
    if (key) requests.add(key);
    void poll();
  };
  const onVisibility = () => void poll();
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener(ACTIVITY_REFRESH_EVENT, refresh);
  void poll();
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener(ACTIVITY_REFRESH_EVENT, refresh);
    stop();
  };
}
