import { connection, NextResponse, type NextRequest } from "next/server";
import QRCode from "qrcode";
import { startWeixinQrLogin } from "@media-track/workflow";
import { isDemoMode } from "../../../../../../lib/demo-mode";
import { getWeixinConfig } from "../../../../../../lib/cue/channel-store";
import { createWeixinQrSession } from "../../../../../../lib/cue/wechat-qr-sessions";
import { isSameOriginMutation } from "../../../../../../lib/subtitle-api-auth";
import { getCurrentAccountId, getWorkflowRepository } from "../../../../../../lib/workflow-runtime";
import { requireCinemaChannelHost } from "../../../cinema-access";

export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站请求已被拦截" }, { status: 403 });
  }
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站不支持微信扫码绑定" }, { status: 403 });
  }
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }

  const repo = getWorkflowRepository();
  const forbidden = await requireCinemaChannelHost(accountId, repo);
  if (forbidden) return forbidden;

  try {
    const existing = await getWeixinConfig(repo, accountId);
    const localTokenList = existing.credentials?.botToken ? [existing.credentials.botToken] : [];

    const started = await startWeixinQrLogin({ localTokenList, signal: request.signal });
    request.signal.throwIfAborted();
    const postStartForbidden = await requireCinemaChannelHost(accountId, repo);
    if (postStartForbidden) return postStartForbidden;

    const qrDataUrl = await QRCode.toDataURL(started.qrcodeUrl, {
      width: 260,
      margin: 2,
      errorCorrectionLevel: "M",
    });

    request.signal.throwIfAborted();
    const session = await createWeixinQrSession({
      accountId,
      qrcode: started.qrcode,
      baseUrl: started.baseUrl,
      repo,
    });

    return NextResponse.json(
      {
        ok: true,
        sessionId: session.sessionId,
        qrDataUrl,
        expiresAt: new Date(session.expiresAt).toISOString(),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json(
      { error: "生成微信二维码失败，请稍后重试" },
      { status: 502 },
    );
  }
}
