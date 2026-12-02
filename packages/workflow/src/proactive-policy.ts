/**
 * Runtime evaluator for Muse's `PROACTIVE.md` (`muse:brain:proactive`) notification boundaries.
 *
 * Ensures the user-editable proactive rules ("安静时段 23:30 – 08:30", "暂停所有推送",
 * "毫无变化的例行巡检") are genuinely enforced on outbound push dispatch (Bark / Server酱 /
 * WeCom / Webhook / daily digest) rather than being decorative prompt text.
 */
import type { NotificationEvent } from "./domain.js";

export const MUSE_PROACTIVE_SETTING_KEY = "muse:brain:proactive";

export interface QuietHoursWindow {
  startMinutes: number;
  endMinutes: number;
}

export interface ProactiveNotificationPolicy {
  quietHours: QuietHoursWindow | null;
  timezone: string;
  pauseAll: boolean;
  suppressRoutine: boolean;
  mutedKeywords: string[];
}

export interface ProactiveDecision {
  allow: boolean;
  reason?: "paused_all" | "quiet_hours" | "routine_suppressed" | "muted_keyword";
}

function parseClockToMinutes(hourRaw: string, minRaw: string): number | null {
  const h = Number(hourRaw);
  const m = Number(minRaw);
  if (!Number.isInteger(h) || !Number.isInteger(m)) return null;
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

function unwrapStoredBrainMarkdown(raw: string | null | undefined): string {
  if (!raw || !raw.trim()) return "";
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { content?: unknown };
      if (typeof parsed.content === "string") {
        return parsed.content;
      }
    } catch {
      // treat as raw markdown
    }
  }
  return trimmed;
}

/**
 * Parse a user's `PROACTIVE.md` markdown (or JSON-wrapped setting payload) into
 * deterministic outbound-push guardrails.
 */
export function parseProactivePolicy(rawSetting: string | null | undefined): ProactiveNotificationPolicy {
  const markdown = unwrapStoredBrainMarkdown(rawSetting);
  if (!markdown) {
    return {
      quietHours: null,
      timezone: "Asia/Shanghai",
      pauseAll: false,
      suppressRoutine: false,
      mutedKeywords: [],
    };
  }

  let quietHours: QuietHoursWindow | null = null;
  const quietRe =
    /(?:安静时段|免打扰时段|静音时段|quiet\s*hours?)\s*[:：]?\s*(\d{1,2})\s*[:：]\s*(\d{2})\s*(?:[-–—~～至到])\s*(\d{1,2})\s*[:：]\s*(\d{2})/i;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Strip parenthetical / quoted example hints so default template guidance
    // ("安静时段：未启用（如需夜间免打扰，可改为例如「安静时段：00:00 – 05:30」）")
    // NEVER silently activates quiet hours when the user edits another section!
    const stripped = line
      .replace(/（[^）]*）/g, " ")
      .replace(/\([^)]*\)/g, " ")
      .replace(/「[^」]*」/g, " ")
      .replace(/“[^”]*”/g, " ")
      .trim();
    if (!stripped) continue;
    if (/(?:安静时段|免打扰时段|静音时段|quiet\s*hours?)\s*[:：]?\s*(?:未启用|不启用|关闭|禁用|无|off|none|disabled)/i.test(stripped)) {
      continue;
    }
    if (/(?:例如|示例|比如|e\.g\.|example)/i.test(stripped)) {
      continue;
    }
    const quietMatch = quietRe.exec(stripped);
    if (quietMatch) {
      const startMinutes = parseClockToMinutes(quietMatch[1]!, quietMatch[2]!);
      const endMinutes = parseClockToMinutes(quietMatch[3]!, quietMatch[4]!);
      if (startMinutes !== null && endMinutes !== null && startMinutes !== endMinutes) {
        quietHours = { startMinutes, endMinutes };
        break;
      }
    }
  }

  let timezone = "Asia/Shanghai";
  const tzMatch = /(?:时区|timezone)\s*[:：]\s*([A-Za-z0-9_/+.-]{2,64})/i.exec(markdown);
  if (tzMatch?.[1]) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tzMatch[1] }).format(new Date());
      timezone = tzMatch[1];
    } catch {
      // ignore invalid timezone identifier
    }
  }

  // Line-by-line pause detection with negation guard ("不要暂停推送" / "取消暂停" must NOT mute everything!).
  let pauseAll = false;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/(?:暂停所有推送|暂停全部推送|暂停推送|全部静音|彻底静音|停止所有提醒|pause\s+all)/i.test(line)) {
      if (
        /(?:不要|勿|别|无需|取消|关闭|解除|非|不可|不该|不要再)\s*(?:暂停|停止|全部静音|彻底静音|开启静音)|not\s+pause|don't\s+pause/i.test(
          line,
        )
      ) {
        continue;
      }
      pauseAll = true;
      break;
    }
  }
  let suppressRoutine = false;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/(?:毫无变化的例行巡检|无变化的例行巡检|没有变化的巡检|跳过无变化巡检|无更新的例行巡检)/i.test(line)) {
      if (/(?:不要跳过|不跳过|不要屏蔽|保留|照常推送|仍需推送|don't\s+suppress|not\s+suppress)/i.test(line)) {
        continue;
      }
      suppressRoutine = true;
      break;
    }
  }

  // Extract explicit muted keywords from `## 绝不打扰我` section (skipping generic boilerplate lines)
  const mutedKeywords: string[] = [];
  let inNeverSection = false;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^#{1,3}\s+/.test(line)) {
      inNeverSection = /绝不打扰|不要打扰|屏蔽|静音|never\s+tell/i.test(line);
      continue;
    }
    if (!inNeverSection) continue;
    const item = line.replace(/^[-*•·]\s+/, "").trim();
    if (!item || item.length < 2) continue;
    if (/毫无变化|无变化|例行巡检|已经被我拒绝/.test(item)) continue;
    const kwMatch = /(?:屏蔽|忽略|不要推|别推|不推|不看)\s*[:：]?\s*(.+)$/.exec(item);
    if (kwMatch?.[1]) {
      const tokens = kwMatch[1]
        .split(/[、，,；;。|/\\\s]+/)
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length >= 2 && t.length <= 32);
      for (const tok of tokens) {
        if (!mutedKeywords.includes(tok)) mutedKeywords.push(tok);
      }
    }
  }

  return {
    quietHours,
    timezone,
    pauseAll,
    suppressRoutine,
    mutedKeywords,
  };
}

function getMinutesInTimezone(now: Date, timezone: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const h = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
    const m = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
    return h * 60 + m;
  } catch {
    return now.getUTCHours() * 60 + now.getUTCMinutes();
  }
}

export function isWithinQuietHours(window: QuietHoursWindow, now: Date, timezone = "Asia/Shanghai"): boolean {
  const cur = getMinutesInTimezone(now, timezone);
  if (window.startMinutes < window.endMinutes) {
    return cur >= window.startMinutes && cur < window.endMinutes;
  }
  // Overnight wrap (e.g. 23:30 -> 08:30)
  return cur >= window.startMinutes || cur < window.endMinutes;
}

export function isUrgentAccountActionNotice(notification: NotificationEvent): boolean {
  const hay = `${notification.title} ${notification.body} ${notification.report?.lines?.join(" ") ?? ""}`;
  if (notification.kind === "transfer_failed") {
    return /掉线|过期|重新绑定|重新扫码|认证失败|登录失效|冻结/i.test(hay);
  }
  return /网盘掉线|重新扫码|重新绑定/.test(hay);
}

function isRoutineNoChangeDigest(notification: NotificationEvent): boolean {
  if (notification.kind === "already_current") return true;
  if (notification.kind !== "daily_digest") return false;
  const body = notification.body.trim();
  if (!body) return true;
  return (
    /(?:无更新|无新增|暂无新增|均已是最新|没有新更新)/.test(body) &&
    !/(?:本次新增|—\s*新增|已入库|🎉\s*追完|掉线|失败)/.test(body)
  );
}

/**
 * Returns `true` when an individual notification matches any muted keyword in `PROACTIVE.md`
 * (urgent drive-offline alerts are NEVER muted by keywords).
 * Callers assembling a `daily_digest` should filter scheduled items with this helper BEFORE
 * formatting the digest so one muted title never suppresses other unrelated shows.
 */
export function matchesProactiveMutedKeyword(
  policy: ProactiveNotificationPolicy,
  notification: NotificationEvent,
): boolean {
  if (policy.mutedKeywords.length === 0 || isUrgentAccountActionNotice(notification)) {
    return false;
  }
  const hay = `${notification.title} ${notification.body} ${notification.report?.titleName ?? ""}`.toLowerCase();
  return policy.mutedKeywords.some((kw) => hay.includes(kw));
}

/**
 * Decide whether an outbound push notification should be delivered right now under
 * the account's `PROACTIVE.md` policy.
 *
 * NOTE: Suppressing outbound push NEVER deletes the in-app notification record or
 * blocks media-server library scans — it strictly honors "仅静默入库，不发打扰提醒".
 */
export function evaluateProactiveNotificationPolicy(input: {
  policy: ProactiveNotificationPolicy;
  notification: NotificationEvent;
  now?: Date;
}): ProactiveDecision {
  const { policy, notification } = input;
  const now = input.now ?? new Date();

  if (policy.pauseAll) {
    return { allow: false, reason: "paused_all" };
  }

  if (policy.suppressRoutine && isRoutineNoChangeDigest(notification)) {
    return { allow: false, reason: "routine_suppressed" };
  }

  if (matchesProactiveMutedKeyword(policy, notification)) {
    return { allow: false, reason: "muted_keyword" };
  }

  if (policy.quietHours && !isUrgentAccountActionNotice(notification)) {
    if (isWithinQuietHours(policy.quietHours, now, policy.timezone)) {
      return { allow: false, reason: "quiet_hours" };
    }
  }

  return { allow: true };
}
