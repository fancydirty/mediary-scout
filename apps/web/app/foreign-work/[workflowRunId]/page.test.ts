import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const mockReview = {
  workflowRunId: "run_fw_1",
  titleName: "沙丘 2",
  findings: [
    {
      stagingDirectoryId: "stg_internal_9876543210",
      files: [
        {
          providerFileId: "file_1",
          sourcePath: "/movies/Bonus.Film.2024.2160p.mkv",
        },
      ],
    },
  ],
};

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

vi.mock("../../../components/cinema-shell", () => ({
  CinemaShell: ({ children }: { children: unknown }) => children,
}));

vi.mock("../../../components/account-identity-loader", () => ({
  AccountIdentityLoader: () => null,
}));

vi.mock("../../../components/foreign-work-import-form", () => ({
  ForeignWorkImportForm: () => null,
}));

vi.mock("../../../lib/cinema-library", () => ({
  getHasSpaceAttention: vi.fn().mockResolvedValue(false),
}));

vi.mock("../../../lib/workflow-runtime", () => ({
  resolveGlobalWorkspace: vi.fn().mockResolvedValue({ activeStorageId: "sto_1" }),
  getForeignWorkReview: vi.fn().mockResolvedValue(mockReview),
}));

describe("ForeignWorkPage stagingDirectoryId redaction", () => {
  it("renders human-friendly heading 待确认影片目录 and never exposes raw stagingDirectoryId", async () => {
    const mod = await import("./page");
    const pageEl = mod.default({
      params: Promise.resolve({ workflowRunId: "run_fw_1" }),
      searchParams: Promise.resolve({}),
    });
    // Render the inner async ForeignWorkSurface element returned inside Suspense
    const inner = (pageEl as { props?: { children?: { type: (p: unknown) => Promise<unknown>; props: unknown } } })
      .props?.children;
    if (!inner || typeof inner.type !== "function") {
      throw new Error("Expected Suspense to wrap ForeignWorkSurface");
    }
    const resolvedTree = await inner.type(inner.props);
    const html = renderToStaticMarkup(resolvedTree as React.ReactElement);
    expect(html).toContain("待确认影片目录");
    expect(html).not.toContain("stg_internal_9876543210");
    expect(html).toContain('href="/feed?w=sto_1"');
    expect(html).not.toContain("/spaces");
  });
});
