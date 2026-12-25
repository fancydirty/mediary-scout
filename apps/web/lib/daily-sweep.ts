/** Default daily 巡检 time (Beijing) when no valid slot is configured. */
export const DEFAULT_DAILY_SWEEP_TIME = "06:00";

export const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Deduplicate, sort, validate, and bound Beijing "HH:MM" sweep slots. */
export function normalizeDailySweepTimes(values: readonly string[], max: number): string[] {
  const limit = Math.max(1, max);
  const valid = [...new Set(values.filter((time) => HHMM_RE.test(time)))].sort().slice(0, limit);
  return valid.length ? valid : [DEFAULT_DAILY_SWEEP_TIME];
}
