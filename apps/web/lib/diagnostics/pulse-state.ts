import { isDemoModeFromEnv } from "../demo-mode";
import {
  formatUtcDay,
  isPulseErrorCode,
  isPulseSubsystem,
  PULSE_MAX_ERROR_COUNT,
  PULSE_MAX_ERRORS,
  type PulseErrorCode,
  type PulseErrorEntryV1,
  type PulseSubsystem,
} from "./pulse-schema";

export interface PulseProcessState {
  optedIn: boolean | null;
  checkedAtMs: number;
  errorDay: string;
  errors: Map<string, number>;
  nextFlushCheckAtMs: number;
  flushInFlight: boolean;
  envCleanupDone: boolean;
}

const PULSE_STATE_SYMBOL = Symbol.for("mediary.pulse.state.v1");

export function getPulseState(): PulseProcessState {
  const g = globalThis as typeof globalThis & { [PULSE_STATE_SYMBOL]?: PulseProcessState };
  if (!g[PULSE_STATE_SYMBOL]) {
    g[PULSE_STATE_SYMBOL] = {
      optedIn: null,
      checkedAtMs: 0,
      errorDay: "",
      errors: new Map<string, number>(),
      nextFlushCheckAtMs: 0,
      flushInFlight: false,
      envCleanupDone: false,
    };
  }
  return g[PULSE_STATE_SYMBOL];
}

export function __resetPulseStateForTests(): void {
  const state = getPulseState();
  state.optedIn = null;
  state.checkedAtMs = 0;
  state.errorDay = "";
  state.errors.clear();
  state.nextFlushCheckAtMs = 0;
  state.flushInFlight = false;
  state.envCleanupDone = false;
}

export function clearPendingDiagnosticErrors(): void {
  getPulseState().errors.clear();
}

/**
 * Explicit hard disable switch (`MEDIARY_TELEMETRY_DISABLED=1` or `"true"`).
 * Deliberately does NOT read generic `DO_NOT_TRACK=1` so developer shell profiles
 * never silently grey out or disable user preferences in the desktop app.
 */
export function isTelemetryEnvDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.MEDIARY_TELEMETRY_DISABLED?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/**
 * Hot-path O(1) error code counter. Never touches the database, never accepts
 * raw Error messages or paths, and does zero allocation when telemetry is OFF.
 */
export function recordDiagnosticError(
  subsystem: PulseSubsystem,
  code: PulseErrorCode,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (isDemoModeFromEnv(env) || isTelemetryEnvDisabled(env)) return;
  const state = getPulseState();
  if (state.optedIn !== true) return;
  if (!isPulseSubsystem(subsystem) || !isPulseErrorCode(code)) return;

  const today = formatUtcDay(now);
  if (state.errorDay !== today) {
    state.errorDay = today;
    state.errors.clear();
  }

  const key = `${subsystem}:${code}`;
  const prev = state.errors.get(key);
  if (prev !== undefined) {
    state.errors.set(key, Math.min(PULSE_MAX_ERROR_COUNT, prev + 1));
    return;
  }
  if (state.errors.size >= PULSE_MAX_ERRORS) return;
  state.errors.set(key, 1);
}

/**
 * Classify an opaque SDK/HTTP error into a strict allowlisted `PulseErrorCode`
 * without retaining any part of the message text.
 */
export function classifyDiagnosticErrorCode(error: unknown): PulseErrorCode {
  if (typeof error === "object" && error !== null) {
    const status =
      typeof (error as { statusCode?: unknown }).statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : typeof (error as { status?: unknown }).status === "number"
          ? (error as { status: number }).status
          : null;
    if (status === 401) return "auth_expired";
    if (status === 402) return "quota_exceeded";
    if (status === 403) return "permission_denied";
    if (status === 404) return "not_found";
    if (status === 409) return "conflict";
    if (status === 429) return "rate_limited";
    if (status !== null && status >= 400 && status < 500) return "upstream_4xx";
    if (status !== null && status >= 500 && status < 600) return "upstream_5xx";

    const name =
      typeof (error as { name?: unknown }).name === "string"
        ? (error as { name: string }).name
        : "";
    if (name === "TimeoutError" || name === "AbortError") return "timeout";
  }

  const msg = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/\b429\b|too many requests|rate[ _-]?limit/i.test(msg)) return "rate_limited";
  if (/\b402\b|insufficient.*balance|quota/i.test(msg)) return "quota_exceeded";
  if (/\b401\b|unauthorized|invalid api key/i.test(msg)) return "auth_expired";
  if (/\b403\b|forbidden/i.test(msg)) return "permission_denied";
  if (/timed?\s*out|etimedout|timeout/i.test(msg)) return "timeout";
  if (/econnrefused|econnreset|enotfound|fetch failed|network/i.test(msg)) {
    return "network_unreachable";
  }
  if (/\b50[0234]\b|bad gateway|service unavailable/i.test(msg)) return "upstream_5xx";
  if (/invalid json|unexpected token/i.test(msg)) return "invalid_response";
  return "internal_error";
}

export function getTodayDiagnosticErrors(
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): PulseErrorEntryV1[] {
  if (isDemoModeFromEnv(env) || isTelemetryEnvDisabled(env)) return [];
  const state = getPulseState();
  if (state.optedIn !== true) return [];
  const today = formatUtcDay(now);
  if (state.errorDay !== today || state.errors.size === 0) return [];

  const list: PulseErrorEntryV1[] = [];
  for (const [key, count] of state.errors) {
    const idx = key.indexOf(":");
    if (idx <= 0) continue;
    const subsystem = key.slice(0, idx);
    const code = key.slice(idx + 1);
    if (isPulseSubsystem(subsystem) && isPulseErrorCode(code) && count >= 1) {
      list.push({ subsystem, code, count: Math.min(PULSE_MAX_ERROR_COUNT, count) });
    }
  }
  return list.sort(
    (a, b) => a.subsystem.localeCompare(b.subsystem) || a.code.localeCompare(b.code),
  );
}
