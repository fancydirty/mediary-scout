import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

let searchState = {
  searchOpen: true,
  searchInitialQuery: "",
  closeSearch: vi.fn(),
  openMediaSheet: vi.fn(),
  refreshActivity: vi.fn(),
  showToast: vi.fn(),
};
vi.mock("./cinema-overlay-context", () => ({ useCinemaOverlay: () => searchState }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../app/actions", () => ({ requestSeriesAction: vi.fn(), requestTrackingAction: vi.fn() }));
vi.mock("../lib/demo-mode", () => ({ isDemoModeClient: () => false }));
vi.mock("../lib/demo-session", () => ({ recordDemoAcquisition: vi.fn() }));
vi.mock("./ui/dialog", () => ({
  Dialog: ({ children }: { children: import("react").ReactNode }) => createElement("div", null, children),
  DialogContent: ({ children }: { children: import("react").ReactNode }) => createElement("div", null, children),
  DialogTitle: ({ children }: { children: import("react").ReactNode }) => createElement("h2", null, children),
}));
import { DualSearchModal } from "./dual-search-modal";

describe("DualSearchModal direct-search surface", () => {
  it("shows the minimal empty-query hint without library, quick-jump, or Muse rows", () => {
    searchState = { ...searchState, searchOpen: true, searchInitialQuery: "" };
    const html = renderToStaticMarkup(createElement(DualSearchModal, {}));
    expect(html).toContain("输入电影、剧集或番剧名称");
    expect(html).not.toContain("片库已有");
    expect(html).not.toContain("快捷跳转");
    expect(html).not.toContain("拿不定主意？交给影伴");
    expect(html).not.toContain("/muse");
    expect(html).toContain("scrollbar-width:none");
  });
});
