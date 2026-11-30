// apps/web/components/service-block.test.ts
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ServiceBlock } from "./service-block";

const render = (props: Parameters<typeof ServiceBlock>[0]) =>
  renderToStaticMarkup(createElement(ServiceBlock, props));

describe("ServiceBlock", () => {
  it("renders name as h3, pills with tone markers + full label as title (may ellipsize), summary, and children", () => {
    const html = render({
      name: "Jev 候选预筛",
      pills: [
        { label: "生效中", tone: "on" },
        { label: "jev-1.13.0", tone: "neutral" },
      ],
      summary: "一句话。",
      children: createElement("input", { "aria-label": "X" }),
    });
    expect(html).toMatch(/<h3[^>]*>Jev 候选预筛<\/h3>/);
    expect(html).toContain('data-service-pill="on"');
    expect(html).toContain('m2-badge-ok');
    expect(html).toContain('title="生效中">生效中</span>');
    expect(html).toContain('data-service-pill="neutral"');
    expect(html).toContain('title="jev-1.13.0">jev-1.13.0</span>');
    expect(html).toMatch(/<p[^>]*>一句话。<\/p>/);
    expect(html).toContain('aria-label="X"');
  });

  it("renders a closed <details> labelled 说明 only when details are given; summary's accessible name carries the service name", () => {
    const withDetails = render({
      name: "A",
      summary: "s",
      details: createElement("p", null, "长说明"),
      children: null,
    });
    // Six blocks each have a 说明 disclosure — aria-label keeps them distinguishable
    // for screen readers while the visible text stays 说明.
    expect(withDetails).toMatch(/<details[^>]*><summary aria-label="A 说明"[^>]*>.*说明<\/summary>/);
    expect(withDetails).not.toContain(" open");
    expect(withDetails).toContain("长说明");

    const withoutDetails = render({ name: "A", summary: "s", children: null });
    expect(withoutDetails).not.toContain("<details");
  });

  it("omits the pill row entries when pills is empty (head still renders the name)", () => {
    const html = render({ name: "A", summary: "s", children: null });
    expect(html).toContain('data-slot="service-head"');
    expect(html).toMatch(/<h3[^>]*>A<\/h3>/);
    expect(html).not.toContain("data-service-pill");
  });

  it("renders headerAction inside the head-row tail slot (ml-auto) when given; omits it otherwise", () => {
    const withAction = render({
      name: "主模型",
      pills: [{ label: "Kilo 免费池", tone: "on" }],
      headerAction: createElement("button", { type: "button" }, "换回免费模型"),
      summary: "s",
      children: null,
    });
    expect(withAction).toContain('data-slot="service-header-action"');
    expect(withAction).toContain("ml-auto");
    expect(withAction).toContain('<button type="button">换回免费模型</button>');

    const withoutAction = render({ name: "A", summary: "s", children: null });
    expect(withoutAction).not.toContain('data-slot="service-header-action"');
  });

  it("wraps body + details inside a single collapsible <details> when collapsible=true (default closed, no nested <details>)", () => {
    const collapsed = render({
      name: "海搜 (haisou)",
      pills: [{ label: "未配置", tone: "off" }],
      summary: "补充源。",
      details: createElement("p", null, "配额说明"),
      collapsible: true,
      children: createElement("input", { "aria-label": "HaisouKey" }),
    });
    expect(collapsed).toContain('data-slot="service-collapsible"');
    expect(collapsed).toContain('aria-label="展开 海搜 (haisou) 配置"');
    expect(collapsed).toContain("展开配置");
    expect(collapsed).toContain("配额说明");
    expect(collapsed).toContain('aria-label="HaisouKey"');
    // Closed by default & strictly ONE <details> element (no awkward nested disclosure)
    expect(collapsed).not.toMatch(/<details[^>]*\sopen(?:\s|=|>)/);
    expect(collapsed.match(/<details\b/g)).toHaveLength(1);

    const expanded = render({
      name: "海搜 (haisou)",
      summary: "补充源。",
      collapsible: true,
      defaultOpen: true,
      children: createElement("input", { "aria-label": "HaisouKey" }),
    });
    expect(expanded).toMatch(/<details[^>]*\sopen(?:\s|=|>)/);
  });
});
