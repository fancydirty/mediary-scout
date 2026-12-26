import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PatrolConcurrencyForm } from "./patrol-concurrency-form";

vi.mock("../app/actions", () => ({ savePatrolConcurrencyAction: vi.fn() }));
vi.mock("../lib/use-router", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

describe("PatrolConcurrencyForm", () => {
  it.each([1, 2, 3, 4, 5])("bounds the shared manual and scheduled stepper at %i", initial => {
    const html = renderToStaticMarkup(createElement(PatrolConcurrencyForm, { initial, max: 5 }));
    expect(html).toContain("同时处理");
    expect(html).toContain("手动获取");
    expect(html).toContain("不同网盘可并行");
    expect(html).toContain("同盘依次处理");
    expect(html).not.toMatch(/<select|同时巡检/);
    expect(html).toContain(initial + " 部");
    for (const [label, disabled] of [["减少并发", initial === 1], ["增加并发", initial === 5]] as const) {
      const button = html.match(new RegExp('<button[^>]*aria-label="' + label + '"[^>]*>'))?.[0];
      expect(button).toBeDefined();
      expect(button?.includes('disabled=""')).toBe(disabled);
    }
  });

  it("honors a server-supplied max above 5 without clamping decrement/increment", () => {
    const html = renderToStaticMarkup(createElement(PatrolConcurrencyForm, { initial: 7, max: 8 }));
    expect(html).toContain("7 部");
    const inc = html.match(/<button[^>]*aria-label="增加并发"[^>]*>/)?.[0];
    expect(inc).toBeDefined();
    expect(inc?.includes('disabled=""')).toBe(false);
  });
});
