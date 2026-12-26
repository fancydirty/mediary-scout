import { isDemoMode } from "./demo-mode";
import { resolveIsDesktop } from "./playback-mode";
import { resolveCurrentIsOwner } from "./settings-attention-server";
import { canManageCinema } from "./sync/access";
import { getWorkflowRepository, requireAuthenticatedAccountId } from "./workflow-runtime";

/** NAS updater controls follow instance ownership and host role. The
 * transport used by the authenticated browser does not limit these rights. */
export async function canManageNasUpdates() {
  try {
    if (isDemoMode() || resolveIsDesktop() || !await resolveCurrentIsOwner()) return false;
    return await canManageCinema(await requireAuthenticatedAccountId(), getWorkflowRepository());
  } catch { return false; }
}
