import { createHash } from "node:crypto";
import { SYNC_LOCAL_CONFIG_KEY, type WorkflowRepository } from "@media-track/workflow";
import { managedFor } from "../sync/v2-access";
import type { WorkspaceRepo } from "./cue-workspace";

export const CUE_INDEX = "cue:ws:index";
export const CUE_SLEEP_UNDO = "cue:ws:sleep-undo";
export async function readCueForgetBoundary(repo: WorkspaceRepo, id: string): Promise<string | null> {
  const raw = await repo.getAccountSetting(id, CUE_INDEX);
  if (!raw) return null;
  const files = JSON.parse(raw) as { path: string; forgottenThrough?: string }[];
  return files.find(f => f.path === "MEMORY.md")?.forgottenThrough ?? null;
}
export const CUE_READ_ONLY = "这台设备只能查看家庭偏好，请在影院主机上修改。";

// Only the workspace documents are projected. These account settings stay
// in the active local partition, never in a Markdown body or a chat prompt.
export function cueMemoryScope(repo: WorkspaceRepo, id: string) {
  const cinema = managedFor(repo);
  return createHash("sha256").update(JSON.stringify([id, cinema?.mediaScope, cinema?.role, cinema?.epoch])).digest("base64url");
}
export async function canEditCueMemory(repo: WorkspaceRepo, id: string) {
  // The sync projection itself reads the workspace factory at module load.
  const { canManageCinema } = await import("../sync/access");
  try {
    return await canManageCinema(id, repo as WorkflowRepository);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "unreadable_config") {
      try {
        const raw = await repo.getAccountSetting(id, SYNC_LOCAL_CONFIG_KEY);
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          parsed.enabled === undefined &&
          !parsed.evictionNotice &&
          typeof parsed.cursor === "number"
        ) {
          return process.env.MEDIA_TRACK_PLATFORM_KIND !== "mobile";
        }
      } catch {
        return false;
      }
    }
    return false;
  }
}

// Active requests retain a cancellation signal, not a copy of the user's
// preferences. Each turn still reads the authoritative revision from storage.
const key = Symbol.for("mediary.cue.workspace.readers");
const runtime = globalThis as typeof globalThis & { [key]?: WeakMap<WorkspaceRepo, Map<string, AbortController>> };
const readers = runtime[key] ??= new WeakMap<WorkspaceRepo, Map<string, AbortController>>();
export function cueMemorySignal(repo: WorkspaceRepo, id: string) {
  let map = readers.get(repo);
  if (!map) readers.set(repo, map = new Map());
  let lease = map.get(id);
  if (!lease) map.set(id, lease = new AbortController());
  const device = managedFor(repo)?.signal;
  return device ? AbortSignal.any([lease.signal, device]) : lease.signal;
}
export function invalidateCueMemory(repo: WorkspaceRepo, id: string) {
  const map = readers.get(repo);
  map?.get(id)?.abort();
  map?.delete(id);
}
