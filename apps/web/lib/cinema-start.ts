import { SYNC_LOCAL_CONFIG_KEY, type WorkflowRepository } from "@media-track/workflow";
import { managedFor } from "./sync/v2-access";
import { isDemoMode } from "./demo-mode";

export const CINEMA_STARTED_KEY = "cinema:started";

/** Only offer setup to a clean installation. In particular a signed-out
 * request, a configured but empty library and an evicted device are not new. */
export async function shouldOfferCinemaSetup(repo: WorkflowRepository, accountId: string) {
  if (!accountId || accountId === "acct_unauthenticated" || isDemoMode()) return false;
  const service = managedFor(repo);
  if (service) {
    await service.start();
    if (service.attached || process.env.MEDIA_TRACK_DESKTOP !== "1") return false;
  }
  const keys = [CINEMA_STARTED_KEY, SYNC_LOCAL_CONFIG_KEY, "discovery:v1:registry", "llm_base_url", "llm_model_id",
    "prowlarr_base_url", "preferred_language", "quality_preference", "selection_preference"];
  const configured = await Promise.all(keys.map(key => repo.getAccountSetting(accountId, key)));
  if (configured.some(Boolean) || (await repo.listConnectedStorages(accountId)).length) return false;
  if ((await repo.listTrackedSeasonStates({ accountId, connectedStorageId: null })).length) return false;
  if ((await repo.listMuseMessages?.(accountId, { limit: 1 }))?.length) return false;
  const globals = await Promise.all(["daily_sweep_times", "daily_sweep_time", "desktop_autoplay_next", "virtual_emby_enabled",
    "pan115_cookie", "llm_base_url"].map(key => repo.getSetting(key)));
  return !globals.some(Boolean) && !process.env.PAN115_COOKIE?.trim();
}
