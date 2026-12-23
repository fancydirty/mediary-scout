import { headers } from "next/headers";
import { connection } from "next/server";
import { resolveIsDesktop } from "../../lib/playback-mode";
import { isDemoMode } from "../../lib/demo-mode";
import { deviceKey, remoteBrowsers } from "../../lib/remote-identity";
import { TEMPORARY_SESSION_SECONDS } from "../../lib/request-boundary";
import { resolveCurrentIsOwner } from "../../lib/settings-attention-server";
import { currentBrowser, getWorkflowRepository, hasLoginPassword } from "../../lib/workflow-runtime";
import { AccessPasswordCard } from "./access-password-card";

export async function AccessPasswordSection() {
  await connection();
  if (resolveIsDesktop() || isDemoMode() || !await resolveCurrentIsOwner()) return null;
  const current = await currentBrowser(await headers());
  const passwordSet = await hasLoginPassword();
  let remoteEnabled = false;
  if (process.env.MEDIA_TRACK_REMOTE_ACCESS === "1") {
    try {
      remoteEnabled = (await import("../../lib/remote-access")).remoteAccess()?.status().enabled ?? false;
    } catch { remoteEnabled = true; }
  }
  const devices = await remoteBrowsers(getWorkflowRepository(), current ? deviceKey(current.id) : undefined).catch(() => null);
  return <AccessPasswordCard initialPasswordSet={passwordSet} remoteEnabled={remoteEnabled} devices={devices}
    current={current ? { entry: current.remoteEntry!, remember: Date.parse(current.expiresAt) - Date.parse(current.createdAt) > TEMPORARY_SESSION_SECONDS * 1000 } : null} />;
}
