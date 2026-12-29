import { Children, createElement, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SubtitleCapabilities } from "../../lib/subtitle-service";
import type { MediaSheetSubtitle } from "../../app/api/media/[tmdbId]/route";
import type { SubtitleModalHeader } from "./subtitle-manager";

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

vi.mock("next/link", () => ({
  default: ({ children, ...props }: { children?: ReactNode }) => createElement("a", props, children),
}));

vi.mock("../../app/actions", () => ({
  saveAssrtTokenAction: vi.fn(async () => ({ success: false, message: "bad token" })),
  saveSubdlApiKeyAction: vi.fn(async () => ({ success: false, message: "bad key" })),
}));

import { SubtitleManager } from "./subtitle-manager";

function find<P>(node: ReactNode, match: (node: ReactElement<P>) => boolean): ReactElement<P> | undefined {
  if (!isValidElement<P & { children?: ReactNode }>(node)) return undefined;
  if (match(node)) return node;
  for (const child of Children.toArray(node.props.children)) {
    const found = find(child, match);
    if (found) return found;
  }
}

function findText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!isValidElement<{ children?: ReactNode }>(node)) return "";
  return Children.toArray(node.props.children).map(findText).join("");
}

const baseCap = (overrides?: Partial<SubtitleCapabilities>): SubtitleCapabilities => ({
  canConfigureSources: false,
  canRemoveShared: false,
  canSetLocalDefault: true,
  canUpload: true,
  lookupMode: "host",
  uploadMode: "host",
  availability: "ready",
  hostOnline: true,
  hostSupportsLookup: true,
  hostSupportsInbox: true,
  hostEpoch: 1,
  expiresAt: null,
  ...overrides,
});

const baseProps = (overrides?: Partial<ComponentProps<typeof SubtitleManager>>): ComponentProps<typeof SubtitleManager> => ({
  tmdbId: 42,
  title: "测试剧集",
  mediaType: "tv",
  seasonNumber: 1,
  episodeNumber: 1,
  episodeNumbers: [1, 2],
  episodeInfo: (n) => ({ name: `第${n}集`, still: null }),
  artwork: null,
  viewScope: "scope-A",
  capabilities: baseCap(),
  subtitles: [],
  desktop: false,
  tracksForEpisode: () => [],
  canPlayEpisode: () => true,
  isDemo: false,
  onReload: vi.fn(),
  onDefault: vi.fn(),
  onSelect: vi.fn(),
  onWatch: vi.fn(),
  onCloseSheet: vi.fn(),
  ...overrides,
});

describe("SubtitleManager OCR regression guards", () => {
  const fetchMock = vi.fn<typeof fetch>();
  let harness: ReturnType<typeof hookHarness>;

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("fetch", fetchMock);
    harness = hookHarness();
  });

  afterEach(() => {
    harness.unmount();
    vi.unstubAllGlobals();
  });

  it("resets busy/setupBusy and returns looking stage to browse when hostEpoch changes mid-request", async () => {
    let searchSignal: AbortSignal | undefined;
    let resolveSearch!: (res: Response) => void;
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      if (url.startsWith("/api/subtitles?")) {
        return Promise.resolve(Response.json({ ok: true, subtitles: [], capabilities: baseCap() }));
      }
      if (url.startsWith("/api/subtitles/assrt?")) {
        searchSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveSearch = resolve;
        });
      }
      return Promise.resolve(Response.json({ ok: true }));
    });

    let cap = baseCap({ hostEpoch: 1 });
    const render = () => harness.render(() => SubtitleManager(baseProps({ capabilities: cap })));
    const tree0 = render();
    const form = find<ComponentProps<"form">>(tree0, (n) => n.type === "form" && n.props.className === "m2-sub-search-form")!;
    form.props.onSubmit!({ preventDefault() {} } as unknown as React.SubmitEvent<HTMLFormElement>);

    const lookingTree = render();
    expect(findText(lookingTree)).toContain("主机正在找这一集的字幕");
    expect(lookingTree.props["aria-busy"]).toBe(true);

    // Host epoch bumps while search is still pending.
    cap = baseCap({ hostEpoch: 2 });
    render();
    const resetTree = render();
    expect(searchSignal?.aborted).toBe(true);
    expect(resetTree.props["aria-busy"]).toBe(false);
    expect(findText(resetTree)).not.toContain("主机正在找这一集的字幕");

    // Late resolution must stay ignored.
    resolveSearch(Response.json({ ok: true, candidates: [{ id: "1", title: "old.srt", lang: "简体中文" }], capabilities: baseCap({ hostEpoch: 1 }) }));
    await Promise.resolve();
    const settledTree = render();
    expect(findText(settledTree)).not.toContain("old.srt");
  });

  it("exits matches stage to browse when capability refresh clears matchesState (no blank screen)", async () => {
    let cap = baseCap({ hostEpoch: 1 });
    fetchMock.mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith("/api/subtitles/assrt?")) {
        return Promise.resolve(
          Response.json({
            ok: true,
            capabilities: cap,
            candidates: [{ id: "1", source: "assrt", externalId: "1", title: "S01E01.chs.ass", lang: "简体中文" }],
          }),
        );
      }
      return Promise.resolve(Response.json({ ok: true, subtitles: [], capabilities: cap }));
    });

    const render = () => harness.render(() => SubtitleManager(baseProps({ capabilities: cap })));
    const tree0 = render();
    const form = find<ComponentProps<"form">>(tree0, (n) => n.type === "form" && n.props.className === "m2-sub-search-form")!;
    form.props.onSubmit!({ preventDefault() {} } as unknown as React.SubmitEvent<HTMLFormElement>);
    await vi.waitFor(() => {
      const t = render();
      expect(findText(t)).toContain("S01E01.chs.ass");
    });

    // Host goes offline / lookupMode becomes none -> matchesState becomes null -> must return to browse showing upload button.
    cap = baseCap({ hostEpoch: 2, lookupMode: "none", availability: "offline", hostOnline: false });
    render();
    const browseTree = render();
    expect(findText(browseTree)).toContain("导入本地字幕");
    expect(findText(browseTree)).not.toContain("S01E01.chs.ass");
  });

  it("hides 带字幕播放 on ready screen for unsupported Web SUP, missing selectedId, or unplayable episode, and never lies about shared local upload", async () => {
    const runUploadCase = async (opts: {
      responseBody: Record<string, unknown>;
      desktop?: boolean;
      canPlayEpisode?: (s: number, e: number) => boolean;
      uploadMode?: SubtitleCapabilities["uploadMode"];
    }) => {
      harness = hookHarness();
      const cap = baseCap({
        canConfigureSources: opts.uploadMode === "local",
        uploadMode: opts.uploadMode ?? "host",
      });
      fetchMock.mockImplementation((input, init) => {
        if (init?.method === "POST" && String(input) === "/api/subtitles") {
          return Promise.resolve(Response.json(opts.responseBody));
        }
        return Promise.resolve(Response.json({ ok: true, subtitles: [], capabilities: cap }));
      });
      const render = () =>
        harness.render(() =>
          SubtitleManager(
            baseProps({
              capabilities: cap,
              desktop: opts.desktop ?? false,
              canPlayEpisode: opts.canPlayEpisode ?? (() => true),
            }),
          ),
        );
      const tree0 = render();
      const fileInput = find<ComponentProps<"input">>(tree0, (n) => n.type === "input" && n.props.type === "file")!;
      fileInput.props.onChange!({
        target: { files: [new File(["1\n00:00:01,000 --> 00:00:02,000\nhi\n"], "ep1.srt")], value: "ep1.srt" },
      } as unknown as React.ChangeEvent<HTMLInputElement>);
      await vi.waitFor(() => {
        const t = render();
        expect(findText(t)).toContain("管理字幕");
      });
      const finalTree = render();
      const text = findText(finalTree);
      const hasWatchButton = Boolean(
        find<ComponentProps<"button">>(finalTree, (n) => findText(n).trim() === "带字幕播放" && typeof n.props.onClick === "function"),
      );
      harness.unmount();
      return { text, hasWatchButton };
    };

    // Multi-episode ZIP with no selectedId -> must hide 带字幕播放 button.
    const noSelected = await runUploadCase({
      responseBody: { ok: true, landedCount: 2, subtitles: [] },
      uploadMode: "local",
    });
    expect(noSelected.hasWatchButton).toBe(false);
    expect(noSelected.text).toContain("请先选择对应剧集和可用字幕轨");
    // Missing scope on local upload must NOT claim cinema shared!
    expect(noSelected.text).not.toContain("主机已收录 · 影院可用");
    expect(noSelected.text).toContain("已导入 2 份字幕");

    // Web player with .sup bitmap subtitle -> must hide 带字幕播放 button.
    const supTrack = {
      id: "lsub_sup",
      fileName: "ep1.sup",
      title: "ep1.sup",
      language: "chi",
      ext: "sup",
      seasonNumber: 1,
      episodeCode: "S01E01",
      isForced: false,
      isHearingImpaired: false,
      deletable: true,
    };
    const supWeb = await runUploadCase({
      desktop: false,
      responseBody: { ok: true, scope: "cinema", landedCount: 1, selectedId: "lsub_sup", subtitles: [supTrack] },
    });
    expect(supWeb.hasWatchButton).toBe(false);
    expect(supWeb.text).toContain("SUP");

    // Unplayable episode -> must hide 带字幕播放 button.
    const srtTrack = { ...supTrack, id: "lsub_srt", fileName: "ep1.srt", ext: "srt" };
    const unplayable = await runUploadCase({
      desktop: false,
      canPlayEpisode: () => false,
      responseBody: { ok: true, scope: "cinema", landedCount: 1, selectedId: "lsub_srt", subtitles: [srtTrack] },
    });
    expect(unplayable.hasWatchButton).toBe(false);
    expect(unplayable.text).toContain("当前剧集暂不可播放");

    // Playable episode + matching supported track -> shows 带字幕播放 button!
    const ok = await runUploadCase({
      desktop: false,
      canPlayEpisode: () => true,
      responseBody: { ok: true, scope: "cinema", landedCount: 1, selectedId: "lsub_srt", subtitles: [srtTrack] },
    });
    expect(ok.hasWatchButton).toBe(true);
  });

  it("disables both modal header Back and inline Back while busy deleting", async () => {
    let header: SubtitleModalHeader | null = null;
    let releaseDelete!: (res: Response) => void;
    const track: MediaSheetSubtitle = {
      id: "lsub_1",
      displayTitle: "字幕组A.S01E01.chs.ass",
      language: "chi",
      ext: "ass",
      seasonNumber: 1,
      episodeCode: "S01E01",
      isDefault: false,
      source: "local",
      origin: "cinema",
      deletable: true,
    };
    fetchMock.mockImplementation((input, init) => {
      if (init?.method === "DELETE") {
        return new Promise<Response>((resolve) => {
          releaseDelete = resolve;
        });
      }
      return Promise.resolve(
        Response.json({
          ok: true,
          subtitles: [
            {
              id: "lsub_1",
              fileName: "字幕组A.S01E01.chs.ass",
              title: "字幕组A.S01E01.chs.ass",
              language: "chi",
              ext: "ass",
              seasonNumber: 1,
              episodeCode: "S01E01",
              isForced: false,
              isHearingImpaired: false,
              deletable: true,
            },
          ],
          capabilities: baseCap({ canConfigureSources: true, canRemoveShared: true, lookupMode: "local", uploadMode: "local" }),
        }),
      );
    });

    const hostCap = baseCap({ canConfigureSources: true, canRemoveShared: true, lookupMode: "local", uploadMode: "local" });
    const render = (withHeader: boolean) =>
      harness.render(() =>
        SubtitleManager(
          baseProps({
            capabilities: hostCap,
            subtitles: [track],
            ...(withHeader ? { onHeaderChange: (h) => { header = h; } } : {}),
          }),
        ),
      );

    // Owned row shows distinct name and includes it in aria-label.
    const listTree = render(true);
    const preferBtn = find<ComponentProps<"button"> & { "data-act"?: string }>(
      listTree,
      (n) => n.props["data-act"] === "prefer-lsub_1",
    )!;
    expect(preferBtn.props["aria-label"]).toContain("字幕组A.S01E01.chs.ass");
    expect(findText(listTree)).toContain("字幕组A.S01E01.chs.ass");

    // Enter delete confirmation and start delete.
    const trashBtn = find<ComponentProps<"button">>(listTree, (n) => String(n.props["aria-label"] ?? "").startsWith("删除字幕"))!;
    trashBtn.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    const confirmTree = render(true);
    const confirmBtn = find<ComponentProps<"button">>(confirmTree, (n) => findText(n) === "从影院删除")!;
    confirmBtn.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    render(true);
    expect(header).toMatchObject({ title: "移除字幕？", backDisabled: true });

    // Without onHeaderChange, inline Back button must be disabled while busy.
    const inlineTree = render(false);
    const inlineBack = find<ComponentProps<"button">>(inlineTree, (n) => n.type === "button" && findText(n) === "返回")!;
    expect(inlineBack.props.disabled).toBe(true);

    releaseDelete(Response.json({ ok: true }));
    await Promise.resolve();
  });

  it("preserves skipped counts and warnings on partial cinema import and probes inline source before reporting connected (M1)", async () => {
    const actionsMod = await import("../../app/actions");
    const saveAssrt = vi.mocked(actionsMod.saveAssrtTokenAction);
    const hostCap = baseCap({ canConfigureSources: true, canRemoveShared: true, lookupMode: "local", uploadMode: "local" });
    fetchMock.mockImplementation((input, init) => {
      if (init?.method === "POST" && String(input) === "/api/subtitles") {
        return Promise.resolve(
          Response.json({
            ok: true,
            scope: "cinema",
            landedCount: 2,
            skippedCount: 1,
            warning: "1 份字幕格式无效已跳过",
            subtitles: [],
          }),
        );
      }
      return Promise.resolve(Response.json({ ok: true, subtitles: [], capabilities: hostCap }));
    });
    const render = () => harness.render(() => SubtitleManager(baseProps({ capabilities: hostCap })));
    const fileInput = find<ComponentProps<"input">>(render(), (n) => n.type === "input" && n.props.type === "file")!;
    fileInput.props.onChange!({
      target: { files: [new File(["1\n00:00:01,000 --> 00:00:02,000\nhi\n"], "pack.zip")], value: "pack.zip" },
    } as unknown as React.ChangeEvent<HTMLInputElement>);
    await vi.waitFor(() => {
      expect(findText(render())).toContain("管理字幕");
    });
    const readyText = findText(render());
    expect(readyText).toContain("主机已收录 · 影院可用");
    expect(readyText).toContain("已导入 2 份字幕");
    expect(readyText).toContain("跳过 1 份");
    expect(readyText).toContain("1 份字幕格式无效已跳过");
    harness.unmount();

    // Now test inline source setup: failed probe must stay in setup and NOT claim connected.
    harness = hookHarness();
    saveAssrt.mockResolvedValueOnce({ success: true });
    const unconfCap = baseCap({ canConfigureSources: true, canRemoveShared: true, lookupMode: "none", uploadMode: "local", availability: "unconfigured" });
    let probeCalls = 0;
    fetchMock.mockImplementation((input) => {
      const u = String(input);
      if (u.startsWith("/api/subtitles/assrt?")) {
        probeCalls += 1;
        return Promise.resolve(Response.json({ ok: false, code: "source_failed", error: "凭据无效" }, { status: 502 }));
      }
      return Promise.resolve(Response.json({ ok: true, subtitles: [], capabilities: probeCalls > 0 || saveAssrt.mock.calls.length > 0 ? hostCap : unconfCap }));
    });
    const renderSetup = () => harness.render(() => SubtitleManager(baseProps({ capabilities: unconfCap })));
    const setupBtn = find<ComponentProps<"button"> & { "data-act"?: string }>(renderSetup(), (n) => n.props["data-act"] === "setup-source")!;
    setupBtn.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    const input = find<ComponentProps<"input">>(renderSetup(), (n) => n.props.id === "subtitle-setup-token")!;
    input.props.onChange!({ target: { value: "bad-token" } } as unknown as React.ChangeEvent<HTMLInputElement>);
    const form = find<ComponentProps<"form">>(renderSetup(), (n) => n.type === "form" && n.props.className === "m2-sub-setup")!;
    form.props.onSubmit!({ preventDefault() {} } as unknown as React.SubmitEvent<HTMLFormElement>);
    await vi.waitFor(() => {
      expect(findText(renderSetup())).toContain("凭据已保存，但连接验证失败");
    });
    expect(findText(renderSetup())).not.toContain("已连接，可以直接查找");
    expect(find<ComponentProps<"form">>(renderSetup(), (n) => n.type === "form" && n.props.className === "m2-sub-setup")).toBeDefined();
    harness.unmount();

    // Passing probe switches back to browse and reports connected.
    harness = hookHarness();
    saveAssrt.mockResolvedValueOnce({ success: true });
    fetchMock.mockImplementation((input) => {
      const u = String(input);
      if (u.startsWith("/api/subtitles/assrt?")) {
        return Promise.resolve(Response.json({ candidates: [], capabilities: hostCap }));
      }
      return Promise.resolve(Response.json({ ok: true, subtitles: [], capabilities: hostCap }));
    });
    const renderOk = () => harness.render(() => SubtitleManager(baseProps({ capabilities: unconfCap })));
    const setupBtn2 = find<ComponentProps<"button"> & { "data-act"?: string }>(renderOk(), (n) => n.props["data-act"] === "setup-source")!;
    setupBtn2.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    const input2 = find<ComponentProps<"input">>(renderOk(), (n) => n.props.id === "subtitle-setup-token")!;
    input2.props.onChange!({ target: { value: "good-token" } } as unknown as React.ChangeEvent<HTMLInputElement>);
    const form2 = find<ComponentProps<"form">>(renderOk(), (n) => n.type === "form" && n.props.className === "m2-sub-setup")!;
    form2.props.onSubmit!({ preventDefault() {} } as unknown as React.SubmitEvent<HTMLFormElement>);
    await vi.waitFor(() => {
      expect(findText(renderOk())).toContain("射手网已连接，可以直接查找。");
    });
  });
  it("P1 presents an actionable partial result, expands the package in place and imports exactly one version", async () => {
    const cap = baseCap();
    const ref = "a".repeat(43), selected = "b".repeat(43);
    const row = { ref, source: "assrt", lang: "简英双语", title: "AMZN WEB-DL · KyoGo", format: "zip", versions: 8, matched: true };
    const bodies: Record<string, unknown>[] = [];
    let aborted = false;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith("/api/subtitles/assrt?")) {
        init?.signal?.addEventListener("abort", () => { aborted = true; });
        return new Response(new ReadableStream({
          start(c) {
            const frame = new TextEncoder().encode(JSON.stringify({ candidates: [row], pending: 1 }) + "\n");
            c.enqueue(frame.slice(0, 90)); c.enqueue(frame.slice(90));
          },
        }), { headers: { "content-type":"application/x-ndjson" } });
      }
      if (url === "/api/subtitles/assrt") {
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        if (body.op === "versions") return Response.json({ candidates: [
          { ...row, ref:selected, format:"srt", versions:undefined }, { ...row, ref:"c".repeat(43), format:"ass", versions:undefined },
        ] });
        return Response.json({ ok:true, scope:"cinema", landedCount:1, selectedId:"lsub_test", subtitles:[
          { id:"lsub_test", title:"简英双语", ext:"srt", episodeCode:"S01E01", seasonNumber:1 },
        ] });
      }
      return Response.json({ capabilities:cap, subtitles:[] });
    });
    const render = () => harness.render(() => SubtitleManager(baseProps({capabilities:cap})));
    const click = (name: string) => {
      const action = find<ComponentProps<"button">>(render(), n => findText(n) === name && typeof n.props.onClick === "function");
      expect(action, name).toBeDefined();
      expect(action?.props.disabled).not.toBe(true);
      action!.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    };
    find<ComponentProps<"form">>(render(), n => n.type === "form")!.props.onSubmit!({preventDefault(){}} as React.SubmitEvent<HTMLFormElement>);
    await vi.waitFor(() => expect(findText(render())).toContain("已找到 1 份，另一来源仍在查找"));
    expect(findText(render())).toContain("8 个版本");
    expect(findText(render())).not.toMatch(/未标注语言|字幕 5|用在哪儿|台词预览/);
    click("查看版本");
    await vi.waitFor(() => expect(findText(render())).toContain("简英双语 · SRT"));
    expect(aborted).toBe(false);
    expect(bodies).toHaveLength(1);
    const pick = find<ComponentProps<"button">>(render(), n => n.props["aria-label"] === "选用 简英双语 · SRT");
    expect(pick).toBeDefined();
    pick!.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    await vi.waitFor(() => expect(findText(render())).toContain("影院可用"));
    expect(bodies).toMatchObject([{ op:"versions", ref }, { ref:selected }]);
  });

});
