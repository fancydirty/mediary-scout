import type { DualSearchExternalItem, SearchItemStatus } from "../app/api/search/route";

export function shouldSearchBeforeEnter(input: {
  query: string;
  loading: boolean;
  resultsQuery: string;
}): boolean {
  const query = input.query.trim();
  return query.length > 0 && (input.loading || input.resultsQuery !== query);
}

export function isAlreadyOwnedSearchItem(item: DualSearchExternalItem): boolean {
  return (
    item.inLibrary ||
    (item.actionDisabled && (item.actionState === "already_tracked" || (item.actionState as string) === "completed"))
  );
}

export function reconcileSearchItem(item: DualSearchExternalItem, status: SearchItemStatus): DualSearchExternalItem {
  const next = { ...item, ...status, acquiring: Boolean(status.acquisitionStatus) };
  if (!status.acquisitionStatus) delete next.acquisitionStatus;
  if (!status.queueLabel) delete next.queueLabel;
  if (!status.inLibrary) delete next.libraryType;
  if (status.inLibrary) {
    return { ...next, actionState: "already_tracked", actionLabel: "打开详情", actionDisabled: true };
  }
  if (next.acquiring) return { ...next, actionState: "active_workflow", actionLabel: "获取中", actionDisabled: true };
  if (item.actionState === "active_workflow" || item.actionState === "already_tracked") {
    return { ...next, actionState: "can_request", actionLabel: "获取", actionDisabled: false };
  }
  return next;
}
