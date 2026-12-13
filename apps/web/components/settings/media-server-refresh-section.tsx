import { connection } from "next/server";
import { ChevronRight, RefreshCw } from "lucide-react";
import {
  MEDIA_SERVER_SETTING_KEYS,
  parseMediaServerDelaySeconds,
  readMediaServerConfig,
} from "@media-track/workflow";
import { MediaServerRefreshForm } from "../media-server-refresh-form";
import { resolveCurrentIsOwner } from "../../lib/settings-attention-server";
import { getAccountScopedSettings, getCurrentAccountId } from "../../lib/workflow-runtime";

/**
 * External Emby / Jellyfin / Plex / Webhook refresh section under Settings -> 播放与直连.
 * Fail-closed: returns null for unauthenticated remote callers so global settings and
 * MEDIA_TRACK_{EMBY,JELLYFIN,PLEX,MEDIA_WEBHOOK}_* env vars are never leaked.
 */
export async function MediaServerRefreshSection({ configuredOnly = false }: { configuredOnly?: boolean } = {}) {
  await connection();
  if (!(await resolveCurrentIsOwner())) return null;
  const repository = getAccountScopedSettings(await getCurrentAccountId());
  const [embyUrl, embyKey, jellyfinUrl, jellyfinKey, plexUrl, plexToken, webhookUrl, delayRaw, effective] =
    await Promise.all([
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.embyUrl),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.embyApiKey),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinUrl),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.plexUrl),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.plexToken),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.webhookUrl),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.delaySeconds),
      readMediaServerConfig(repository),
    ]);

  const hasAnyMediaServerConfigured = Boolean(
    effective.emby || effective.jellyfin || effective.plex || effective.webhookUrl,
  );

  // Preserve controls for existing targets so their owner can still disable them.
  if (configuredOnly && !hasAnyMediaServerConfigured && !embyUrl && !jellyfinUrl && !plexUrl && !webhookUrl) return null;

  return (
    <section className="m2-card m2-form-col">
      <details open={hasAnyMediaServerConfigured} className="group">
        <summary className="flex cursor-pointer list-none items-start justify-between gap-3 [&::-webkit-details-marker]:hidden">
          <div className="min-w-0 flex-1">
            <h2 className="m2-card-title">
              <RefreshCw size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
              <span>进阶：同步外部 Emby / Jellyfin / Plex / Webhook</span>
            </h2>
            <p className="m2-card-note">
              新视频落盘后自动通知你已有的媒体服务器刷新入库，无需手动扫库
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2 pt-0.5">
            <span className={hasAnyMediaServerConfigured ? "m2-badge m2-badge-ok" : "m2-badge"}>
              {hasAnyMediaServerConfigured ? "已配置" : "按需开启"}
            </span>
            <ChevronRight
              size={15}
              aria-hidden
              className="shrink-0 text-[var(--m2-ink-3)] transition-transform duration-150 group-open:rotate-90"
            />
          </div>
        </summary>
        <div className="mt-5 border-t border-[var(--m2-rule-subtle)] pt-5">
          <MediaServerRefreshForm
            initial={{
              embyUrl: embyUrl ?? "",
              embyKeySet: Boolean(embyKey?.trim()),
              jellyfinUrl: jellyfinUrl ?? "",
              jellyfinKeySet: Boolean(jellyfinKey?.trim()),
              plexUrl: plexUrl ?? "",
              plexTokenSet: Boolean(plexToken?.trim()),
              webhookSet: Boolean(webhookUrl?.trim()),
              delaySeconds: parseMediaServerDelaySeconds(delayRaw),
            }}
          />
        </div>
      </details>
    </section>
  );
}
