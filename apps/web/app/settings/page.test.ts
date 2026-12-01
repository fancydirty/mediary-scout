import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  demo: false,
  isOwner: false,
  redirect: vi.fn((path: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT:${path}`), { digest: `NEXT_REDIRECT;replace;${path};307;` });
  }),
  resolveGlobalWorkspace: vi.fn(async () => ({ activeStorageId: "sto_1" })),
  getHasSpaceAttention: vi.fn(async () => false),
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

vi.mock("next/navigation", () => ({
  redirect: (path: string) => state.redirect(path),
}));

vi.mock("../../lib/demo-mode", () => ({
  isDemoMode: () => state.demo,
}));

vi.mock("../../lib/settings-attention-server", () => ({
  loadSettingsAttentionSummary: vi.fn(),
  markSettingsAttentionSeen: vi.fn(),
  resolveCurrentIsOwner: vi.fn(async () => state.isOwner),
}));

vi.mock("../../lib/cinema-library", () => ({
  getHasSpaceAttention: () => state.getHasSpaceAttention(),
}));

vi.mock("../../lib/workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../../lib/workflow-runtime")>("../../lib/workflow-runtime");
  return {
    ...actual,
    resolveGlobalWorkspace: () => state.resolveGlobalWorkspace(),
  };
});

vi.mock("../../components/cinema-shell", () => ({
  CinemaShell: ({ children }: { children: unknown }) => children,
}));

vi.mock("../../components/account-identity-loader", () => ({
  AccountIdentityLoader: () => null,
}));

describe("SettingsPage top-level fail-closed auth gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.demo = false;
    state.isOwner = false;
  });

  it("redirects unauthenticated remote callers (forged/expired cookie) to /login before loading workspace or sections", async () => {
    const mod = await import("./page");
    const pageEl = mod.default({ searchParams: Promise.resolve({}) });
    const shell = (pageEl as { props?: { children?: { type: (p: unknown) => Promise<unknown>; props: unknown } } })
      .props?.children;
    if (!shell || typeof shell.type !== "function") {
      throw new Error("Expected Suspense to wrap SettingsWorkspaceShell");
    }

    await expect(shell.type(shell.props)).rejects.toThrow("NEXT_REDIRECT:/login");
    expect(state.redirect).toHaveBeenCalledWith("/login");
    expect(state.resolveGlobalWorkspace).not.toHaveBeenCalled();
  });

  it("allows authenticated owner/LAN callers to render SettingsWorkspaceShell", async () => {
    state.isOwner = true;
    const mod = await import("./page");
    const pageEl = mod.default({ searchParams: Promise.resolve({}) });
    const shell = (pageEl as { props?: { children?: { type: (p: unknown) => Promise<unknown>; props: unknown } } })
      .props?.children;
    if (!shell || typeof shell.type !== "function") {
      throw new Error("Expected Suspense to wrap SettingsWorkspaceShell");
    }

    await shell.type(shell.props);
    expect(state.redirect).not.toHaveBeenCalled();
    expect(state.resolveGlobalWorkspace).toHaveBeenCalledTimes(1);
  });

  it("allows demo mode without redirecting to /login", async () => {
    state.demo = true;
    state.isOwner = false;
    const mod = await import("./page");
    const pageEl = mod.default({ searchParams: Promise.resolve({}) });
    const shell = (pageEl as { props?: { children?: { type: (p: unknown) => Promise<unknown>; props: unknown } } })
      .props?.children;
    if (!shell || typeof shell.type !== "function") {
      throw new Error("Expected Suspense to wrap SettingsWorkspaceShell");
    }

    await shell.type(shell.props);
    expect(state.redirect).not.toHaveBeenCalled();
    expect(state.resolveGlobalWorkspace).toHaveBeenCalledTimes(1);
  });
});
