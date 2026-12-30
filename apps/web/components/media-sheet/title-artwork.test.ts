import { Children, createElement, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Credits } from "./title-artwork";

let current: ReturnType<typeof hookHarness>;
function hookHarness() {
  let cursor = 0;
  const slots: unknown[] = [];
  const pending: Array<() => void> = [];
  const cleanups = new Map<number, () => void>();
  function slot<T>(init: () => T): [number, T] {
    const idx = cursor++;
    if (!(idx in slots)) slots[idx] = init();
    return [idx, slots[idx] as T];
  }
  function changed(a?: readonly unknown[], b?: readonly unknown[]) {
    return !a || !b || a.length !== b.length || a.some((value, i) => !Object.is(value, b[i]));
  }
  return {
    slot,
    memo<T>(init: () => T, deps: readonly unknown[]) {
      const [, cell] = slot(() => ({ value: init(), deps }));
      if (changed(cell.deps, deps)) Object.assign(cell, { value: init(), deps });
      return cell.value;
    },
    effect(run: () => void | (() => void), deps?: readonly unknown[]) {
      const [idx, cell] = slot(() => ({ deps: undefined as readonly unknown[] | undefined }));
      if (!changed(cell.deps, deps)) return;
      cell.deps = deps;
      pending.push(() => {
        cleanups.get(idx)?.();
        cleanups.delete(idx);
        const cleanup = run();
        if (cleanup) cleanups.set(idx, cleanup);
      });
    },
    slots,
    render<T>(run: () => T) {
      current = this;
      cursor = 0;
      const tree = run();
      for (const execute of pending.splice(0)) execute();
      return tree;
    },
    unmount() {
      for (const cleanup of cleanups.values()) cleanup();
    },
  };
}

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState<T>(initial: T | (() => T)) {
    const [i, value] = current.slot(() => (typeof initial === "function" ? (initial as () => T)() : initial));
    const { slots } = current;
    return [
      value,
      (next: T | ((prev: T) => T)) => {
        slots[i] = typeof next === "function" ? (next as (prev: T) => T)(slots[i] as T) : next;
      },
    ];
  },
  useRef: <T,>(value: T) => current.slot(() => ({ current: value }))[1],
  useMemo: <T,>(init: () => T, deps: readonly unknown[]) => current.memo(init, deps),
  useCallback: <T,>(cb: T, deps: readonly unknown[]) => current.memo(() => cb, deps),
  useEffect: (run: () => void, deps?: readonly unknown[]) => current.effect(run, deps),
  useLayoutEffect: (run: () => void, deps?: readonly unknown[]) => current.effect(run, deps),
}));

vi.mock("../ui/dialog", () => ({
  Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) => (open ? createElement("div", null, children) : null),
  DialogContent: ({ children, ...rest }: { children?: ReactNode }) => createElement("div", rest, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement("h2", null, children),
  DialogClose: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
}));

function find<P>(node: ReactNode, match: (node: ReactElement<P>) => boolean): ReactElement<P> | undefined {
  if (!isValidElement<P & { children?: ReactNode }>(node)) return undefined;
  if (match(node)) return node;
  for (const child of Children.toArray(node.props.children)) {
    const found = find(child, match);
    if (found) return found;
  }
}

describe("Credits stale-response race guard", () => {
  const fetchMock = vi.fn<typeof fetch>();
  let harness: ReturnType<typeof hookHarness>;

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    harness = hookHarness();
  });

  afterEach(() => {
    harness.unmount();
    vi.unstubAllGlobals();
  });

  it("discards a late person response after switching to another cast member", async () => {
    const resolvers = new Map<string, (res: Response) => void>();
    const signals = new Map<string, AbortSignal | undefined>();
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      signals.set(url, init?.signal ?? undefined);
      return new Promise<Response>((resolve) => {
        resolvers.set(url, resolve);
      });
    });

    const props = {
      tmdbId: 42,
      mediaType: "anime" as const,
      title: "佐佐木与文鸟小哔",
      viewScope: "scope-A",
      people: [
        { id: 101, name: "杉田智和", role: "佐佐木", type: "Actor" as const, profilePath: "/a1.jpg" },
        { id: 102, name: "悠木碧", role: "小哔", type: "Actor" as const, profilePath: "/a2.jpg" },
      ],
    };

    const render = () => harness.render(() => Credits(props));
    const tree0 = render();
    const cast0 = find<ComponentProps<"button"> & { "data-act"?: string }>(tree0, (n) => n.props["data-act"] === "cast-0")!;
    cast0.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);

    // Immediately switch to actor 1 before actor 0 resolves.
    const tree1 = render();
    const cast1 = find<ComponentProps<"button"> & { "data-act"?: string }>(tree1, (n) => n.props["data-act"] === "cast-1")!;
    cast1.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);

    const url0 = "/api/media/42/person/101?t=anime";
    const url1 = "/api/media/42/person/102?t=anime";
    expect(signals.get(url0)?.aborted).toBe(true);

    // Resolve actor 1 first with her real bio.
    resolvers.get(url1)!(
      Response.json({
        source: "fetched",
        person: {
          id: 102,
          name: "悠木碧",
          originalName: "悠木 碧",
          role: "小哔",
          type: "Actor",
          profilePath: "/a2.jpg",
          biography: "悠木碧的真实简介。",
          birthday: null,
          placeOfBirth: null,
          knownForDepartment: "Acting",
          knownFor: [],
        },
      }),
    );
    await vi.waitFor(() => {
      const readyTree = render();
      expect(find<ComponentProps<"p">>(readyTree, (n) => n.type === "p" && n.props.children === "悠木 碧 · 演员")).toBeDefined();
    });

    // Now deliver stale actor 0 response — must NEVER overwrite actor 1!
    resolvers.get(url0)!(
      Response.json({
        source: "fetched",
        person: {
          id: 101,
          name: "杉田智和",
          originalName: "杉田 智和",
          role: "佐佐木",
          type: "Actor",
          profilePath: "/a1.jpg",
          biography: "错误的迟到简介！",
          birthday: null,
          placeOfBirth: null,
          knownForDepartment: "Acting",
          knownFor: [],
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));

    const finalTree = render();
    const modalName = find<ComponentProps<"h2"> & { "data-testid"?: string }>(
      finalTree,
      (n) => n.props["data-testid"] === "person-modal-name",
    );
    expect(modalName?.props.children).toBe("悠木碧");
    const subtitleNode = find<ComponentProps<"p">>(finalTree, (n) => n.type === "p" && n.props.children === "悠木 碧 · 演员");
    expect(subtitleNode).toBeDefined();
    expect(
      find<ComponentProps<"span">>(finalTree, (n) =>
        n.type === "span" && typeof n.props.className === "string" && n.props.className.includes("m2-person-state"),
      ),
    ).toBeUndefined();
    const bioNode = find<ComponentProps<"p">>(finalTree, (n) => n.type === "p" && n.props.children === "悠木碧的真实简介。");
    expect(bioNode).toBeDefined();
    expect(find<ComponentProps<"p">>(finalTree, (n) => n.type === "p" && n.props.children === "错误的迟到简介！")).toBeUndefined();
  });

  it("shows a second photo only for distinct character artwork", () => {
    const render = (characterPath: string | null) => harness.render(() => Credits({
      people: [{ id: 101, name: "杉田智和", role: "佐佐木", type: "Actor", profilePath: "/actor.jpg", characterPath }],
    }));
    const trigger = find<ComponentProps<"button"> & { "data-act"?: string }>(render(null), n => n.props["data-act"] === "cast-0")!;
    trigger.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    const rolePhoto = (path: string | null) => find<{ className?: string; src?: string }>(
      render(path), node => node.props.className === "m2-person-role-avatar",
    );
    expect(rolePhoto(null)).toBeUndefined();
    expect(rolePhoto("actor.jpg")).toBeUndefined();
    expect(rolePhoto("/role.jpg")?.props.src).toBe("/api/tmdb-image/w342/role.jpg");
  });

  it("localizes TMDB knownForDepartment labels to Chinese and omits cache status badges when ready", async () => {
    const cases: Array<[string | null, string]> = [
      ["Acting", "演员"],
      ["Directing", "导演"],
      ["Writing", "编剧"],
      ["Production", "制片"],
      ["Sound", "音效"],
      ["Camera", "摄影"],
      ["Editing", "剪辑"],
      ["Visual Effects", "视效"],
      ["UnknownDepartment", "演员"],
      [null, "演员"],
    ];

    for (const [index, [knownForDepartment, expectedLabel]] of cases.entries()) {
      const personId = 500 + index;
      const localHarness = hookHarness();
      fetchMock.mockResolvedValueOnce(
        Response.json({
          source: index % 2 === 0 ? "fetched" : "cached",
          person: {
            id: personId,
            name: "测试演职员",
            originalName: null,
            role: "角色",
            type: "Actor",
            profilePath: null,
            biography: "简介",
            birthday: null,
            placeOfBirth: null,
            knownForDepartment,
            knownFor: [],
          },
        }),
      );
      const render = () =>
        localHarness.render(() =>
          Credits({
            tmdbId: 42,
            mediaType: "tv",
            title: "测试作品",
            viewScope: "scope-A",
            people: [{ id: personId, name: "测试演职员", role: "角色", type: "Actor", profilePath: null }],
          }),
        );
      const tree = render();
      const castBtn = find<ComponentProps<"button"> & { "data-act"?: string }>(tree, (n) => n.props["data-act"] === "cast-0")!;
      castBtn.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
      let readyTree = render();
      await vi.waitFor(() => {
        readyTree = render();
        expect(find<ComponentProps<"p">>(readyTree, (n) => n.type === "p" && n.props.children === "简介")).toBeDefined();
      });
      expect(find<ComponentProps<"p">>(readyTree, (n) => n.type === "p" && n.props.children === expectedLabel)).toBeDefined();
      expect(find<ComponentProps<"span">>(readyTree, (n) => n.props.role === "status")).toBeUndefined();
      localHarness.unmount();
    }
  });

  it("tracks selectedPersonId across actor reordering and cancels/closes when the selected actor disappears", async () => {
    const resolvers = new Map<string, (res: Response) => void>();
    const signals = new Map<string, AbortSignal | undefined>();
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      signals.set(url, init?.signal ?? undefined);
      return new Promise<Response>((resolve) => {
        resolvers.set(url, resolve);
      });
    });

    const actorA = { id: 101, name: "杉田智和", role: "佐佐木", type: "Actor" as const, profilePath: "/a1.jpg" };
    const actorB = { id: 102, name: "悠木碧", role: "小哔", type: "Actor" as const, profilePath: "/a2.jpg" };
    const actorC = { id: 103, name: "鬼头明里", role: "邻家女孩", type: "Actor" as const, profilePath: "/a3.jpg" };

    let people = [actorA, actorB];
    const render = () =>
      harness.render(() =>
        Credits({
          tmdbId: 42,
          mediaType: "anime",
          title: "测试",
          viewScope: "scope-A",
          people,
        }),
      );

    // Select actorA (id: 101) at index 0.
    const tree0 = render();
    const cast0 = find<ComponentProps<"button"> & { "data-act"?: string }>(tree0, (n) => n.props["data-act"] === "cast-0")!;
    cast0.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);

    // Reorder list so actorB moves to index 0 and actorA moves to index 1.
    people = [actorB, actorA];
    const treeReordered = render();
    const modalNameReordered = find<ComponentProps<"h2"> & { "data-testid"?: string }>(
      treeReordered,
      (n) => n.props["data-testid"] === "person-modal-name",
    );
    expect(modalNameReordered?.props.children).toBe("杉田智和");
    expect(signals.get("/api/media/42/person/101?t=anime")?.aborted).toBe(false);

    // Remove actorA from the list — must abort pending fetch and close modal.
    people = [actorB, actorC];
    render();
    const treeClosed = render();
    expect(signals.get("/api/media/42/person/101?t=anime")?.aborted).toBe(true);
    expect(
      find<ComponentProps<"div"> & { "data-testid"?: string }>(
        treeClosed,
        (n) => n.props["data-testid"] === "person-detail-modal",
      ),
    ).toBeUndefined();
  });
});
