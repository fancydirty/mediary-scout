import { connection } from "next/server";
import { cookies } from "next/headers";
import { hasLoginPassword, resolveSessionAccountId, SESSION_COOKIE_NAME } from "../lib/workflow-runtime";
import { DEFAULT_ACCOUNT_ID } from "@media-track/workflow";
import { AccountIdentity } from "./account-identity";

export function shouldShowSignOut(input: { passwordSet: boolean; hasSession: boolean }): boolean {
  return input.passwordSet && input.hasSession;
}

/** Request-time session probe; LAN requests have no session and render no control. */
export async function AccountIdentityLoader() {
  await connection();
  const passwordSet = (await hasLoginPassword().catch(() => false)) === true;
  const sessionCookie = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const resolvedAccountId = sessionCookie
    ? await resolveSessionAccountId(sessionCookie).catch(() => null)
    : null;
  const hasSession = resolvedAccountId === DEFAULT_ACCOUNT_ID;
  if (!shouldShowSignOut({ passwordSet, hasSession })) return null;
  return <AccountIdentity />;
}
