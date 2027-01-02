import type { NextRequest } from "next/server";
import { pollPikPakLogin } from "../../../../../lib/pikpak-login";
import { driveLoginMessage, DriveLoginMismatch } from "../../../../../lib/settings-drive";
import { connectPikPak, StorageOwnedByOtherAccountError } from "../../../../../lib/workflow-runtime";
import { loginRequest, reply } from "../request";

export async function POST(request: NextRequest) {
  const input = await loginRequest(request);
  if (input instanceof Response) return input;
  const { sessionId, callbackUrl } = input.body;
  if (typeof sessionId !== "string" || !sessionId || (callbackUrl !== undefined && typeof callbackUrl !== "string")) {
    return reply({ ok: false, error: "无效的授权请求。" }, 400);
  }
  try {
    const result = await pollPikPakLogin(input.accountId, sessionId, callbackUrl);
    if (result.status === "invalid_callback") {
      return reply({ ok: false, error: "请粘贴本次 PikPak 授权后浏览器地址栏里的完整地址。" }, 400);
    }
    if (result.status !== "confirmed") return reply({ ok: true, ...result });
    await connectPikPak(result.tokens, result.expected);
    return reply({ ok: true, status: "confirmed" });
  } catch (error) {
    const conflict = error instanceof StorageOwnedByOtherAccountError || error instanceof DriveLoginMismatch;
    return reply({ ok: false, error: driveLoginMessage(error) }, conflict ? 409 : 502);
  }
}
