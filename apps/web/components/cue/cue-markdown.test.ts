import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CueMarkdown } from "./cue-markdown";

describe("CueMarkdown with real Streamdown rehype-harden", () => {
  it("renders relative memories/*.md index links as interactive buttons without [blocked]", () => {
    const onOpen = vi.fn();
    const html = renderToStaticMarkup(
      createElement(CueMarkdown, {
        onOpenWorkspacePath: onOpen,
        children: [
          "# 记忆索引",
          "",
          "## 专题记忆索引",
          '- [观影口味与常驻偏好](memories/taste-profile.md "常驻偏好") — 偏爱冷峻摄影与长镜头',
          "- 示例代码：`[示例](memories/example-topic.md)`",
          "- [外链参考](https://letterboxd.com) — 允许安全外链",
          "- [同前缀外链](https://cue-workspace.local.example.org/docs) — 非保留域名允许外链",
          "- [伪造内部链接](https://cue-workspace.local/admin) — 不渲染为外链",
        ].join("\n"),
      }),
    );

    expect(html).not.toContain("[blocked]");
    expect(html).toContain("<button type=\"button\"");
    expect(html).toContain("观影口味与常驻偏好</button>");
    expect(html).toContain("[示例](memories/example-topic.md)</code>");
    expect(html).not.toContain("cue-workspace.local/memories/example-topic.md");
    expect(html).toContain('href="https://letterboxd.com/"');
    expect(html).toContain('href="https://cue-workspace.local.example.org/docs"');
    expect(html).not.toContain('href="https://cue-workspace.local/admin"');
  });
});
