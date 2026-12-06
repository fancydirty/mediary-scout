import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CueBrainDocRecord, CueWorkspaceFileRecord } from "../../lib/cue/shared";

const h = vi.hoisted(() => ({
  hookMode: false,
  isDesktop: true,
  currentKey: "root",
  cursor: 0,
  slotsByKey: new Map<string, unknown[]>(),
  depsByKey: new Map<string, Array<readonly unknown[] | undefined>>(),
  streamdownCalls: [] as Array<{
    children?: unknown;
    mode?: unknown;
    skipHtml?: unknown;
    components?: Record<string, (props: Record<string, unknown>) => unknown>;
  }>,
  activeTabsValue: "write",
  onTabsChange: null as ((val: string) => void) | null,
}));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      if (!h.hookMode) {
        return actual.useState(initial);
      }
      const key = h.currentKey;
      let slots = h.slotsByKey.get(key);
      if (!slots) {
        slots = [];
        h.slotsByKey.set(key, slots);
      }
      const idx = h.cursor++;
      if (!(idx in slots)) {
        slots[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const curSlots = h.slotsByKey.get(key)!;
        const prev = curSlots[idx] as T;
        curSlots[idx] = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      };
      return [slots[idx] as T, setState] as const;
    },
    useCallback: <T extends (...args: never[]) => unknown>(callback: T, deps: readonly unknown[]) => {
      if (!h.hookMode) return actual.useCallback(callback, deps);
      const key = h.currentKey;
      const idx = h.cursor++;
      const slots = h.slotsByKey.get(key)!;
      const cache = slots[idx] as { callback: T; deps: readonly unknown[] } | undefined;
      if (!cache || deps.some((dep, i) => !Object.is(dep, cache.deps[i]))) slots[idx] = { callback, deps };
      return (slots[idx] as NonNullable<typeof cache>).callback;
    },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      if (!h.hookMode) {
        return actual.useEffect(effect, deps);
      }
      const key = h.currentKey;
      let prevList = h.depsByKey.get(key);
      if (!prevList) {
        prevList = [];
        h.depsByKey.set(key, prevList);
      }
      const idx = h.cursor++;
      const prev = prevList[idx];
      const changed =
        prev === undefined ||
        deps === undefined ||
        prev.length !== deps.length ||
        deps.some((d, i) => !Object.is(d, prev[i]));
      if (changed) {
        prevList[idx] = deps;
        effect();
      }
    },
    useContext: (ctx: { _currentValue?: unknown }) => {
      if (!h.hookMode) {
        return actual.useContext(ctx as never);
      }
      return ctx?._currentValue;
    },
  };
});

vi.mock("motion/react", () => ({
  AnimatePresence: ({ children }: { children?: ReactNode }) =>
    createElement("div", null, children),
  motion: {
    aside: ({ children, ...props }: Record<string, unknown>) =>
      createElement("aside", props, children as ReactNode),
  },
}));

vi.mock("streamdown", () => ({
  Streamdown: (props: {
    children?: ReactNode;
    mode?: string;
    skipHtml?: boolean;
    components?: Record<string, (p: Record<string, unknown>) => unknown>;
    className?: string;
  }) => {
    h.streamdownCalls.push(props);
    return createElement(
      "div",
      { "data-testid": "streamdown", className: props.className },
      props.children,
    );
  },
}));

vi.mock("next/link", () => ({
  default: ({ children, ...props }: Record<string, unknown>) =>
    createElement("a", props, children as never),
}));

vi.mock("../../lib/use-is-desktop", () => ({
  useIsDesktop: () => h.isDesktop,
}));

vi.mock("../ui/button", () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    asChild: _asChild,
    ...props
  }: Record<string, unknown>) =>
    createElement("button", { type: "button", ...props }, children as ReactNode),
}));

vi.mock("../ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open === false ? null : createElement("div", { "data-slot": "dialog" }, children),
  DialogContent: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement("div", { "data-slot": "dialog-content", className }, children),
  DialogTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement("h2", { className }, children),
  DialogDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement("p", { className }, children),
}));

vi.mock("../ui/tabs", () => ({
  Tabs: ({
    value,
    onValueChange,
    children,
    className,
  }: {
    value: string;
    onValueChange?: (v: string) => void;
    children?: ReactNode;
    className?: string;
  }) => {
    h.activeTabsValue = value;
    h.onTabsChange = onValueChange ?? null;
    return createElement("div", { "data-slot": "tabs", "data-value": value, className }, children);
  },
  TabsList: ({ children, ...rest }: Record<string, unknown>) =>
    createElement("div", { role: "tablist", ...rest }, children as ReactNode),
  TabsTrigger: ({ value, children, ...props }: { value: string; children?: ReactNode; disabled?: boolean }) =>
    createElement(
      "button",
      {
        type: "button",
        role: "tab",
        ...props,
        "data-tab-value": value,
        onClick: () => h.onTabsChange?.(value),
      },
      children,
    ),
  TabsContent: ({ value, children, className }: { value: string; children?: ReactNode; className?: string }) =>
    h.activeTabsValue === value
      ? createElement("div", { role: "tabpanel", className }, children)
      : null,
}));

vi.mock("../ui/drawer", () => ({
  Drawer: ({ children }: { children?: ReactNode }) => createElement("div", { "data-slot": "drawer" }, children),
  DrawerContent: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  DrawerTitle: ({ children }: { children?: ReactNode }) => createElement("h2", null, children),
  DrawerDescription: ({ children }: { children?: ReactNode }) => createElement("p", null, children),
}));

import { CueMarkdown } from "./cue-markdown";
import {
  BrainDocEditorModal,
  CueCompanionInspector,
  type CueCompanionInspectorProps,
} from "./cue-companion-inspector";

interface CollectedElement {
  type: string;
  props: Record<string, unknown>;
  text: string;
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  return isValidElement<{ children?: ReactNode }>(node) ? extractText(node.props.children) : "";
}

// Hook and primitive stubs keep interaction tests runnable in the project's Node-only Vitest setup.
function walkTree(node: ReactNode, path = "root"): CollectedElement[] {
  if (Array.isArray(node)) return node.flatMap((item, idx) => walkTree(item, `${path}[${idx}]`));
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  const { type, props, key } = node;
  if (typeof type === "function") {
    const saved = [h.currentKey, h.cursor] as const;
    h.currentKey = `${path}/${type.name}:${key ?? ""}`;
    h.cursor = 0;
    const rendered = (type as (props: Record<string, unknown>) => ReactNode)(props);
    const componentPath = h.currentKey;
    [h.currentKey, h.cursor] = saved;
    return walkTree(rendered, componentPath);
  }
  if (typeof type !== "string" && type !== Symbol.for("react.fragment")) return [];
  const children = props.children as ReactNode;
  const el = typeof type === "string" ? [{ type, props, text: extractText(children) }] : [];
  return [...el, ...walkTree(children, `${path}/${String(type)}`)];
}

const sampleSoulDoc: CueBrainDocRecord = {
  id: "soul", filename: "SOUL.md", title: "影伴性格", shortTitle: "性格",
  subtitle: "语气风格与审美立场", aboutThisFile: "旧档案的说明",
  content: "# 偏爱冷峻科幻", updatedAt: "2026-12-01T10:00:00.000Z", isCustomized: true,
};

function file(path: string, title: string, options: Partial<CueWorkspaceFileRecord> = {}): CueWorkspaceFileRecord {
  const kind: "root" | "memory" = path.startsWith("memories/") ? "memory" : "root";
  const builtin = !path.includes("/");
  return {
    path, title, kind, slug: path.split("/").at(-1)!.replace(/\.md$/, ""),
    subtitle: "触发说明", summary: "触发说明", content: `# ${title}`, builtin, resettable: builtin,
    deletable: !builtin, locked: false, maxChars: path === "MEMORY.md" ? 4800 : 6000,
    readToken: "0123456789abcdef", updatedAt: "2026-12-01T10:00:00.000Z", ...options,
  };
}
const soul = file("SOUL.md", "影伴性格", { content: sampleSoulDoc.content, maxChars: 4000 });
const memory = file("MEMORY.md", "记忆索引", { content: "# 记忆索引\n\n## 专题记忆索引\n- [慢电影](memories/slow-cinema.md) — 触发说明" });
const topic = file("memories/slow-cinema.md", "慢电影");
const directorTopic = file("memories/director-retrospective.md", "导演回顾");
const initialWorkspace = [soul, memory, topic, directorTopic];
const noop = () => undefined;
const onToast = vi.fn();
const props: CueCompanionInspectorProps = {
  open: true, onOpenChange: noop, activeTab: "brain", onTabChange: noop,
  livePresence: { tone: "ok", label: "" }, modelLabel: "Gemini", activeQueueCount: 0, recaps: [],
  attentionItems: [], workspaceFiles: initialWorkspace, isDemo: false, busy: false,
  onSubmitPrompt: noop, onOpenMedia: noop, onToast,
};

function renderHarness(render: () => ReactElement) {
  h.hookMode = true;
  const snapshot = () => {
    h.cursor = 0;
    h.streamdownCalls = [];
    return walkTree(render());
  };
  const button = (label: string | RegExp) => snapshot().find((el) => {
    if (el.type !== "button") return false;
    const name = String(el.props["aria-label"] ?? el.text);
    return typeof label === "string" ? name === label : label.test(name);
  });
  const click = (label: string | RegExp) => {
    const target = button(label);
    expect(target, `button ${label}`).toBeDefined();
    expect(target!.props.disabled).not.toBe(true);
    (target!.props.onClick as () => void)();
  };
  const field = (label: string) => {
    const inputLabel = snapshot().find((el) => el.type === "label" && el.text.startsWith(label));
    expect(inputLabel, `input ${label}`).toBeDefined();
    return walkTree(inputLabel!.props.children as ReactNode).find(({ type }) => type === "input" || type === "textarea")!;
  };
  const change = (label: string, value: string) => (field(label).props.onChange as (event: unknown) => void)({ target: { value } });
  const submit = (label: string) => {
    const submitButton = button(label);
    expect(submitButton).toBeDefined();
    expect(submitButton!.props.disabled).not.toBe(true);
    const form = snapshot().find((el) => el.type === "form");
    (form!.props.onSubmit as (event: unknown) => void)({ preventDefault: noop });
  };
  const markdown = () => { snapshot(); return h.streamdownCalls[0]?.children; };
  return { snapshot, button, click, field, change, submit, markdown };
}

function stubWorkspace(initial = initialWorkspace) {
  let files = initial;
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method, body });
    if (url === "/api/cue/workspace" && method === "GET") return Response.json({ files });
    if (url === "/api/cue/workspace" && method === "PUT") {
      const existing = files.find((record) => record.path === body.path);
      if (existing && existing.readToken !== body.readToken) return Response.json({ error: "stale_token" }, { status: 409 });
      const { readToken: _token, ...rest } = body;
      const next = { ...(existing ?? file(body.path, body.title)), ...rest, readToken: requests.length.toString(16).padStart(16, "0") };
      files = [...files.filter((record) => record.path !== body.path), next];
      return Response.json({ ok: true });
    }
    if (url.startsWith("/api/cue/workspace?") && method === "DELETE") {
      const path = new URL(url, "http://localhost").searchParams.get("path");
      const original = initialWorkspace.find((record) => record.path === path && record.resettable);
      files = files.filter((record) => record.path !== path);
      if (original) files.push(original);
      return Response.json({ ok: true });
    }
    if (url === "/api/cue/memories/consolidate" && method === "POST") {
      files = files.map((record) => record.path === "MEMORY.md" ? { ...record, content: "# 导入的偏好" } : record);
      return Response.json({ ok: true });
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return requests;
}

function inspectorHarness(overrides: Partial<CueCompanionInspectorProps> = {}) {
  let options = { ...props, ...overrides };
  const onWorkspaceFilesChange = vi.fn((workspaceFiles: CueWorkspaceFileRecord[]) => {
    if (options.workspaceFiles !== undefined) options = { ...options, workspaceFiles };
  });
  const view = renderHarness(() => createElement(CueCompanionInspector, { ...options, onWorkspaceFilesChange }));
  return { ...view, onWorkspaceFilesChange, update: (next: Partial<CueCompanionInspectorProps>) => { options = { ...options, ...next }; } };
}

afterEach(() => {
  h.hookMode = false;
  h.currentKey = "root";
  h.cursor = 0;
  h.slotsByKey.clear();
  h.depsByKey.clear();
  h.streamdownCalls = [];
  h.onTabsChange = null;
  h.isDesktop = true;
  onToast.mockClear();
  vi.unstubAllGlobals();
});

describe("Cue Markdown workspace", () => {
  it("renders SOUL.md, MEMORY.md index, and memories/ list without skills or legacy form controls", () => {
    const html = renderToStaticMarkup(createElement(CueCompanionInspector, {
      ...props, workspaceFiles: initialWorkspace.map((entry) => entry === directorTopic ? { ...entry, locked: true } : entry),
    }));
    for (const text of ["Gemini", "影伴性格", "SOUL.md · 12.01.26", "记忆索引", "MEMORY.md · 12.01.26", "专题记忆", topic.path, "导演回顾", directorTopic.path, "已锁定"])
      expect(html).toContain(text);
    for (const text of ["手艺", "skills/", "在线 · 随时可聊", "播放设备", "选源与语言规则", "最近记住的偏好", "TOOLS.md", "USER.md", "PROACTIVE.md"])
      expect(html).not.toContain(text);
    expect(html).not.toContain("清空聊天记录");
  });

  it("fetches an empty controlled workspace on open and supports legacy fixtures with local state", async () => {
    const requests = stubWorkspace();
    const controlled = inspectorHarness({ workspaceFiles: [] });
    controlled.snapshot();
    await vi.waitFor(() => expect(controlled.button(/导演回顾/)).toBeDefined());
    expect(controlled.onWorkspaceFilesChange).toHaveBeenCalledWith(initialWorkspace);
    expect(requests.map(({ method }) => method)).toEqual(["GET"]);

    h.slotsByKey.clear();
    h.depsByKey.clear();
    const legacy = inspectorHarness({
      workspaceFiles: undefined,
      brainDocs: [sampleSoulDoc],
      memories: [{ id: "m1", accountId: "a1", key: "taste:scifi", content: "喜欢硬科幻", updatedAt: "2026-12-01" }],
    });
    expect(legacy.button(/观影口味与常驻偏好/)).toBeDefined();
    expect(legacy.button(/记忆索引/)).toBeDefined();
    await vi.waitFor(() => expect(legacy.button(/导演回顾/)).toBeDefined());
  });

  it("reads, jumps via MEMORY.md index link, edits, saves twice with fresh read tokens, then restores the built-in template", async () => {
    const requests = stubWorkspace();
    const view = inspectorHarness();
    view.click(/记忆索引/);
    expect(view.markdown()).toBe(
      memory.content.replace("(memories/slow-cinema.md)", "(https://cue-workspace.local/memories/slow-cinema.md)"),
    );
    const linkRenderer = h.streamdownCalls[0]?.components?.a;
    expect(linkRenderer).toBeDefined();
    const linkBtn = walkTree(
      linkRenderer!({ href: "https://cue-workspace.local/memories/slow-cinema.md", children: "慢电影" }) as ReactNode,
    ).find((el) => el.type === "button");
    expect(linkBtn).toBeDefined();
    (linkBtn!.props.onClick as () => void)();
    expect(view.markdown()).toBe(topic.content);
    view.click("关闭");
    view.click(/记忆索引/);
    expect(view.snapshot().some((el) => el.text.includes("关于此文件"))).toBe(true);
    expect(view.snapshot().some((el) => el.type === "textarea")).toBe(false);
    view.click("编辑");
    expect(view.field("Markdown 正文").props.value).toBe(memory.content);
    expect(view.field("Markdown 正文").props.maxLength).toBe(memory.maxChars);
    view.change("Markdown 正文", "# 第一次保存");
    view.submit("保存更改");
    await vi.waitFor(() => expect(view.markdown()).toBe("# 第一次保存"));
    view.click("编辑");
    view.change("Markdown 正文", "# 第二次保存");
    view.submit("保存更改");
    await vi.waitFor(() => expect(view.markdown()).toBe("# 第二次保存"));
    expect(requests).toEqual([
      { url: "/api/cue/workspace", method: "PUT", body: { path: memory.path, readToken: memory.readToken, content: "# 第一次保存" } },
      { url: "/api/cue/workspace", method: "GET", body: undefined },
      { url: "/api/cue/workspace", method: "PUT", body: { path: memory.path, readToken: "0000000000000001", content: "# 第二次保存" } },
      { url: "/api/cue/workspace", method: "GET", body: undefined },
    ]);
    view.click("编辑");
    view.click("恢复默认");
    expect(requests).toHaveLength(4);
    view.click("确认恢复默认");
    await vi.waitFor(() =>
      expect(view.markdown()).toBe(
        memory.content.replace("(memories/slow-cinema.md)", "(https://cue-workspace.local/memories/slow-cinema.md)"),
      ),
    );
    expect(requests.slice(4).map(({ method, url }) => [method, url])).toEqual([
      ["DELETE", "/api/cue/workspace?path=MEMORY.md&readToken=0000000000000003"], ["GET", "/api/cue/workspace"],
    ]);
  });

  it("preserves an in-progress draft when a newer token arrives instead of overwriting the agent's version", () => {
    const requests = stubWorkspace();
    const view = inspectorHarness();
    view.click(/记忆索引/);
    view.click("编辑");
    view.change("Markdown 正文", "# 草稿");
    view.update({ workspaceFiles: initialWorkspace.map((entry) => entry === memory ? { ...entry, readToken: "fedcba9876543210", content: "# 新版本" } : entry) });
    expect(view.field("Markdown 正文").props.value).toBe("# 草稿");
    expect(view.button("保存更改")?.props.disabled).toBe(true);
    expect(view.snapshot().some((el) => el.props.role === "alert" && el.text.includes("文件已被更新"))).toBe(true);
    expect(requests).toEqual([]);
  });

  it("refreshes a focused dynamic topic memory, yields the mobile drawer, then locks, unlocks, edits and deletes it", async () => {
    h.isDesktop = false;
    const requests = stubWorkspace();
    const onFocusedFilePathHandled = vi.fn();
    const view = inspectorHarness({ workspaceFiles: [soul, memory], focusedFilePath: directorTopic.path, onFocusedFilePathHandled });
    expect(view.snapshot().some((el) => el.props["data-slot"] === "drawer")).toBe(true);
    await vi.waitFor(() => expect(view.markdown()).toBe(directorTopic.content));
    expect(onFocusedFilePathHandled).toHaveBeenCalledTimes(1);
    expect(view.snapshot().some((el) => el.props["data-slot"] === "drawer")).toBe(false);
    view.click("锁定记忆");
    await vi.waitFor(() => expect(view.button("解锁记忆")?.props.disabled).toBe(false));
    expect(view.button("编辑")?.props.disabled).toBe(true);
    view.click("解锁记忆");
    await vi.waitFor(() => expect(view.button("编辑")?.props.disabled).toBe(false));
    view.click("编辑");
    view.change("标题", "作者回顾");
    view.change("一句话触发说明", "整理作者片单时查阅");
    view.submit("保存更改");
    await vi.waitFor(() => expect(view.snapshot().some((el) => el.type === "h2" && el.text === "作者回顾")).toBe(true));
    expect(requests.filter(({ method }) => method === "PUT").map(({ body }) => body)).toEqual([
      { path: directorTopic.path, locked: true, readToken: directorTopic.readToken },
      { path: directorTopic.path, locked: false, readToken: "0000000000000002" },
      { path: directorTopic.path, title: "作者回顾", subtitle: "整理作者片单时查阅", content: directorTopic.content, readToken: "0000000000000004" },
    ]);
    view.click("编辑");
    view.click("删除文件");
    view.click("确认删除文件");
    await vi.waitFor(() => expect(view.snapshot().some((el) => el.props["data-slot"] === "drawer")).toBe(true));
    expect(view.button(/作者回顾/)).toBeUndefined();
    expect(requests.slice(-2).map(({ method, url }) => [method, url])).toEqual([
      ["DELETE", "/api/cue/workspace?path=memories%2Fdirector-retrospective.md&readToken=0000000000000006"], ["GET", "/api/cue/workspace"],
    ]);
  });

  it("creates a memories/ Markdown file and opens it in reading mode", async () => {
    const requests = stubWorkspace();
    const view = inspectorHarness();
    view.click("新建专题记忆文件");
    view.change("文件名标识", "Q");
    expect(view.button("新建文件")?.props.disabled).toBe(true);
    view.change("文件名标识", "Auteur Notes");
    view.change("标题", "作者笔记");
    view.change("一句话触发说明", "讨论作者电影时查阅");
    expect(view.field("Markdown 正文").props.value).toBe("# 作者笔记\n\n");
    const path = "memories/auteur-notes.md";
    expect(view.snapshot().some((el) => el.type === "code" && el.text === path)).toBe(true);
    view.submit("新建文件");
    await vi.waitFor(() => expect(view.markdown()).toBe("# 作者笔记\n\n"));
    expect(requests.find(({ method }) => method === "PUT")).toEqual({
      url: "/api/cue/workspace", method: "PUT", body: { path, op: "create", title: "作者笔记", subtitle: "讨论作者电影时查阅", content: "# 作者笔记\n\n" },
    });
  });

  it("copies the import prompt, imports raw notes, then reloads MEMORY.md", async () => {
    const requests = stubWorkspace();
    const copy = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    const view = inspectorHarness();
    view.click("导入外部记忆…");
    view.click("复制提示词");
    expect(copy).toHaveBeenCalledWith(expect.stringContaining("字幕"));
    expect(copy).not.toHaveBeenCalledWith(expect.stringContaining("设备"));
    await vi.waitFor(() => expect(view.button("导入记忆")?.props.disabled).toBe(true));
    view.change("粘贴整理结果", "更喜欢原声字幕。");
    await vi.waitFor(() => expect(view.button("导入记忆")?.props.disabled).toBe(false));
    view.submit("导入记忆");
    await vi.waitFor(() => expect(view.markdown()).toBe("# 导入的偏好"));
    expect(requests).toEqual([
      { url: "/api/cue/memories/consolidate", method: "POST", body: { mode: "import", rawText: "更喜欢原声字幕。" } },
      { url: "/api/cue/workspace", method: "GET", body: undefined },
    ]);
  });

  it.each([true, false])("confirms clear history only from the workspace footer (keep memories: %s)", async (keep) => {
    const onRequestClearHistory = vi.fn(async () => undefined);
    const view = inspectorHarness({ onRequestClearHistory });
    view.click("清空聊天记录…");
    expect(onRequestClearHistory).not.toHaveBeenCalled();
    const checkbox = view.field("保留全部 .md 记忆档案");
    expect(checkbox.props.checked).toBe(true);
    if (!keep) (checkbox.props.onChange as (event: unknown) => void)({ target: { checked: false } });
    view.click("确认清空");
    await vi.waitFor(() => expect(view.button("确认清空")).toBeUndefined());
    expect(onRequestClearHistory).toHaveBeenCalledExactlyOnceWith(keep);
  });

  it("keeps attention links and direct retry intact", async () => {
    const fetchMock = vi.fn(async () => Response.json({ status: "retried" }));
    vi.stubGlobal("fetch", fetchMock);
    const onAttentionItemRetried = vi.fn();
    const attention = { detail: "详情", suggestedPrompt: "核查", createdAt: "2026-12-02T01:00:00.000Z" };
    const view = inspectorHarness({ activeTab: "attention", onAttentionItemRetried, attentionItems: [
      { ...attention, id: "drive", kind: "drive_frozen", title: "115 凭证过期", actionHref: "/settings?tab=drives" },
      { ...attention, id: "retry", kind: "retriable_failed_run", title: "沙丘2", workflowRunId: "run_99" },
      { ...attention, id: "foreign", kind: "foreign_work_detected", title: "异形", workflowRunId: "run_fw_1" },
    ] });
    expect(view.snapshot().filter((el) => el.type === "a").map((el) => el.props.href)).toEqual(["/settings?tab=drives", "/foreign-work/run_fw_1"]);
    expect(view.button("待确认3")).toBeDefined();
    expect(view.button("影伴档案")).toBeDefined();
    view.click("重试");
    await vi.waitFor(() => expect(onAttentionItemRetried).toHaveBeenCalledWith("retry"));
    expect(fetchMock).toHaveBeenCalledWith("/api/activity/retry", expect.objectContaining({ method: "POST", body: '{"runId":"run_99"}' }));
  });
});

describe("shared Markdown shell", () => {
  it("renders static Markdown without HTML or external images", () => {
    renderToStaticMarkup(createElement(CueMarkdown, null, "# 标题\n\n![tracker](https://example.test/p.png)"));
    expect(h.streamdownCalls).toHaveLength(1);
    const call = h.streamdownCalls[0]!;
    expect(call).toMatchObject({ mode: "static", skipHtml: true });
    expect(call.components?.img?.({ src: "https://example.test/p.png" })).toBeNull();
  });

  it("keeps the Feed's BrainDocEditorModal initial edit mode, legacy API, and saved-doc callback", async () => {
    let doc: CueBrainDocRecord = { ...sampleSoulDoc, id: "proactive", filename: "PROACTIVE.md", title: "推送偏好" };
    const fetchMock = vi.fn(async () => Response.json({ ok: true, doc: { ...doc, content: "# 新推送设置" } }));
    vi.stubGlobal("fetch", fetchMock);
    const view = renderHarness(() => createElement(BrainDocEditorModal, {
      doc, isDemo: false, onClose: noop, onSaved: (updated) => { doc = updated; }, onToast, initialMode: "edit",
    }));
    expect(view.field("Markdown 正文").props.value).toBe(doc.content);
    view.change("Markdown 正文", "# 新推送设置");
    view.submit("保存更改");
    await vi.waitFor(() => expect(view.markdown()).toBe("# 新推送设置"));
    expect(fetchMock).toHaveBeenCalledWith("/api/cue/brain", expect.objectContaining({ method: "PUT", body: JSON.stringify({ docId: "proactive", content: "# 新推送设置" }) }));
  });
});
