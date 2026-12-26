import { DriveLoginMismatch, driveLoginMessage, parseExpectedDriveTarget } from "../../../../../lib/settings-drive";
import { isDemoMode } from "../../../../../lib/demo-mode";
import { NextResponse, type NextRequest } from "next/server";
import { isSameOriginMutation } from "../../../../../lib/subtitle-api-auth";
import {
  completePan123QrLogin,
  StorageOwnedByOtherAccountError,
  UnauthenticatedAccountError,
} from "../../../../../lib/workflow-runtime";

// The ~90-day 123 login token is a JWT (eyJ… header.payload.signature) — the
// poll hands it to the browser verbatim, and it IS the final credential (no
// 天翼-style exchange). Validate the JWT shape before touching the runtime.
// Length cap BEFORE the regex (mirrors status route's uniID cap): this is an
// unauthenticated endpoint — without it a malicious MB-sized eyJ… body gets
// full-regex-scanned and shipped verbatim in a Bearer header upstream. A real
// 90-day token is ~500 bytes; 4096 is ample headroom.
const MAX_TOKEN_LENGTH = 4096;
const PAN123_TOKEN_SHAPE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function isValidPan123Token(token: string): boolean {
  return token.length > 0 && token.length <= MAX_TOKEN_LENGTH && PAN123_TOKEN_SHAPE.test(token);
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ ok: false, error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ ok: false, error: "请求必须使用 JSON 格式" }, { status: 415 });
  }
  if (isDemoMode()) return NextResponse.json({ ok: false, error: "演示站只读" }, { status: 403 });
  // Parse the body OUTSIDE the business try/catch: invalid/missing JSON is a
  // client error (400), not an infra failure (502) — mirrors tianyi's confirm.
  const body = (await request.json().catch(() => null)) as { token?: unknown; expected?: unknown } | null;
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  if (!isValidPan123Token(token)) {
    return NextResponse.json({ ok: false, error: "缺少或非法的登录 token" }, { status: 400 });
  }
  const expected = parseExpectedDriveTarget(body?.expected);
  if (!expected.ok) {
    return NextResponse.json({ ok: false, error: "invalid expected target" }, { status: 400 });
  }
  try {
    await completePan123QrLogin(token, expected.value);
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
