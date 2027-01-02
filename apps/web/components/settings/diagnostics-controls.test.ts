import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { deviceSummary } from "../../lib/sync/device-summary";
import type { AccountView } from "../../lib/sync/v2-actions";
import { CinemaWelcome } from "./cinema-welcome";
import { DiagnosticsSection } from "./diagnostics-controls";
import { CinemaAccountProvider } from "./sync-client";

vi.mock("../../lib/use-router", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

describe("DiagnosticsSection & CinemaWelcome UI contracts", () => {
  it("renders Default-OFF switch, preview button, and bundle export row using native primitives only", () => {
    const html = renderToStaticMarkup(
      createElement(DiagnosticsSection, {
        initial: { optIn: false, envDisabled: false },
      }),
    );
    expect(html).toContain('id="diagnostics"');
    expect(html).toContain("诊断与隐私");
    expect(html).toContain("匿名诊断与体验改进");
    expect(html).toContain("查看将发送的数据");
    expect(html).toContain('id="export-diagnostics"');
    expect(html).toContain("导出脱敏诊断报告");
    expect(html).toMatch(/role="switch"[^>]*aria-checked="false"|aria-checked="false"[^>]*role="switch"/);
    expect(html).not.toMatch(/m2-card|<details|<summary|<select|target="_blank"/);
  });

  it("locks switch off when envDisabled=true while keeping preview and support bundle export interactive", () => {
    const html = renderToStaticMarkup(
      createElement(DiagnosticsSection, {
        initial: { optIn: true, envDisabled: true },
      }),
    );
    expect(html).toContain("已由环境变量 MEDIARY_TELEMETRY_DISABLED 锁定关闭");
    expect(html).toMatch(/role="switch"[^>]*aria-checked="false"|aria-checked="false"[^>]*role="switch"/);
    expect(html).toMatch(/role="switch"[^>]*disabled=""|disabled=""[^>]*role="switch"/);
    expect(html).toContain("查看将发送的数据");
    expect(html).toContain("导出脱敏诊断报告");
  });

  it("renders unchecked optional checkbox + preview button on CinemaWelcome while preserving 2 .m2-cinema-choice entries, and hides checkbox when envDisabled", () => {
    const solo: AccountView = {
      enabled: false,
      role: "standalone",
      phase: "standalone",
      surface: "desktop",
      online: false,
      serverNow: 1_800_000_000_000,
      passEnd: null,
      observedAt: null,
      lastSuccessAt: null,
      scope: "scope-hidden",
      revision: 1,
      localLabel: "书房电脑",
      access: { view: "solo", scope: "local", cloud: false },
      mayBill: false,
      mayRequestOwnDeletion: false,
      mayRunCinemaJobs: false,
      mayDispatch: false,
      epoch: null,
      drives: [],
    };
    const summary = deviceSummary(solo);

    const normalHtml = renderToStaticMarkup(
      createElement(
        CinemaAccountProvider,
        { initial: summary, children: createElement(CinemaWelcome, { desktop: true, telemetryEnvDisabled: false }) },
      ),
    );
    expect(normalHtml.match(/class="m2-cinema-choice"/g)).toHaveLength(2);
    expect(normalHtml).toContain("发送匿名诊断数据，帮助改进巡影（可选，随时可关）");
    expect(normalHtml).toContain("查看将发送的数据");
    expect(normalHtml).not.toMatch(/<input[^>]*type="checkbox"[^>]*checked/);

    const lockedHtml = renderToStaticMarkup(
      createElement(
        CinemaAccountProvider,
        { initial: summary, children: createElement(CinemaWelcome, { desktop: true, telemetryEnvDisabled: true }) },
      ),
    );
    expect(lockedHtml.match(/class="m2-cinema-choice"/g)).toHaveLength(2);
    expect(lockedHtml).not.toContain("发送匿名诊断数据");
  });
});
