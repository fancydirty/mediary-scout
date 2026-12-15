import { tailnetPath } from "../../../../lib/tailnet-media";
import { connection, NextResponse, type NextRequest } from "next/server";
import { REMOTE_INGRESS_HEADER, REMOTE_INGRESS_VALUE } from "../../../../lib/request-boundary";
import { hasLoginPassword, isRemoteRequest } from "../../../../lib/workflow-runtime";

/** Tells the /login page whether the instance is unclaimed (→ show the context-aware
 *  claim screen) and whether the default account already owns a library (→ "接管"
 *  copy vs "创建"). Read-only; safe before any auth.
 *
 *  `singleUser` lets the page render a password-only form: in single-user mode the
 *  account is always acct_default, so there is no username to ask an end user for.
 *
 *  `connection()` FIRST: reads the password state from the DB at request
 *  time. Without it, cacheComponents prerenders the handler at BUILD time (multi-user
 *  off) and serves a baked {needsClaim:false} forever → the owner can never claim →
 *  locked out. (Caught in prod live e2e. `export const dynamic` is disallowed under
 *  cacheComponents, so the opt-in is connection().)
 *
 *  `remote`: the visitor came through the tunnel. First-time setup (the first access
 *  password, or claiming the instance) is LAN-only, so the page shows a notice
 *  instead of a form for remote visitors. */
export async function GET(request: NextRequest) {
  await connection();
  const remote = isRemoteRequest(request.headers);
  return NextResponse.json({
    needsClaim: false,
    hasExistingLibrary: false,
    singleUser: true,
    // "unknown"（DB 读不出来）按已设密码上报，保持远程 fail-closed。
    passwordSet: (await hasLoginPassword()) !== false,
    browserPairing: request.headers.get(REMOTE_INGRESS_HEADER) === REMOTE_INGRESS_VALUE || !!tailnetPath(request.headers),
    remote,
  }, { headers: { "Cache-Control": "private, no-store" } });
}
