import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  anchor: vi.fn(),
  refresh: vi.fn(),
}));

const slots: unknown[] = [];
const cleanups: Array<() => void> = [];
const effects: Array<() => void> = [];
let cursor = 0;

vi.mock("react", async (load) => {
  const actual = await load<typeof import("react")>();
  return {
    ...actual,
    useState(initial: unknown) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [
        slots[i],
        (next: unknown) => {
          slots[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(slots[i]) : next;
        },
      ];
    },
    useEffect(effect: () => (() => void) | void, deps: unknown[]) {
      const i = cursor++;
      const prev = slots[i] as unknown[] | undefined;
      if (prev && prev.length === deps.length && prev.every((v, n) => Object.is(v, deps[n]))) return;
      slots[i] = deps;
      effects.push(() => {
        const cleanup = effect();
        if (cleanup) cleanups.push(cleanup);
      });
    },
  };
});

vi.mock("../../lib/use-router", () => ({ useRouter: () => ({ refresh: state.refresh }) }));
vi.mock("../../app/actions", () => ({
  settingsDriveAnchorAction: (...args: unknown[]) => state.anchor(...args),
  testStorageConnectionAction: vi.fn(),
  unbindStorageAction: vi.fn(),
}));

import { DriveSettings } from "./drive-settings";

function render() {
  cursor = 0;
  DriveSettings({
    drives: [
      {
        id: "ref_sanitized_115",
        provider: "pan115",
        account: "99•••22",
        capacity: "1 GB / 2 GB",
        percent: 50,
        frozen: true,
        provisioned: true,
      },
    ],
    envConnected: false,
  });
  for (const effect of effects.splice(0)) effect();
}

describe("DriveSettings legacy bookmark sanitization", () => {
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    effects.length = 0;
    slots.length = 0;
    cursor = 0;
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("replaces a legacy raw UID hash with the masked settingsDriveId ref via replaceState", async () => {
    const uid = "9988776655443322";
    const rawHash = `#drive-pan115_${uid}`;
    const maskedRef = "ref_sanitized_115";
    const row = {
      focus: vi.fn(),
      scrollIntoView: vi.fn(),
      click: vi.fn(),
    };
    const historyState = { scroll: 12 };
    const replaceState = vi.fn();
    state.anchor.mockResolvedValueOnce(maskedRef);

    vi.stubGlobal("window", {
      location: { hash: rawHash, pathname: "/settings", search: "?tab=drives" },
      history: { state: historyState, replaceState },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("document", {
      getElementById: (id: string) => (id === `drive-${maskedRef}` ? row : null),
    });

    render();
    await vi.waitFor(() => {
      expect(replaceState).toHaveBeenCalledTimes(1);
    });

    expect(state.anchor).toHaveBeenCalledWith(`pan115_${uid}`);
    expect(replaceState).toHaveBeenCalledWith(
      historyState,
      "",
      `/settings?tab=drives#drive-${maskedRef}`,
    );
    expect(replaceState.mock.calls[0]?.[2]).not.toContain(uid);
    expect(row.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(row.scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    expect(row.click).toHaveBeenCalledTimes(1);
  });

  it("does not call replaceState when the resolved reference equals the bookmark id", async () => {
    const replaceState = vi.fn();
    state.anchor.mockResolvedValueOnce("plain_id");

    vi.stubGlobal("window", {
      location: { hash: "#drive-plain_id", pathname: "/settings", search: "?tab=drives" },
      history: { state: null, replaceState },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("document", {
      getElementById: () => null,
    });

    render();
    await vi.waitFor(() => {
      expect(state.anchor).toHaveBeenCalledWith("plain_id");
    });
    await Promise.resolve();
    expect(replaceState).not.toHaveBeenCalled();
  });
});
