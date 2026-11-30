import { describe, expect, it } from "vitest";
import type { NotificationEvent } from "../src/domain.js";
import { formatDailyDigestPushText } from "../src/notification-report.js";
import {
  evaluateProactiveNotificationPolicy,
  isWithinQuietHours,
  matchesProactiveMutedKeyword,
  parseProactivePolicy,
} from "../src/proactive-policy.js";

function makeNotice(overrides: Partial<NotificationEvent> = {}): NotificationEvent {
  return {
    id: "n_1",
    workflowRunId: "run_1",
    kind: "acquired",
    title: "沙丘2 已入库",
    body: "已自动保存 4K 版本",
    createdAt: "2026-11-30T16:00:00.000Z",
    trigger: "scheduled",
    ...overrides,
  };
}

describe("proactive-policy (PROACTIVE.md runtime enforcement)", () => {
  it("parses overnight quiet hours from both raw markdown and JSON-wrapped setting payload", () => {
    const raw = JSON.stringify({
      content: `# 主动提醒与边界\n\n## 绝不打扰我\n- 毫无变化的例行巡检结果\n- 屏蔽：恐怖片\n\n## 频率与安静时段\n- 安静时段：23:30 – 08:30（仅静默入库，不发打扰提醒）`,
      updatedAt: "2026-11-30T10:00:00.000Z",
    });
    const policy = parseProactivePolicy(raw);
    expect(policy.quietHours).toEqual({ startMinutes: 23 * 60 + 30, endMinutes: 8 * 60 + 30 });
    expect(policy.suppressRoutine).toBe(true);
    expect(policy.mutedKeywords).toEqual(["恐怖片"]);
    expect(policy.pauseAll).toBe(false);

    // 2026-11-30 16:00 UTC = 2026-12-01 00:00 Asia/Shanghai (inside quiet hours)
    expect(isWithinQuietHours(policy.quietHours!, new Date("2026-11-30T16:00:00.000Z"), "Asia/Shanghai")).toBe(true);
    // 2026-11-30 04:00 UTC = 12:00 Asia/Shanghai (outside quiet hours)
    expect(isWithinQuietHours(policy.quietHours!, new Date("2026-11-30T04:00:00.000Z"), "Asia/Shanghai")).toBe(false);
  });

  it("suppresses routine/acquired pushes during quiet hours but still lets urgent drive-offline alerts through", () => {
    const policy = parseProactivePolicy("- 安静时段：23:30 – 08:30\n- 毫无变化的例行巡检结果");
    const midnightBeijing = new Date("2026-11-30T16:00:00.000Z");

    expect(
      evaluateProactiveNotificationPolicy({
        policy,
        notification: makeNotice(),
        now: midnightBeijing,
      }),
    ).toEqual({ allow: false, reason: "quiet_hours" });

    expect(
      evaluateProactiveNotificationPolicy({
        policy,
        notification: makeNotice({
          kind: "transfer_failed",
          title: "115 网盘掉线",
          body: "请重新扫码绑定 115 网盘",
        }),
        now: midnightBeijing,
      }),
    ).toEqual({ allow: true });
  });

  it("honors explicit pauseAll and muted keywords", () => {
    const paused = parseProactivePolicy("暂停所有推送，外出旅行一周");
    expect(
      evaluateProactiveNotificationPolicy({
        policy: paused,
        notification: makeNotice({ kind: "transfer_failed", body: "网盘掉线" }),
      }),
    ).toEqual({ allow: false, reason: "paused_all" });

    const muted = parseProactivePolicy("## 绝不打扰我\n- 屏蔽：鬼玩人、惊悚片\n- 不要推：血腥");
    expect(muted.mutedKeywords).toEqual(["鬼玩人", "惊悚片", "血腥"]);
    expect(matchesProactiveMutedKeyword(muted, makeNotice({ title: "鬼玩人崛起 已入库" }))).toBe(true);
    expect(matchesProactiveMutedKeyword(muted, makeNotice({ title: "沙丘2 已入库" }))).toBe(false);
    expect(
      evaluateProactiveNotificationPolicy({
        policy: muted,
        notification: makeNotice({ title: "鬼玩人崛起 已入库" }),
        now: new Date("2026-11-30T04:00:00.000Z"),
      }),
    ).toEqual({ allow: false, reason: "muted_keyword" });

    // Negated pause phrasing must NEVER trigger pauseAll
    const negated = parseProactivePolicy("网盘掉线时不要暂停推送；取消暂停所有推送\n- 毫无变化的例行巡检结果");
    expect(negated.pauseAll).toBe(false);
    // Routine `already_current` individual patrol notices are suppressed when suppressRoutine=true
    expect(
      evaluateProactiveNotificationPolicy({
        policy: negated,
        notification: makeNotice({ kind: "already_current", trigger: "user" }),
      }),
    ).toEqual({ allow: false, reason: "routine_suppressed" });
  });

  it("never activates quiet hours from parenthetical example hints in the default PROACTIVE.md template", () => {
    const defaultTemplate = `# 主动提醒与边界

## 主动告诉我
- 我正在追的剧集/新番更新入库，或预定的新片刚出高清片源

## 绝不打扰我
- 毫无变化的例行巡检结果
- 屏蔽：烂片

## 频率与安静时段
- 安静时段：未启用（如需夜间免打扰，可改为「安静时段：00:00 – 05:30」，期间仅静默入库、网盘掉线等紧急提醒照常送达）
- 汇报方式：先给一句结论，再附片名与动作入口`;
    const parsed = parseProactivePolicy(defaultTemplate);
    expect(parsed.quietHours).toBeNull();
    expect(parsed.pauseAll).toBe(false);
    expect(parsed.suppressRoutine).toBe(true);
    expect(parsed.mutedKeywords).toEqual(["烂片"]);
  });

  it("suppresses real no-change daily_digest produced by formatDailyDigestPushText while allowing digests with updates", () => {
    const defaultPolicy = parseProactivePolicy(`# 主动提醒与边界

## 绝不打扰我
- 毫无变化的例行巡检结果
- 已经被我拒绝过的同类片源或避雷题材

## 频率与安静时段
- 安静时段：未启用（如需夜间免打扰，可改为「安静时段：00:00 – 05:30」）`);

    const makeShowReport = (titleName: string, kind: "already_current" | "episodes_acquired"): NotificationEvent => ({
      id: `n_${titleName}`,
      workflowRunId: "run_sweep",
      kind,
      title: titleName,
      body: "",
      createdAt: "2026-11-30T04:00:00.000Z",
      trigger: "scheduled",
      report: {
        titleName,
        mediaType: "tv",
        seasonLabel: "第 1 季",
        status: "airing",
        newlyObtained: kind === "already_current" ? [] : ["E05"],
        realMissing: [],
        lines: kind === "already_current" ? ["已是最新"] : ["新增 E05"],
      },
    });

    // 1. All 3 shows unchanged -> formatDailyDigestPushText emits "本次巡检无更新，已检查 3 部追踪剧集。"
    const noChangeBody = formatDailyDigestPushText([
      makeShowReport("三体", "already_current"),
      makeShowReport("繁花", "already_current"),
      makeShowReport("漫长的季节", "already_current"),
    ]);
    expect(noChangeBody).toBe("本次巡检无更新，已检查 3 部追踪剧集。");

    expect(
      evaluateProactiveNotificationPolicy({
        policy: defaultPolicy,
        notification: makeNotice({
          kind: "daily_digest",
          title: "每日巡检",
          body: noChangeBody,
        }),
        now: new Date("2026-11-30T04:00:00.000Z"),
      }),
    ).toEqual({ allow: false, reason: "routine_suppressed" });

    // 2. Digest with at least one updated show MUST still be allowed (even when other shows are unchanged)
    const updatedBody = formatDailyDigestPushText([
      makeShowReport("无更新物语", "episodes_acquired"),
      makeShowReport("三体", "already_current"),
    ]);
    expect(
      evaluateProactiveNotificationPolicy({
        policy: defaultPolicy,
        notification: makeNotice({
          kind: "daily_digest",
          title: "每日巡检",
          body: updatedBody,
        }),
        now: new Date("2026-11-30T04:00:00.000Z"),
      }),
    ).toEqual({ allow: true });

    // 3. Explicit negation in PROACTIVE.md keeps routine digests enabled
    const negatedRoutine = parseProactivePolicy("不要跳过无变化巡检，保留毫无变化的例行巡检结果");
    expect(negatedRoutine.suppressRoutine).toBe(false);
  });
});
