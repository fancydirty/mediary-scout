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
  if (resolveIsDesktop() || isDemoMode() || !(await resolveCurrentIsOwner())) return null;
  const passwordSet = (await hasLoginPassword()) !== false;
  return <AccessPasswordCard initialPasswordSet={passwordSet} />;
}
