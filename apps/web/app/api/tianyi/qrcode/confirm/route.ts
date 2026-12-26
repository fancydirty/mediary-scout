import { DriveLoginMismatch, driveLoginMessage, parseExpectedDriveTarget } from "../../../../../lib/settings-drive";
import { isDemoMode } from "../../../../../lib/demo-mode";
import { NextResponse, type NextRequest } from "next/server";
import { isSameOriginMutation } from "../../../../../lib/subtitle-api-auth";
import {
  completeTianyiQrLogin,
  StorageOwnedByOtherAccountError,
  UnauthenticatedAccountError,
} from "../../../../../lib/workflow-runtime";
import { validateTianyiQrSession, validateTianyiRedirectUrl } from "../../../../../lib/tianyi-qr-session";
import type { TianyiQrSession } from "@media-track/workflow";

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ ok: false, error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ ok: false, error: "请求必须使用 JSON 格式" }, { status: 415 });
  }
  if (isDemoMode()) return NextResponse.json({ error: "演示站只读" }, { status: 403 });
  // Parse the body OUTSIDE the business try/catch: invalid/missing JSON is a
  // client error (400), not an infra failure (502). The session here must be the
  // component's FRESHEST copy (its cookie jar updated from the last /status
  // response) — a stale jar can drop a cookie 天翼 rotated mid-poll and fail the
  // getSessionForPC exchange on the real network.
  const body = (await request.json().catch(() => null)) as {
    session?: TianyiQrSession;
    redirectUrl?: string;
    expected?: unknown;
  } | null;
  const sessionValid = validateTianyiQrSession(body?.session);
  if (!sessionValid.ok) {
    return NextResponse.json({ ok: false, error: sessionValid.error }, { status: 400 });
  }
  const redirectValid = validateTianyiRedirectUrl(body?.redirectUrl);
  if (!redirectValid.ok) {
    return NextResponse.json({ ok: false, error: redirectValid.error }, { status: 400 });
  }
  const expected = parseExpectedDriveTarget(body?.expected);
  if (!expected.ok) {
    return NextResponse.json({ ok: false, error: "invalid expected target" }, { status: 400 });
  }
  try {
    await completeTianyiQrLogin(body!.session as TianyiQrSession, body!.redirectUrl as string, expected.value);
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) {
      return NextResponse.json({ ok: false, error: driveLoginMessage(error) }, { status: 401 });
    }
    if (error instanceof StorageOwnedByOtherAccountError || error instanceof DriveLoginMismatch) {
      return NextResponse.json({ ok: false, error: driveLoginMessage(error) }, { status: 409 });
    }
    return NextResponse.json(
      { ok: false, error: driveLoginMessage(error) },
      { status: 502 },
    );
  }
}
