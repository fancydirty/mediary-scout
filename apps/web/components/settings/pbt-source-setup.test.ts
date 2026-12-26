import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { SourceSetup } from "./source-setup";

const router = { refresh: vi.fn() };
const copy = vi.fn(async (_value: string) => true);
vi.mock("../../lib/use-router", () => ({ useRouter: () => router }));
vi.mock("../../lib/copy-text", () => ({ copyText: (v: string) => copy(v) }));

// A preview/copy click can finish within one React batch. Keep the last
// committed effects when their dependencies are unchanged across that batch.
let index = 0;
const slots: unknown[] = [];
const cleanups = new Map<number, () => void>();
const effects: Array<() => void> = [];
vi.mock("react", async load => ({
  ...await load<typeof import("react")>(),
  useRef(value: unknown) { return slots[index++] ??= { current: value }; },
  useState(value: unknown) {
    const i = index++;
    if (!(i in slots)) slots[i] = value;
    return [slots[i], (v: unknown) => { slots[i] = v; }];
  },
  useEffect(effect: () => (() => void) | void, deps: unknown[] = []) {
    const i = index++;
    const previous = slots[i] as unknown[] | undefined;
    if (previous && previous.length === deps.length && previous.every((v, n) => Object.is(v, deps[n]))) return;
    slots[i] = deps;
    effects.push(() => {
      cleanups.get(i)?.(); cleanups.delete(i);
      const cleanup = effect();
      if (cleanup) cleanups.set(i, cleanup);
    });
  },
}));

function reset() {
  for (const cleanup of cleanups.values()) cleanup();
  cleanups.clear(); effects.length = 0; slots.length = 0; index = 0;
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks();
}
afterEach(reset);

const props = { desktop: false, agentOrigin: "http://192.168.2.3:3000", repair: false, missing: ["夸克网盘"], configured: false, children: "手动接入" };
function render() {
  index = 0;
  const tree = SourceSetup(props);
  for (const effect of effects.splice(0)) effect();
  return tree;
}

function click(tree: ReactNode, name: string) {
  const visit = (node: ReactNode): boolean => {
    if (Array.isArray(node)) return node.some(visit);
    if (!isValidElement<{ onClick?: () => void; disabled?: boolean; children?: ReactNode }>(node)) return false;
    if (node.props.onClick && [node.props.children].flat().includes(name)) {
      expect(node.props.disabled, name).not.toBe(true);
      node.props.onClick();
      return true;
    }
    return visit(node.props.children);
  };
  expect(visit(tree), name).toBe(true);
}

it("keeps polling the original ticket through batched preview, hide and repeated copy clicks", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }), async clicks => {
    reset();
    vi.useFakeTimers();
    const ticket = "A".repeat(43);
    const requests: Array<{ path: string; operation?: string; ticket?: string }> = [];
    let pending = false;
    vi.stubGlobal("window", { location: { origin: "https://cinema.example" } });
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: vi.fn() });
    vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
      const data = JSON.parse(String(init.body)) as { operation?: string; ticket?: string };
      requests.push({ ...data, path });
      if (data.operation === "begin") return Response.json({ ticket, status: "waiting" });
      if (data.operation !== "status" || data.ticket !== ticket) return new Response(null, { status: 400 });
      return Response.json(pending ? { status: "pending", code: "012345" } : { status: "waiting" });
    });
    const batch = async (name: string) => {
      click(render(), name);
      await vi.advanceTimersByTimeAsync(0);
      render();
      await vi.advanceTimersByTimeAsync(0);
    };
    await batch("复制给编程助手");
    let shown = false;
    for (const toggle of clicks) {
      await batch(toggle ? shown ? "收起指令" : "查看指令" : "已复制");
      if (toggle) shown = !shown;
    }
    pending = true;
    await vi.advanceTimersByTimeAsync(5000);
    const html = renderToStaticMarkup(render());
    expect(html).toContain("012345");
    expect(html).toContain("号码一致，允许配置");
    expect(requests.every(r => r.path === "/api/settings/source-setup")).toBe(true);
    expect(requests.filter(r => r.operation === "begin")).toHaveLength(1);
    expect(requests.some(r => r.operation === "status" && r.ticket === ticket)).toBe(true);
    expect(requests.every(r => r.operation === "begin" || (r.operation === "status" && r.ticket === ticket))).toBe(true);
    expect(copy).toHaveBeenCalledTimes(1 + clicks.filter(toggle => !toggle).length);
    expect(copy.mock.calls.every(([value]) => value.includes(ticket) && value.includes(props.agentOrigin) && !value.includes("cinema.example"))).toBe(true);
  }), { examples: [[[true]], [[false, true]]], numRuns: 12 });
});

it("does not offer a prompt without a verified helper address, or a configured owner to repeat setup", () => {
  const output = (extra: Partial<typeof props>) => {
    reset();
    return renderToStaticMarkup(createElement(SourceSetup, { ...props, ...extra }));
  };
  expect(output({ agentOrigin: "" })).not.toContain("复制给编程助手");
  expect(output({ missing: [], configured: true })).not.toContain("复制给编程助手");
  expect(output({ desktop: true })).toContain("复制给编程助手");
  expect(output({ desktop: true, repair: true })).toContain("检查片源");
});
