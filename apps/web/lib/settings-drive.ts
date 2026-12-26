import { createHash } from "node:crypto";
import type { WorkflowRepository } from "@media-track/workflow";
import { maskProviderUid } from "./mask-provider-uid";

// Earlier standalone IDs include the provider UID, sometimes stripped of
// punctuation. Keep the database keys (and therefore tracking history) intact.
export function settingsDriveId(id: string, uid: string): string {
  const suffix = uid?.replace(/[^A-Za-z0-9]/g, "").slice(0, 48);
  if (!uid || (!id.includes(uid) && !(suffix && id.endsWith("_" + suffix)))) return id;
  return "ref_" + createHash("sha256").update(JSON.stringify([id, uid])).digest("base64url");
}

export function settingsDriveLabel(label: string | null, uid: string) {
  return label && uid && label.includes(uid) ? maskProviderUid(uid) : label;
}

export async function resolveSettingsDriveId(repo: Pick<WorkflowRepository, "listConnectedStorages">, accountId: string, id: string) {
  if (!id.startsWith("ref_")) return id;
  const rows = await repo.listConnectedStorages(accountId);
  return rows.find(row => settingsDriveId(row.id, row.providerUid) === id)?.id;
}

export class DriveLoginMismatch extends Error {
  constructor() { super("请使用同一个网盘账号重新登录。原有登录信息未更改。"); }
}

/** Validates an optional re-login target (`expected`). Rejects null, non-string, and blank strings. */
export function parseExpectedDriveTarget(value: unknown): { ok: true; value: string | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== "string") return { ok: false };
  const trimmed = value.trim();
  return trimmed ? { ok: true, value: trimmed } : { ok: false };
}

/** Never forward upstream response bodies, cookie contents or exception details. */
export function driveLoginMessage(error: unknown) {
  if (error instanceof DriveLoginMismatch) return error.message;
  if (error instanceof Error && error.name === "UnauthenticatedAccountError") return "未登录，请先登录后再操作。";
  if (error instanceof Error && error.name === "StorageOwnedByOtherAccountError") return "该网盘账号已被本实例的其他用户连接，无法重复绑定。";
  return "登录失败，请检查账号与登录凭据后重试。";
}
