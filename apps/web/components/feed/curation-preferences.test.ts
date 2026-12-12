import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CurationPreferences } from "./curation-preferences";
import { CueMarkdown } from "../cue/cue-markdown";

const h = vi.hoisted(() => ({
  hookMode: false,
  currentKey: "root",
  cursor: 0,
  slotsByKey: new Map<string, unknown[]>(),
  streamdownCalls: [] as Array<{
    children?: unknown;
    mode?: unknown;
    skipHtml?: unknown;
    components?: Record<string, (props: Record<string, unknown>) => unknown>;
  }>,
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
  };
});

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

const noop = () => undefined;
const onToast = vi.fn();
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
afterEach(() => {
  h.hookMode = false;
  h.currentKey = "root";
  h.cursor = 0;
  h.slotsByKey.clear();
  h.streamdownCalls = [];
  onToast.mockClear();
  vi.unstubAllGlobals();
});

describe("Feed preferences", () => {
  it("renders static Markdown without HTML or external images", () => {
    renderToStaticMarkup(createElement(CueMarkdown, null, "# 标题\n\n![tracker](https://example.test/p.png)"));
    expect(h.streamdownCalls).toHaveLength(1);
    const call = h.streamdownCalls[0]!;
    expect(call).toMatchObject({ mode: "static", skipHtml: true });
    expect(call.components?.img?.({ src: "https://example.test/p.png" })).toBeNull();
  });
  it("saves only the curation text, without exposing internal paths or changing acquisition rules", async () => {
    const doc = { content: "周末想看轻松的", isCustomized: true };
    const notes = { ...doc, content: "偏好老电影" };
    const fetchMock = vi.fn(async () => Response.json({ ok: true, notes }));
    vi.stubGlobal("fetch", fetchMock);
    const onSaved = vi.fn();
    const view = renderHarness(() => createElement(CurationPreferences, {
      doc, isDemo: false, onClose: noop, onSaved, onToast,
    }));
    expect(view.field("挑片要求").props.value).toBe(doc.content);
    view.change("挑片要求", notes.content);
    view.submit("保存更改");
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith(notes));
    expect(fetchMock).toHaveBeenCalledWith("/api/cue/brain", expect.objectContaining({
      method: "PUT", body: JSON.stringify({ docId: "proactive", content: notes.content }),
    }));
    view.click("恢复默认");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    view.submit("确认恢复");
    expect(fetchMock).toHaveBeenLastCalledWith("/api/cue/brain?doc=proactive", { method: "DELETE" });
  });
});
