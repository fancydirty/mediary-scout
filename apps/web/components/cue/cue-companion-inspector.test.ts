import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CueBrainDocRecord, CueSkillRecord } from "../../lib/cue/shared";

const h = vi.hoisted(() => ({
  hookMode: false,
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
  useIsDesktop: () => true,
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
  TabsTrigger: ({ value, children }: { value: string; children?: ReactNode }) =>
    createElement(
      "button",
      {
        type: "button",
        role: "tab",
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

import { CueMarkdown } from "./cue-markdown";
import {
  BrainDocEditorModal,
  CueCompanionInspector,
  SkillEditorModal,
} from "./cue-companion-inspector";

interface CollectedElement {
  type: string;
  props: Record<string, unknown>;
  text: string;
}

function extractText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement(node)) {
    return extractText((node.props as { children?: ReactNode }).children);
  }
  return "";
}

function walkTree(
  node: ReactNode,
  out: CollectedElement[] = [],
  pathPrefix = "root",
): CollectedElement[] {
  if (node == null || typeof node === "boolean") return out;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      walkTree(node[i], out, `${pathPrefix}[${i}]`);
    }
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (typeof el.type === "function") {
    const fn = el.type as ((p: Record<string, unknown>) => ReactNode) & { name?: string };
    const compKey = `${pathPrefix}/${fn.name || "Component"}`;
    const prevKey = h.currentKey;
    const prevCursor = h.cursor;
    h.currentKey = compKey;
    h.cursor = 0;
    let rendered: ReactNode;
    try {
      rendered = fn(el.props);
    } finally {
      h.currentKey = prevKey;
      h.cursor = prevCursor;
    }
    return walkTree(rendered, out, compKey);
  }
  if (typeof el.type === "string") {
    out.push({
      type: el.type,
      props: el.props,
      text: extractText(el.props.children as ReactNode),
    });
  }
  walkTree(el.props.children as ReactNode, out, `${pathPrefix}/${String(el.type)}`);
  return out;
}

const sampleSoulDoc: CueBrainDocRecord = {
  id: "soul",
  filename: "SOUL.md",
  title: "影伴性格",
  shortTitle: "性格",
  subtitle: "决定影伴的说话语气与审美立场",
  aboutThisFile: "这里曾是手搓的关于这份档案绿竖条说明框文本",
  content: "# 审美立场\n\n偏爱**冷峻科幻**与胶片质感。",
  updatedAt: "2026-12-01T10:00:00.000Z",
  isCustomized: true,
};

describe("CueMarkdown, BrainDocEditorModal, SkillEditorModal & CueCompanionInspector", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    h.hookMode = false;
    h.currentKey = "root";
    h.cursor = 0;
    h.slotsByKey.clear();
    h.depsByKey.clear();
    h.streamdownCalls = [];
    h.onTabsChange = null;
    globalThis.fetch = originalFetch;
  });

  it("CueMarkdown forwards mode='static', skipHtml=true, and suppresses img rendering to null", () => {
    renderToStaticMarkup(createElement(CueMarkdown, null, "# 标题\n\n![tracker](https://evil.example/p.png)"));
    expect(h.streamdownCalls).toHaveLength(1);
    const call = h.streamdownCalls[0]!;
    expect(call.mode).toBe("static");
    expect(call.skipHtml).toBe(true);
    expect(call.children).toBe("# 标题\n\n![tracker](https://evil.example/p.png)");
    expect(typeof call.components?.img).toBe("function");
    expect(call.components!.img!({ src: "https://evil.example/p.png" })).toBeNull();
  });

  it("opens in clean reading mode by default without textarea, '关于这份档案', or font-mono", () => {
    const html = renderToStaticMarkup(
      createElement(BrainDocEditorModal, {
        doc: sampleSoulDoc,
        isDemo: false,
        onClose: vi.fn(),
        onSaved: vi.fn(),
        onToast: vi.fn(),
      }),
    );

    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("关于这份档案");
    expect(html).not.toContain(sampleSoulDoc.aboutThisFile);
    expect(html).toContain("编辑");
    expect(html).toContain("关闭");
    expect(h.streamdownCalls).toHaveLength(1);
    expect(h.streamdownCalls[0]!.children).toBe(sampleSoulDoc.content);
  });

  it("transitions read -> edit -> preview -> cancel -> edit -> save while staying open in reading mode with updated content", async () => {
    let currentDoc = { ...sampleSoulDoc };
    let modalClosed = false;
    const toasts: string[] = [];
    const putBodies: unknown[] = [];

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      putBodies.push(JSON.parse(String(init?.body ?? "{}")));
      const updatedDoc: CueBrainDocRecord = {
        ...currentDoc,
        content: "# 全新性格\n\n干脆利落，少说废话。",
        updatedAt: "2026-12-02T05:00:00.000Z",
        isCustomized: true,
      };
      return new Response(JSON.stringify({ ok: true, doc: updatedDoc }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    h.hookMode = true;
    const renderSnapshot = () => {
      h.cursor = 0;
      h.streamdownCalls = [];
      return walkTree(
        createElement(BrainDocEditorModal, {
          doc: currentDoc,
          isDemo: false,
          onClose: () => {
            modalClosed = true;
          },
          onSaved: (updated) => {
            currentDoc = updated;
          },
          onToast: (msg) => toasts.push(msg),
        }),
      );
    };

    // 1. Default reading mode
    let els = renderSnapshot();
    expect(els.some((e) => e.type === "textarea")).toBe(false);
    const editBtn = els.find((e) => e.type === "button" && e.text.includes("编辑"));
    expect(editBtn).toBeDefined();

    // 2. Click "编辑" -> non-monospace textarea + "编辑 / 预览" tabs appear
    (editBtn!.props.onClick as () => void)();
    els = renderSnapshot();
    const textarea = els.find((e) => e.type === "textarea");
    expect(textarea).toBeDefined();
    expect(String(textarea!.props.className ?? "")).not.toContain("font-mono");
    expect(els.some((e) => e.type === "button" && e.props.role === "tab" && e.text === "编辑")).toBe(true);
    expect(els.some((e) => e.type === "button" && e.props.role === "tab" && e.text === "预览")).toBe(true);

    // Type draft text & switch to "预览" tab -> MuseMarkdown renders the draft
    (textarea!.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "# 草稿预览\n\n临时修改内容" },
    });
    const previewTab = els.find((e) => e.type === "button" && e.props.role === "tab" && e.text === "预览");
    (previewTab!.props.onClick as () => void)();
    els = renderSnapshot();
    expect(h.streamdownCalls).toHaveLength(1);
    expect(h.streamdownCalls[0]!.children).toBe("# 草稿预览\n\n临时修改内容");

    // 3. Click "取消" -> discards draft and returns to reading mode showing original doc.content
    const cancelBtn = els.find((e) => e.type === "button" && e.text === "取消");
    expect(cancelBtn).toBeDefined();
    (cancelBtn!.props.onClick as () => void)();
    els = renderSnapshot();
    expect(els.some((e) => e.type === "textarea")).toBe(false);
    expect(h.streamdownCalls[0]!.children).toBe(sampleSoulDoc.content);

    // 4. Re-enter edit, modify draft, click "保存更改" -> calls PUT /api/muse/brain, stays open in reading mode with new content!
    const editAgainBtn = els.find((e) => e.type === "button" && e.text.includes("编辑"));
    (editAgainBtn!.props.onClick as () => void)();
    els = renderSnapshot();
    const textarea2 = els.find((e) => e.type === "textarea")!;
    (textarea2.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "# 全新性格\n\n干脆利落，少说废话。" },
    });
    els = renderSnapshot();
    const saveBtn = els.find((e) => e.type === "button" && e.text.includes("保存更改"));
    expect(saveBtn).toBeDefined();
    (saveBtn!.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 15));

    expect(putBodies).toEqual([
      { docId: "soul", content: "# 全新性格\n\n干脆利落，少说废话。" },
    ]);
    expect(modalClosed).toBe(false);

    els = renderSnapshot();
    expect(els.some((e) => e.type === "textarea")).toBe(false);
    expect(h.streamdownCalls).toHaveLength(1);
    expect(h.streamdownCalls[0]!.children).toBe("# 全新性格\n\n干脆利落，少说废话。");
    expect(toasts).toContain("已保存「影伴性格」");
  });

  it("keeps BrainDocEditorModal mounted inside CueCompanionInspector after onSaved updates the doc", async () => {
    let docs = [sampleSoulDoc];
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          doc: { ...sampleSoulDoc, content: "# 保存后仍在阅读态" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as typeof fetch;

    h.hookMode = true;
    const renderInspector = () => {
      h.cursor = 0;
      h.streamdownCalls = [];
      return walkTree(
        createElement(CueCompanionInspector, {
          open: true,
          onOpenChange: vi.fn(),
          activeTab: "brain",
          onTabChange: vi.fn(),
          livePresence: { tone: "ok", label: "在线" },
          modelLabel: "Gemini",
          activeQueueCount: 0,
          recaps: [],
          attentionItems: [],
          memories: [],
          brainDocs: docs,
          isDemo: false,
          busy: false,
          onMemoriesChange: vi.fn(),
          onBrainDocsChange: (next) => {
            docs = next;
          },
          onSubmitPrompt: vi.fn(),
          onOpenMedia: vi.fn(),
          onToast: vi.fn(),
        }),
      );
    };

    // Click "影伴性格" card to open modal
    let els = renderInspector();
    const soulCard = els.find((e) => e.type === "button" && e.text.includes("影伴性格"));
    expect(soulCard).toBeDefined();
    (soulCard!.props.onClick as () => void)();

    // Modal is open in reading mode
    els = renderInspector();
    expect(els.some((e) => e.props["data-slot"] === "dialog")).toBe(true);
    const editBtn = els.find((e) => e.type === "button" && e.text.includes("编辑"));
    (editBtn!.props.onClick as () => void)();

    // Click "保存更改" -> modal MUST stay mounted (`data-slot="dialog"` still present) and show new content!
    els = renderInspector();
    const saveBtn = els.find((e) => e.type === "button" && e.text.includes("保存更改"));
    (saveBtn!.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 15));

    els = renderInspector();
    expect(els.some((e) => e.props["data-slot"] === "dialog")).toBe(true);
    expect(els.some((e) => e.type === "textarea")).toBe(false);
    expect(h.streamdownCalls[0]?.children).toBe("# 保存后仍在阅读态");
  });

  it("renders Umbrella Skills under 系统档案, disables SkillEditorModal editing when locked, omits 驱动模型 & green callout, and wires Ops attention actions (§2.3, §2.6, UI-1/3)", async () => {
    const sampleSkills: CueSkillRecord[] = [
      {
        slug: "taste-curation",
        title: "选片与策展手艺",
        subtitle: "推荐分寸、零剧透铁律与主题片单策展心法",
        content: "# 选片与策展手艺\n- 严守零剧透红线",
        locked: false,
        updatedAt: null,
      },
      {
        slug: "source-and-subtitles",
        title: "选源与字幕手艺",
        subtitle: "画质权衡、字幕组甄别与片源核查经验",
        content: "# 选源与字幕手艺\n- 证据先行",
        locked: true,
        updatedAt: "2026-12-02T01:00:00.000Z",
      },
    ];

    const brainHtml = renderToStaticMarkup(
      createElement(CueCompanionInspector, {
        open: true,
        onOpenChange: vi.fn(),
        activeTab: "brain",
        onTabChange: vi.fn(),
        livePresence: { tone: "ok", label: "在线" },
        modelLabel: "Gemini-Pro",
        activeQueueCount: 0,
        recaps: [],
        attentionItems: [],
        memories: [],
        brainDocs: [sampleSoulDoc],
        skills: sampleSkills,
        isDemo: false,
        busy: false,
        onMemoriesChange: vi.fn(),
        onBrainDocsChange: vi.fn(),
        onSkillsChange: vi.fn(),
        onSubmitPrompt: vi.fn(),
        onOpenMedia: vi.fn(),
        onToast: vi.fn(),
      }),
    );

    expect(brainHtml).toContain("手艺书");
    expect(brainHtml).toContain("选片与策展手艺");
    expect(brainHtml).toContain("选源与字幕手艺");
    // UI-3: model footer removed from Cue inspector
    expect(brainHtml).not.toContain("驱动模型：");

    // Locked SkillEditorModal disables "编辑" and "恢复默认" buttons
    h.hookMode = true;
    const lockedModalEls = walkTree(
      createElement(SkillEditorModal, {
        skill: sampleSkills[1]!,
        isDemo: false,
        onClose: vi.fn(),
        onSaved: vi.fn(),
        onToast: vi.fn(),
      }),
    );
    const editSkillBtn = lockedModalEls.find((e) => e.type === "button" && e.text.includes("编辑"));
    const resetSkillBtn = lockedModalEls.find((e) => e.type === "button" && e.text.includes("恢复默认"));
    const lockToggleBtn = lockedModalEls.find((e) => e.type === "button" && e.text.includes("已锁定"));
    expect(editSkillBtn?.props.disabled).toBe(true);
    expect(resetSkillBtn?.props.disabled).toBe(true);
    expect(lockToggleBtn?.props["aria-pressed"]).toBe(true);

    // Ops attention tab: drive_frozen link, retriable_failed_run 1-click retry POST, foreign_work_detected link
    const retryBodies: unknown[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/activity/retry") {
        retryBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ status: "retried" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    h.hookMode = true;
    const renderAttention = () => {
      h.cursor = 0;
      return walkTree(
        createElement(CueCompanionInspector, {
          open: true,
          onOpenChange: vi.fn(),
          activeTab: "attention",
          onTabChange: vi.fn(),
          livePresence: { tone: "warn", label: "有异常待处理" },
          activeQueueCount: 0,
          recaps: [],
          attentionItems: [
            {
              id: "drive_1",
              kind: "drive_frozen",
              title: "115 主力盘 凭证已失效",
              detail: "会话已过期",
              actionHref: "/settings?tab=drives",
              actionLabel: "去重新绑定",
              suggestedPrompt: "检查掉线",
              createdAt: "2026-12-02T01:00:00.000Z",
            },
            {
              id: "n_retry",
              kind: "retriable_failed_run",
              title: "沙丘2",
              detail: "转存超时",
              workflowRunId: "run_99",
              actionLabel: "重试",
              suggestedPrompt: "换源",
              createdAt: "2026-12-02T01:00:00.000Z",
            },
            {
              id: "n_fw",
              kind: "foreign_work_detected",
              title: "异形",
              detail: "误入其他作品",
              workflowRunId: "run_fw_1",
              actionHref: "/foreign-work/run_fw_1",
              actionLabel: "去核查处理",
              suggestedPrompt: "核查",
              createdAt: "2026-12-02T01:00:00.000Z",
            },
          ],
          memories: [],
          brainDocs: [],
          skills: sampleSkills,
          isDemo: false,
          busy: false,
          onMemoriesChange: vi.fn(),
          onBrainDocsChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          onOpenMedia: vi.fn(),
          onToast: vi.fn(),
        }),
      );
    };

    const attEls = renderAttention();
    expect(attEls.some((e) => e.type === "a" && e.props.href === "/settings?tab=drives")).toBe(true);
    expect(attEls.some((e) => e.type === "a" && e.props.href === "/foreign-work/run_fw_1")).toBe(true);
    const retryBtn = attEls.find((e) => e.type === "button" && e.text.includes("重试"));
    expect(retryBtn).toBeDefined();
    (retryBtn!.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 15));
    expect(retryBodies).toEqual([{ runId: "run_99" }]);
  });
});
