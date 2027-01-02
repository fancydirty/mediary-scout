import { NextResponse, type NextRequest } from "next/server";
import { TianyiQrLoginClient, type TianyiQrSession } from "@media-track/workflow";
import { BodyTooLargeError, readBoundedBodyBytes } from "../../../../../lib/subtitle-api-auth";
import { validateTianyiQrSession } from "../../../../../lib/tianyi-qr-session";
import { guardQrCreation } from "../../../cloud-family/qrcode-auth";

// POST (not GET like quark): the 天翼 poll needs the WHOLE session (uuid/paramId/
// lt/… + the stateful cookie jar) — too rich for query params. The response
// carries pollStatus's UPDATED jar; the component must store it back into its
// session before the next poll / the final confirm (rolling round-trip).
export async function POST(request: NextRequest): Promise<NextResponse> {
  const denied = await guardQrCreation(request);
  if (denied) return denied;
  let body: { session?: TianyiQrSession } | null = null;
  try {
    body = JSON.parse(new TextDecoder().decode(await readBoundedBodyBytes(request, 32 * 1024)));
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return NextResponse.json({ ok: false, error: "请求体过大" }, { status: 413 });
    }
  }
  const session = body?.session;
  const valid = validateTianyiQrSession(session);
  if (!valid.ok) {
    return NextResponse.json({ ok: false, error: valid.error }, { status: 400 });
  }
  try {
    const result = await new TianyiQrLoginClient().pollStatus(session as TianyiQrSession);
    return NextResponse.json({ ok: true, ...result });
  } catch {
    return NextResponse.json({ ok: false, error: "暂时无法查询登录状态。" }, { status: 502 });
  }
}
