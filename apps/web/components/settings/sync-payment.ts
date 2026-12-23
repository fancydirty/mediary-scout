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

export function checkoutTarget(url: string, plan: PassPlan) {
  return /^https:\/\/sync(?:-test)?\.mediaryscout\.app\/checkout\?plan=(year|month)(?:#t=[\w-]{43})?$/.exec(url)?.[1] === plan;
}

export function paymentConfirmed(previousEnd: number, passEnd: number | null, now: number) {
  return passEnd !== null && passEnd > now && passEnd > previousEnd;
}

/** Check only while the payment sheet is open. A tab returning from the
 * cashier should not wait for the backoff or start overlapping requests. */
export function watchPayment(check: () => Promise<void>, onError?: (error: unknown) => void) {
  let stopped = false, running = false, attempt = 0;
  const delays = [3000, 5000, 10000, 20000, 30000];
  let timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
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
  schedule();
  const visible = () => { if (document.visibilityState === "visible") poll(); };
  window.addEventListener("focus", poll);
  document.addEventListener("visibilitychange", visible);
  return () => {
    stopped = true;
    clearTimeout(timer);
    window.removeEventListener("focus", poll);
    document.removeEventListener("visibilitychange", visible);
  };
}
