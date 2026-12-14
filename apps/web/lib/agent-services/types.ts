import type { WorkflowRepository } from "@media-track/workflow";
import { isDemoMode } from "../demo-mode";

export type AgentServiceErrorCode =
  | "AMBIGUOUS_MATCH"
  | "NOT_FOUND"
  | "NOT_TRACKED"
  | "DEMO_READ_ONLY"
  | "DRIVE_FROZEN"
  | "LLM_NOT_CONFIGURED"
  | "MASKED_SECRET_REJECTED"
  | "URL_SWAP_REQUIRES_NEW_SECRET"
  | "OVERWRITE_CONFIRMATION_REQUIRED"
  | "ADMIN_DISABLED"
  | "CONFIRMATION_REQUIRED"
  | "MESSAGE_ALREADY_CLAIMED"
  | "REPLACE_IN_FLIGHT"
  | "IN_FLIGHT_CONFLICT"
  | "NOT_CANCELLABLE"
  | "NOT_RETRIABLE"
  | "ASSRT_NOT_CONFIGURED"
  | "UNSUPPORTED_IN_DESKTOP"
  | "VALIDATION_ERROR"
  | "INTERNAL_ERROR";

export type ServiceFailure = {
  ok: false;
  code: AgentServiceErrorCode;
  message: string;
  remediation?: string;
  details?: unknown;
};

export type ServiceSuccess<T> = {
  ok: true;
  data: T;
  summary: string;
};

export type ServiceResult<T> = ServiceSuccess<T> | ServiceFailure;

export function ok<T>(data: T, summary: string): ServiceSuccess<T> {
  return { ok: true, data, summary };
}

export function fail(
  code: AgentServiceErrorCode,
  message: string,
  options?: { remediation?: string; details?: unknown },
): ServiceFailure {
  return {
    ok: false,
    code,
    message,
    ...(options?.remediation !== undefined ? { remediation: options.remediation } : {}),
    ...(options?.details !== undefined ? { details: options.details } : {}),
  };
}

/** Deterministic demo-mode write gate for all mutating agent services. */
export function assertWritable(): ServiceResult<null> {
  if (isDemoMode()) {
    return fail(
      "DEMO_READ_ONLY",
      "演示站为只读：此操作在 demo 模式下不可用。请自部署后使用。",
      { remediation: "请在自部署实例上执行写操作。" },
    );
  }
  return ok(null, "writable");
}

export const MCP_ADMIN_MODE_SETTING_KEY = "mcp_admin_mode";
export const MCP_ADMIN_UNTIL_SETTING_KEY = "mcp_admin_until";

export type McpAdminMode = "off" | "timed" | "on";

export interface McpAdminStatus {
  mode: McpAdminMode;
  enabled: boolean;
  until: string | null;
  remainingSeconds: number | null;
}

/**
 * Read the 3-state `mcp:admin` gate from `app_settings`.
 * Default is `"off"` (`enabled: false`). When `mode === "timed"`, expiry is checked
 * against `nowMs` (`nowMs >= Date.parse(until)` -> `enabled: false`).
 */
export async function getMcpAdminStatus(
  repo: Pick<WorkflowRepository, "getSetting">,
  nowMs: number = Date.now(),
): Promise<McpAdminStatus> {
  const rawMode = (await repo.getSetting(MCP_ADMIN_MODE_SETTING_KEY))?.trim();
  if (rawMode === "on") {
    return { mode: "on", enabled: true, until: null, remainingSeconds: null };
  }
  if (rawMode === "timed") {
    const rawUntil = (await repo.getSetting(MCP_ADMIN_UNTIL_SETTING_KEY))?.trim() || null;
    const untilMs = rawUntil ? Date.parse(rawUntil) : Number.NaN;
    if (!rawUntil || !Number.isFinite(untilMs) || nowMs >= untilMs) {
      return {
        mode: "timed",
        enabled: false,
        until: rawUntil && Number.isFinite(untilMs) ? new Date(untilMs).toISOString() : null,
        remainingSeconds: 0,
      };
    }
    return {
      mode: "timed",
      enabled: true,
      until: new Date(untilMs).toISOString(),
      remainingSeconds: Math.max(0, Math.ceil((untilMs - nowMs) / 1000)),
    };
  }
  return { mode: "off", enabled: false, until: null, remainingSeconds: null };
}

/**
 * Persist the 3-state `mcp:admin` gate (`off` | `timed` | `on`).
 * In `timed` mode, `durationMinutes` defaults to 15 (clamped to 1..1440).
 */
export async function setMcpAdminMode(
  repo: Pick<WorkflowRepository, "getSetting" | "setSetting">,
  mode: McpAdminMode,
  durationMinutes = 15,
): Promise<McpAdminStatus> {
  if (mode !== "off" && mode !== "timed" && mode !== "on") {
    throw new Error(`Invalid mcp_admin_mode: ${String(mode)}`);
  }
  if (mode === "timed") {
    const mins =
      typeof durationMinutes === "number" && Number.isFinite(durationMinutes)
        ? Math.min(1440, Math.max(1, Math.round(durationMinutes)))
        : 15;
    const nowMs = Date.now();
    const until = new Date(nowMs + mins * 60_000).toISOString();
    await repo.setSetting(MCP_ADMIN_UNTIL_SETTING_KEY, until);
    await repo.setSetting(MCP_ADMIN_MODE_SETTING_KEY, "timed");
    return getMcpAdminStatus(repo, nowMs);
  }
  await repo.setSetting(MCP_ADMIN_MODE_SETTING_KEY, mode);
  await repo.setSetting(MCP_ADMIN_UNTIL_SETTING_KEY, "");
  return getMcpAdminStatus(repo);
}

/** Normalize TMDB search/acquire/message mediaType (`"anime" -> "tv"`). */
export function normalizeAcquisitionMediaType(
  mediaType?: "movie" | "tv" | "anime" | null,
): "movie" | "tv" | undefined {
  if (mediaType === "movie") return "movie";
  if (mediaType === "tv" || mediaType === "anime") return "tv";
  return undefined;
}

export function parsePositiveIntId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function normalizeStorageIdParam(storageId?: string | null): string | undefined {
  if (storageId === undefined || storageId === null) return undefined;
  const trimmed = storageId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isWorkspaceNotFoundError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "WorkspaceNotFoundError" || error.message.startsWith("Workspace not found:"))
  );
}
