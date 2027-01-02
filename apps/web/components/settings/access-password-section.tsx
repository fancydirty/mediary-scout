import { headers } from "next/headers";
import { connection } from "next/server";
import { resolveIsDesktop } from "../../lib/playback-mode";
import { isDemoMode } from "../../lib/demo-mode";
import { deviceKey, remoteBrowsers } from "../../lib/remote-identity";
import { isPublicIngressActive, TEMPORARY_SESSION_SECONDS } from "../../lib/request-boundary";
import { resolveCurrentIsOwner } from "../../lib/settings-attention-server";
import { verifiedTailnet } from "../../lib/tailnet-media";
import { currentBrowser, getWorkflowRepository, hasLoginPassword, lanAuthRequired } from "../../lib/workflow-runtime";
import { AccessPasswordCard } from "./access-password-card";

export async function AccessPasswordSection({ passwordSet: status, remoteEnabled = false }: {
  passwordSet?: boolean | "unknown"; remoteEnabled?: boolean;
} = {}) {
  await connection();
  if (resolveIsDesktop() || isDemoMode() || !await resolveCurrentIsOwner()) return null;
  const h = await headers();
  const current = await currentBrowser(h);
  const passwordSet = status ?? await hasLoginPassword();
  const devices = await remoteBrowsers(getWorkflowRepository(), current ? deviceKey(current.id) : undefined).catch(() => null);
  const publicIngressActive = isPublicIngressActive(h, {
    openTunnelEnabled: remoteEnabled,
    verifiedTailnet: verifiedTailnet(h),
  });
  return <AccessPasswordCard initialPasswordSet={passwordSet} remoteEnabled={publicIngressActive} devices={devices}
    requireLanAuth={passwordSet === true && await lanAuthRequired(passwordSet)}
    lanAuthForced={process.env.MEDIA_TRACK_REQUIRE_LAN_AUTH === "1"}
    current={current ? { entry: current.remoteEntry!, remember: Date.parse(current.expiresAt) - Date.parse(current.createdAt) > TEMPORARY_SESSION_SECONDS * 1000 } : null} />;
}
