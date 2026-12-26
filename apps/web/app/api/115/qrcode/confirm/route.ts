import { DriveLoginMismatch, driveLoginMessage, parseExpectedDriveTarget } from "../../../../../lib/settings-drive";
import { isDemoMode } from "../../../../../lib/demo-mode";
import { NextResponse, type NextRequest } from "next/server";
import { isSameOriginMutation } from "../../../../../lib/subtitle-api-auth";
import {
  completePan115QrLogin,
  StorageOwnedByOtherAccountError,
  UnauthenticatedAccountError,
} from "../../../../../lib/workflow-runtime";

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
  // client error (400), not an infra failure (502). Empty body → missing params.
  const body = (await request.json().catch(() => null)) as {
    session?: { uid?: string; time?: number; sign?: string };
    app?: string;
    expected?: unknown;
  } | null;
  const { uid, time, sign } = body?.session ?? {};
  if (!uid || !sign || typeof time !== "number") {
    return NextResponse.json({ ok: false, error: "missing session params" }, { status: 400 });
  }
  const expected = parseExpectedDriveTarget(body?.expected);
  if (!expected.ok) {
    return NextResponse.json({ ok: false, error: "invalid expected target" }, { status: 400 });
  }
  try {
    await completePan115QrLogin({
      expected: expected.value,
      session: { uid, time, sign, qrcodeContent: "" },
      ...(body!.app === undefined ? {} : { app: body!.app }),
    });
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
