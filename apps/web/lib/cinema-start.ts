import { DEFAULT_ACCOUNT_ID, PATROL_CONCURRENCY_SETTING_KEY, SYNC_LOCAL_CONFIG_KEY, type WorkflowRepository } from "@media-track/workflow";
import { managedFor } from "./sync/v2-access";
import { isDemoMode } from "./demo-mode";

export const CINEMA_STARTED_KEY = "cinema:started";

/** Only offer setup to a clean installation. In particular a signed-out
 * request, a configured but empty library and an evicted device are not new. */
export async function shouldOfferCinemaSetup(repo: WorkflowRepository, accountId: string) {
  if (accountId !== DEFAULT_ACCOUNT_ID || isDemoMode()) return false;
  const service = managedFor(repo);
  if (service) {
    await service.start();
    if (service.attached) return false;
  }
  if (process.env.MEDIA_TRACK_SESSION_SECRET?.trim() || process.env.PAN115_COOKIE?.trim()) return false;
  // Both SQL backends seed the same passwordless owner. An adopted owner
  // can keep its username even after the login password is cleared.
  const accounts = await repo.listAccounts();
  if (accounts.length > 1 || accounts.some(a => a.id !== DEFAULT_ACCOUNT_ID || a.passwordHash ||
      a.username !== "default" || !a.isOwner || a.groupId !== null)) return false;
  if (await repo.hasAnyConnectedStorage()) return false;
  const keys = [CINEMA_STARTED_KEY, SYNC_LOCAL_CONFIG_KEY, "discovery:v1:registry", "llm_base_url", "llm_model_id",
    "prowlarr_base_url", "preferred_language", "quality_preference", "selection_preference"];
  const configured = await Promise.all(keys.map(key => repo.getAccountSetting(accountId, key)));
  if (configured.some(Boolean)) return false;
  if ((await repo.listTrackedSeasonStates({ accountId, connectedStorageId: null })).length) return false;
  if ((await repo.listMuseMessages?.(accountId, { limit: 1 }))?.length) return false;
  const globals = await Promise.all([
    "session_secret", "mediary_v2_upgraded_from_v1", "discovery:v1:ticket_hmac_secret",
    "daily_sweep_times", "daily_sweep_time", PATROL_CONCURRENCY_SETTING_KEY, "auto_update_enabled", "auto_update_time",
    "desktop_autoplay_next", "virtual_emby_enabled", "virtual_emby_server_id", "virtual_emby_image_secret",
    "pan115_cookie", "pan115.cookie", "pan115.cookieMeta", "llm_base_url",
  ].map(key => repo.getSetting(key)));
  return !globals.some(Boolean);
}
