import type { DualSearchExternalItem } from "../app/api/search/route";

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
