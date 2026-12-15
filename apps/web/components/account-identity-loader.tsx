import { connection } from "next/server";
import { cookies, headers } from "next/headers";
import { hasLoginPassword, resolveSessionAccountId } from "../lib/workflow-runtime";
import { sessionCookieName, sessionScope } from "../lib/request-boundary";
import { DEFAULT_ACCOUNT_ID } from "@media-track/workflow";
import { AccountIdentity } from "./account-identity";

export function shouldShowSignOut(input: { passwordSet: boolean; hasSession: boolean }): boolean {
  return input.passwordSet && input.hasSession;
}

/** Request-time session probe; LAN requests have no session and render no control. */
export async function AccountIdentityLoader() {
  await connection();
  const passwordSet = (await hasLoginPassword().catch(() => false)) === true;
  const hdrs = await headers();
  const sessionCookie = (await cookies()).get(sessionCookieName(hdrs))?.value;
  const resolvedAccountId = sessionCookie
    ? await resolveSessionAccountId(sessionCookie,sessionScope(hdrs)).catch(() => null)
    : null;
  const hasSession = resolvedAccountId === DEFAULT_ACCOUNT_ID;
  if (!shouldShowSignOut({ passwordSet, hasSession })) return null;
  return <AccountIdentity />;
}
