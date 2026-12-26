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
} from "../../../../../../lib/cue/channel-store";
import {
  claimAndPersistWeixinBinding,
  completeWeixinQrSession,
  deleteWeixinQrSession,
  getWeixinQrSessionForAccount,
  releaseWeixinQrSessionClaim,
  updateWeixinQrSessionBaseUrl,
  type ClaimWeixinQrSessionResult,
} from "../../../../../../lib/cue/wechat-qr-sessions";
import { isSameOriginMutation } from "../../../../../../lib/subtitle-api-auth";
import { canManageCinema } from "../../../../../../lib/sync/access";
import { getCurrentAccountId, getWorkflowRepository } from "../../../../../../lib/workflow-runtime";
import { cinemaChannelForbiddenResponse, requireCinemaChannelHost } from "../../../cinema-access";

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

  const body = (await request.json().catch(() => ({}))) as {
    sessionId?: string;
    verifyCode?: string;
  };
  const sessionId = (body.sessionId ?? "").trim();
  if (!sessionId) {
    return NextResponse.json({ error: "缺少扫码会话标识" }, { status: 400 });
  }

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

  let bindingPersisted = false;
  let enteredFinalize = false;

  try {
    const result = await pollWeixinQrStatus({
      baseUrl: session.currentBaseUrl,
      qrcode: session.qrcode,
      verifyCode: body.verifyCode?.trim() || undefined,
      timeoutMs: 12_000,
      signal: request.signal,
    });
    request.signal.throwIfAborted();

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

    if (result.status === "expired" || result.status === "binded_redirect") {
      const del = await deleteWeixinQrSession(sessionId, accountId, repo);
      if (del.state === "completed") {
        return NextResponse.json({
          status: "confirmed",
          ownerUserIdMask: del.ownerUserIdMask ?? "",
          message: "微信影伴已完成绑定。",
        });
      }
      if (del.state === "binding") {
        return NextResponse.json({
          status: "scaned",
          message: "正在完成微信影伴绑定，请稍候…",
        });
      }
      return NextResponse.json(
        result.status === "expired"
          ? { status: "expired", message: "二维码已过期，正在为你刷新…" }
          : { status: "binded_redirect", message: "该微信 Bot 已绑定当前实例。" },
      );
    }

    // Require conditional transactional batch support BEFORE entering transition!
    if (!repo.compareAndSetAccountSettingsBatch) {
      return NextResponse.json(
        { error: "当前存储不支持原子保存微信通道配置，请升级存储后端" },
        { status: 501 },
      );
    }

    const ownerUserIdMask = maskSecretToken(result.credentials.ownerUserId) ?? "";
    let claimedToken: string | null = null;

    let outcome: ClaimWeixinQrSessionResult | { status: "forbidden" };

    try {
      outcome = await withAccountChannelTransition(
        accountId,
        "wechat",
        async (): Promise<ClaimWeixinQrSessionResult | { status: "forbidden" }> => {
          if (!(await canManageCinema(accountId, repo))) {
            return { status: "forbidden" as const };
          }
          request.signal.throwIfAborted();
          const claimRes = await claimAndPersistWeixinBinding({
            sessionId,
            accountId,
            repo,
            buildBindEntries: async () => {
              const prev = await getWeixinConfig(repo, accountId);
              const sameBotAccount = prev.credentials?.accountId === result.credentials.accountId;
              return [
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
            },
          });
          if (claimRes.status === "claimed") {
            claimedToken = claimRes.claimToken;
            bindingPersisted = true;
          }
          return claimRes;
        },
        {
          // Finalize session strictly AFTER runner reconciliation confirms `started`, under the same lock.
          afterReconcile: async (claimRes, reconcileOutcome) => {
            if (claimRes.status !== "claimed") return;
            if (reconcileOutcome !== "started") {
              throw new Error("微信通道未能成功启动，请稍后重试绑定。");
            }
            enteredFinalize = true;
            const finalized = await completeWeixinQrSession(
              sessionId,
              accountId,
              claimRes.claimToken,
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
      if (claimedToken && !enteredFinalize) {
        await releaseWeixinQrSessionClaim(sessionId, accountId, claimedToken, repo).catch(
          () => undefined,
        );
      }
      throw transitionErr;
    }

    if (outcome.status === "forbidden") {
      return cinemaChannelForbiddenResponse();
    }

    if (outcome.status === "expired") {
      return NextResponse.json(
        { status: "expired", message: "二维码已过期，请点击重新生成" },
        { status: 200 },
      );
    }
    if (outcome.status === "already_completed") {
      return NextResponse.json({
        status: "confirmed",
        ownerUserIdMask: outcome.ownerUserIdMask ?? ownerUserIdMask,
        message: "微信影伴已完成绑定。",
      });
    }
    if (outcome.status === "in_progress") {
      return NextResponse.json({
        status: "scaned",
        message: "正在完成微信影伴绑定，请稍候…",
      });
    }

    return NextResponse.json({
      status: "confirmed",
      ownerUserIdMask,
      message: "微信影伴绑定成功！现在打开微信给影伴发一句「你好」即可开始对话。",
    });
  } catch {
    const error = enteredFinalize
      ? "微信通道已启动，但扫码会话状态未能安全完成，请刷新设置页确认绑定状态。"
      : bindingPersisted
        ? "微信绑定已保存，但通道未能成功启动，请刷新设置页确认绑定状态。"
        : "查询微信扫码状态失败，请稍后重试";
    return NextResponse.json({ error }, { status: 502 });
  }
}
