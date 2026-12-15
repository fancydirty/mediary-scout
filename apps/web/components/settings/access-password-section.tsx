import { headers } from "next/headers";
import { REMOTE_INGRESS_HEADER } from "../../lib/request-boundary";
import { connection } from "next/server";
import { resolveIsDesktop } from "../../lib/playback-mode";
import { isDemoMode } from "../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../lib/settings-attention-server";
import { hasLoginPassword } from "../../lib/workflow-runtime";
import { AccessPasswordCard } from "./access-password-card";

/**
 * Single-user remote access password section under Settings -> 更新与安全.
 * Fail-closed: hidden in demo mode AND for unauthenticated remote visitors
 * (e.g., requests carrying an invalid/expired mt_session cookie).
 */
export async function AccessPasswordSection() {
  await connection();
  if (resolveIsDesktop() || isDemoMode() || (await headers()).has(REMOTE_INGRESS_HEADER) || !(await resolveCurrentIsOwner())) return null;
  const passwordSet = (await hasLoginPassword()) !== false;
  let remoteEnabled = false;
  if (process.env.MEDIA_TRACK_REMOTE_ACCESS === "1") {
    try {
      remoteEnabled = (await import("../../lib/remote-access")).remoteAccess()?.status().enabled ?? false;
    } catch { remoteEnabled = true; }
  }
  return <AccessPasswordCard key={String(passwordSet)} initialPasswordSet={passwordSet} remoteEnabled={remoteEnabled} />;
}
