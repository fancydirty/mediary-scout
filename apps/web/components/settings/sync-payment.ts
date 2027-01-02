import type { DeviceSummary } from "../../lib/sync/device-summary";

export type PassPlan = "year" | "month";

const YEAR_PRICE_YUAN = 68;
const MONTH_PRICE_YUAN = 10;

export const PASS_PLANS = {
  year: {
    label: "首发年卡",
    shortLabel: "年",
    priceYuan: YEAR_PRICE_YUAN,
    days: 365,
    monthlyEquivalentYuan: (YEAR_PRICE_YUAN / 12).toFixed(1),
    badge: "最划算",
  },
  month: {
    label: "月卡",
    shortLabel: "月",
    priceYuan: MONTH_PRICE_YUAN,
    days: 30,
    monthlyEquivalentYuan: null,
    badge: null,
  },
} as const satisfies Record<PassPlan, {
  label: string;
  shortLabel: string;
  priceYuan: number;
  days: number;
  monthlyEquivalentYuan: string | null;
  badge: string | null;
}>;

export const PASS_PRICING = `¥${PASS_PLANS.month.priceYuan}/月 · ¥${PASS_PLANS.year.priceYuan}/年`;

export const TRIAL_TITLE = "合上电脑，躺回沙发接着看。";
export const TRIAL_STARTED = "7 天免费体验已开启";
export const TRIAL_SETUP = "确认一下哪些网盘要在设备间共用，手机和电视就能连进来了。";
export const TRIAL_USED = "这台设备或邮箱已经体验过 7 天多端同步啦。本机所有功能依然永久免费；想继续连手机和电视，购买同步时长就能立刻接着用。";

export function trialUsed(s: Pick<DeviceSummary, "surface" | "accountState" | "passEnd">) {
  return s.surface !== "mobile" && s.accountState === "inactive" && s.passEnd === 0;
}

export function hostRequirement(limit: number) {
  return `需 1 台主机（电脑或 NAS），可连接最多 ${Math.max(0, limit - 1)} 台观影设备。`;
}

export function canCreateHost(s: DeviceSummary) {
  return s.surface !== "mobile" && s.phase === "account" && s.role === "standalone" &&
    s.holder && !s.enabled && !s.hasCinema && !s.legacy && !s.needsEmail && !s.upgradeRequired &&
    !s.deletionPending && s.access.view === "solo" && s.accountState !== "wiping" &&
    s.accountState !== "preparing" && s.accountState !== "evicted";
}

export function needsHostSetup(s: DeviceSummary) {
  return canCreateHost(s) && (s.passEnd ?? 0) > s.serverNow;
}

export function checkoutTarget(url: string, plan: PassPlan) {
  return /^https:\/\/sync(?:-test)?\.mediaryscout\.app\/checkout\?plan=(year|month)(?:#t=[\w-]{43})?$/.exec(url)?.[1] === plan;
}

export function paymentConfirmed(previousEnd: number, passEnd: number | null, now: number) {
  return passEnd !== null && passEnd > now && passEnd > previousEnd;
}

/** The open cashier keeps checking. Outside it, check on startup and return,
 * with just one backoff sequence for a recently dismissed payment. */
export function watchPayment(check: () => Promise<void>, onError?: (error: unknown) => void, recovery?: "restart" | "dismissed") {
  let stopped = false, running = false, attempt = 0;
  const delays = [3000, 5000, 10000, 20000, 30000];
  let timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    if (recovery === "restart" || (recovery === "dismissed" && attempt >= delays.length)) return;
    timer = setTimeout(poll, delays[Math.min(attempt++, delays.length - 1)]);
  }
  function poll() {
    if (stopped || running) return;
    clearTimeout(timer);
    running = true;
    let task: Promise<void>;
    try {
      task = Promise.resolve(check());
    } catch (err) {
      task = Promise.reject(err);
    }
    void task.catch(err => {
      if (!stopped) onError?.(err);
    }).finally(() => {
      running = false;
      if (!stopped) schedule();
    });
  }
  if (recovery) timer = setTimeout(poll, 0);
  else schedule();
  const visible = () => { if (document.visibilityState === "visible") poll(); };
  window.addEventListener("focus", poll);
  window.addEventListener("online", poll);
  document.addEventListener("visibilitychange", visible);
  return () => {
    stopped = true;
    clearTimeout(timer);
    window.removeEventListener("focus", poll);
    window.removeEventListener("online", poll);
    document.removeEventListener("visibilitychange", visible);
  };
}
