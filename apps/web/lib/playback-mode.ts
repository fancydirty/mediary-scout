import { isVirtualEmbyEnabled, type WorkflowRepository } from "@media-track/workflow";

export const DESKTOP_AUTOPLAY_KEY = "desktop_autoplay_next";

export function resolveIsDesktop(env: Record<string, string | undefined> = process.env): boolean {
  return env.MEDIA_TRACK_DESKTOP === "1";
}

/** A desktop has a loopback player, even when an earlier install left its server switch off. */
export async function playbackMode(repo: Pick<WorkflowRepository, "getSetting">, local: boolean) {
  if (resolveIsDesktop()) return local ? "desktop" : "off";
  return await isVirtualEmbyEnabled(repo) ? "server" : "off";
}
