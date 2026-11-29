import { connection, NextResponse, type NextRequest } from "next/server";
import { pollWeixinQrStatus } from "@media-track/workflow";
import { withAccountChannelTransition } from "../../../../../../lib/channel-supervisor";
import { isDemoMode } from "../../../../../../lib/demo-mode";
import {
  CHANNEL_WX_ALLOW_FROM_KEY,
  CHANNEL_WX_CONTEXT_TOKENS_KEY,
  CHANNEL_WX_CREDENTIALS_KEY,
  CHANNEL_WX_ENABLED_KEY,
  CHANNEL_WX_STATUS_KEY,
  CHANNEL_WX_SYNC_BUF_KEY,
  getWeixinConfig,
  maskSecretToken,
} from "../../../../../../lib/muse/channel-store";
import {
  claimWeixinQrSessionForBinding,
  completeWeixinQrSession,
  deleteWeixinQrSession,
  getWeixinQrSessionForAccount,
  releaseWeixinQrSessionClaim,
  updateWeixinQrSessionBaseUrl,
} from "../../../../../../lib/muse/wechat-qr-sessions";
import { isSameOriginMutation } from "../../../../../../lib/subtitle-api-auth";
import { getCurrentAccountId, getWorkflowRepository } from "../../../../../../lib/workflow-runtime";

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

  const body = (await request.json().catch(() => ({}))) as {
    sessionId?: string;
    verifyCode?: string;
  };
  const sessionId = (body.sessionId ?? "").trim();
  if (!sessionId) {
    return NextResponse.json({ error: "缺少扫码会话标识" }, { status: 400 });
  }

  const repo = getWorkflowRepository();
  const session = await getWeixinQrSessionForAccount(sessionId, accountId, repo);
  if (!session) {
    return NextResponse.json({ status: "expired", message: "二维码已过期，请点击重新生成" }, { status: 200 });
  }
  if (session.state === "completed") {
    return NextResponse.json({
      status: "confirmed",
      ownerUserIdMask: session.completedOwnerUserIdMask ?? "",
      message: "微信影伴已完成绑定。",
    });
  }
  if (
    session.state === "binding" &&
    typeof session.claimExpiresAt === "number" &&
    session.claimExpiresAt > Date.now()
  ) {
    return NextResponse.json({
      status: "scaned",
      message: "正在完成微信影伴绑定，请稍候…",
    });
  }

  try {
    const result = await pollWeixinQrStatus({
      baseUrl: session.currentBaseUrl,
      qrcode: session.qrcode,
      verifyCode: body.verifyCode?.trim() || undefined,
      timeoutMs: 12_000,
    });

    if (result.status === "scaned_but_redirect") {
      await updateWeixinQrSessionBaseUrl(sessionId, accountId, result.redirectBaseUrl, repo);
      return NextResponse.json({
        status: "scaned",
        message: "已扫码，请在手机微信上点击确认登录…",
      });
    }

    if (result.status === "wait") {
      return NextResponse.json({ status: "wait", message: "请使用手机微信扫描二维码" });
    }

    if (result.status === "scaned") {
      return NextResponse.json({ status: "scaned", message: "已扫码，请在手机微信上点击确认登录…" });
    }

    if (result.status === "need_verifycode") {
      return NextResponse.json({
        status: "need_verifycode",
        message: "微信需要安全配对确认：请输入手机微信屏幕上显示的配对数字。",
      });
    }

    if (result.status === "verify_code_blocked") {
      return NextResponse.json({
        status: "verify_code_blocked",
        message: "配对数字验证未通过或次数受限，请核对后重试或重新生成二维码。",
      });
    }

    if (result.status === "expired") {
      await deleteWeixinQrSession(sessionId, accountId, repo);
      return NextResponse.json({ status: "expired", message: "二维码已过期，正在为你刷新…" });
    }

    if (result.status === "binded_redirect") {
      await deleteWeixinQrSession(sessionId, accountId, repo);
      return NextResponse.json({
        status: "binded_redirect",
        message: "该微信 Bot 已绑定当前实例。",
      });
    }

    // Require transactional batch support BEFORE claiming or writing any credentials/cursor!
    if (!repo.setAccountSettingsBatch) {
      return NextResponse.json(
        { error: "当前存储不支持原子保存微信通道配置，请升级存储后端" },
        { status: 501 },
      );
    }

    // Cross-worker atomic CAS claim on the shared QR session record.
    const claim = await claimWeixinQrSessionForBinding(sessionId, accountId, repo);
    if (claim.status === "expired") {
      return NextResponse.json(
        { status: "expired", message: "二维码已过期，请点击重新生成" },
        { status: 200 },
      );
    }
    if (claim.status === "already_completed") {
      return NextResponse.json({
        status: "confirmed",
        ownerUserIdMask: claim.ownerUserIdMask ?? maskSecretToken(result.credentials.ownerUserId),
        message: "微信影伴已完成绑定。",
      });
    }
    if (claim.status === "in_progress") {
      return NextResponse.json({
        status: "scaned",
        message: "正在完成微信影伴绑定，请稍候…",
      });
    }

    const ownerUserIdMask = maskSecretToken(result.credentials.ownerUserId) ?? "";
    let enteredFinalize = false;
    try {
      await withAccountChannelTransition(
        accountId,
        "wechat",
        async () => {
          const prev = await getWeixinConfig(repo, accountId);
          const sameBotAccount = prev.credentials?.accountId === result.credentials.accountId;
          const bindEntries: Array<{ key: string; value: string }> = [
            { key: CHANNEL_WX_CREDENTIALS_KEY, value: JSON.stringify(result.credentials) },
            { key: CHANNEL_WX_ALLOW_FROM_KEY, value: JSON.stringify([result.credentials.ownerUserId]) },
            { key: CHANNEL_WX_ENABLED_KEY, value: "1" },
            ...(sameBotAccount
              ? []
              : [
                  { key: CHANNEL_WX_SYNC_BUF_KEY, value: "" },
                  { key: CHANNEL_WX_CONTEXT_TOKENS_KEY, value: "{}" },
                ]),
            {
              key: CHANNEL_WX_STATUS_KEY,
              value: JSON.stringify({ state: "running", lastPollAt: new Date().toISOString() }),
            },
          ];
          await repo.setAccountSettingsBatch!(accountId, bindEntries);
        },
        {
          // Finalize session strictly AFTER runner reconciliation succeeds, under the same lock.
          afterReconcile: async () => {
            enteredFinalize = true;
            const finalized = await completeWeixinQrSession(
              sessionId,
              accountId,
              claim.claimToken,
              ownerUserIdMask,
              repo,
            );
            if (!finalized) {
              throw new Error("微信通道已启动，但扫码会话状态未能安全完成，请刷新设置页确认绑定状态。");
            }
          },
        },
      );
    } catch (transitionErr) {
      if (!enteredFinalize) {
        // Bind or runner reconciliation failed before completion — release claim so retry can recover.
        await releaseWeixinQrSessionClaim(sessionId, accountId, claim.claimToken, repo).catch(
          () => undefined,
        );
      }
      throw transitionErr;
    }

    return NextResponse.json({
      status: "confirmed",
      ownerUserIdMask,
      message: "微信影伴绑定成功！现在打开微信给影伴发一句「你好」即可开始对话。",
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "查询微信扫码状态失败，请稍后重试" },
      { status: 502 },
    );
  }
}
