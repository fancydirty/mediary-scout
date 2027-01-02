import type { NextRequest } from "next/server";
import { deliverPikPakCallback } from "../../../../../lib/pikpak-login";
import { resolveRequestOriginOrNull } from "../../../../../lib/request-origin";

export function GET(request: NextRequest) {
  const ok = deliverPikPakCallback(resolveRequestOriginOrNull(request.headers) ?? "", request.nextUrl.search);
  return new Response(ok ? "已收到 PikPak 授权码，请返回巡影查看连接结果。" : "授权地址无效或已过期，请返回巡影重新授权。", {
    status: ok ? 200 : 400,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" },
  });
}
