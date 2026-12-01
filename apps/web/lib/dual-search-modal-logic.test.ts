import { describe, expect, it } from "vitest";
import { isAlreadyOwnedSearchItem, shouldSearchBeforeEnter } from "./dual-search-modal-logic";
import type { DualSearchExternalItem } from "../app/api/search/route";

const item = (overrides: Partial<DualSearchExternalItem> = {}): DualSearchExternalItem => ({
  id: "movie:1",
  tmdbId: 1,
  title: "Movie",
  year: 2020,
  mediaType: "movie",
  posterPath: null,
  overview: "",
  seasonNumbers: [],
  acquiring: false,
  actionState: "can_request",
  actionLabel: "获取",
  actionDisabled: false,
  inLibrary: false,
  ...overrides,
});

describe("dual search modal logic", () => {
  it("flushes search on Enter for a trimmed query while loading or before matching results exist", () => {
    expect(shouldSearchBeforeEnter({ query: "  沙丘 ", loading: true, resultsQuery: "沙丘" })).toBe(true);
    expect(shouldSearchBeforeEnter({ query: "沙丘", loading: false, resultsQuery: "旧查询" })).toBe(true);
    expect(shouldSearchBeforeEnter({ query: "  ", loading: true, resultsQuery: "" })).toBe(false);
    expect(shouldSearchBeforeEnter({ query: "沙丘", loading: false, resultsQuery: "沙丘" })).toBe(false);
  });

  it("recognizes in-library and already-tracked results as openable", () => {
    expect(isAlreadyOwnedSearchItem(item({ inLibrary: true }))).toBe(true);
    expect(isAlreadyOwnedSearchItem(item({ actionDisabled: true, actionState: "already_tracked" }))).toBe(true);
    expect(isAlreadyOwnedSearchItem(item({ actionDisabled: true }))).toBe(false);
    expect(isAlreadyOwnedSearchItem(item())).toBe(false);
  });
});
