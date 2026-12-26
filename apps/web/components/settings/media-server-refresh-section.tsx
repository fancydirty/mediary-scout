import { connection } from "next/server";
import { MEDIA_SERVER_SETTING_KEYS, readMediaServerConfig } from "@media-track/workflow";
import { cueMemoryScope } from "../../lib/cue/memory-scope";
import { isDemoMode } from "../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../lib/settings-attention-server";
import { canManageCinema } from "../../lib/sync/access";
import { getAccountScopedSettings, getCurrentAccountId, getWorkflowRepository } from "../../lib/workflow-runtime";
import { MediaServerRefreshForm } from "../media-server-refresh-form";

export async function MediaServerRefreshSection({ configuredOnly = false }: { configuredOnly?: boolean } = {}) {
  await connection();
  if (isDemoMode() || !await resolveCurrentIsOwner()) return null;
  const accountId = await getCurrentAccountId(), repo = getWorkflowRepository();
  if (!await canManageCinema(accountId, repo)) return null;
  const settings = getAccountScopedSettings(accountId, repo);
  const effective = await readMediaServerConfig(settings);
  const configured = !!(effective.emby || effective.jellyfin || effective.plex || effective.webhookUrl);
  if (configuredOnly && !configured) {
    // Incomplete installations still need a way to finish or clear the pair.
    const saved = await Promise.all(Object.values(MEDIA_SERVER_SETTING_KEYS)
      .filter(key => key !== MEDIA_SERVER_SETTING_KEYS.delaySeconds).map(key => settings.getSetting(key)));
    if (!saved.some(value => value?.trim())) return null;
  }
  return <MediaServerRefreshForm configured={configured} scope={cueMemoryScope(repo, accountId)} />;
}
