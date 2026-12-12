import type { CueHistoryActionResponse, CueHistoryResponse } from "../../app/api/cue/history/route";

export function shouldReplaceCueHistoryWindow(
  previous: { boundaryId: string | null; threadEpoch: string | null | undefined },
  incoming: Pick<CueHistoryResponse, "segmentBoundary" | "threadEpoch">,
): boolean {
  return (incoming.segmentBoundary?.id ?? null) !== previous.boundaryId ||
    (incoming.threadEpoch !== undefined && incoming.threadEpoch !== previous.threadEpoch);
}

export async function loadCueHistoryWindow(
  storageId?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CueHistoryResponse | null> {
  const qs = new URLSearchParams({ limit: "40", daily: "1" });
  if (storageId) qs.set("w", storageId);
  try {
    const res = await fetchImpl(`/api/cue/history?${qs.toString()}`, { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json() as CueHistoryResponse;
    return Array.isArray(data?.messages) ? data : null;
  } catch {
    return null;
  }
}

export async function withdrawCueTurn(
  messageId: string,
  storageId?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ withdrawn: boolean; history: CueHistoryResponse | null }> {
  let withdrawn = false;
  try {
    const res = await fetchImpl("/api/cue/history", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "withdraw", messageId, ...(storageId ? { storageId } : {}) }),
    });
    if (res.ok) {
      const data = await res.json() as CueHistoryActionResponse;
      withdrawn = data?.ok === true && data.action === "withdraw" && typeof data.deletedCount === "number" && data.deletedCount > 0;
    }
  } catch {
    // The request may have committed before the connection failed.
  }
  return { withdrawn, history: await loadCueHistoryWindow(storageId, fetchImpl) };
}
