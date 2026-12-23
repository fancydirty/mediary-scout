import { SYNC_LOCAL_CONFIG_KEY, type WorkflowRepository } from "@media-track/workflow";
import { CinemaError } from "./v2-access";

/** Old keys never authenticate v2. Keep the original library in place, with
 * automation suspended until the owner explicitly retires the old binding. */
export async function legacyBinding(repo: WorkflowRepository, profile: string) {
  const raw = await repo.getAccountSetting(profile, SYNC_LOCAL_CONFIG_KEY);
  if (!raw) return null;
  let saved;
  try { saved = JSON.parse(raw); } catch { throw new CinemaError("unreadable_config"); }
  if (typeof saved?.enabled !== "boolean") throw new CinemaError("unreadable_config");
  return saved.enabled || saved.evictionNotice ? raw : null;
}

export async function retainLegacyLibrary(repo: WorkflowRepository, profile: string) {
  const prior = await legacyBinding(repo, profile);
  if (!prior) throw new CinemaError("local_changed");
  const next = JSON.stringify({ enabled: false, retained: true });
  const cleared = repo.clearSyncState
    ? await repo.clearSyncState(profile, next, { expectedConfig: prior })
    : await repo.compareAndSetAccountSetting(profile, SYNC_LOCAL_CONFIG_KEY, prior, next);
  if (!cleared) throw new CinemaError("local_changed");
}
