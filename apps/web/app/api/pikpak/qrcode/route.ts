import type { NextRequest } from "next/server";
import { startPikPakLogin } from "../../../../lib/pikpak-login";
import { parseExpectedDriveTarget } from "../../../../lib/settings-drive";
import { resolveRequestOriginOrNull } from "../../../../lib/request-origin";
import { loginRequest, reply } from "./request";

export async function POST(request: NextRequest) {
  const input = await loginRequest(request);
  if (input instanceof Response) return input;
  const expected = parseExpectedDriveTarget(input.body.expected);
  if (!expected.ok) return reply({ ok: false, error: "无效的网盘登录目标。" }, 400);
  try {
    const session = await startPikPakLogin(input.accountId, expected.value, resolveRequestOriginOrNull(request.headers) ?? "", request.signal);
    return reply({ ok: true, ...session });
  } catch {
    return reply({ ok: false, error: "暂时无法获取 PikPak 授权二维码，请检查网络后重试。" }, 502);
  }
}
