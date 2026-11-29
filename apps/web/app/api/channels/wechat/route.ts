import { connection, NextResponse, type NextRequest } from "next/server";
import { WeixinMuseBot } from "@media-track/workflow";
import { reloadChannel } from "../../../../lib/channel-supervisor";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  CHANNEL_WX_ALLOW_FROM_KEY,
  CHANNEL_WX_CONTEXT_TOKENS_KEY,
  CHANNEL_WX_CREDENTIALS_KEY,
  CHANNEL_WX_ENABLED_KEY,
  CHANNEL_WX_STATUS_KEY,
  CHANNEL_WX_SYNC_BUF_KEY,
  getWeixinConfig,
  maskSecretToken,
} from "../../../../lib/muse/channel-store";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { getCurrentAccountId, getWorkflowRepository } from "../../../../lib/workflow-runtime";

async function requireAuthedAccount(): Promise<string | NextResponse> {
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站不支持配置远程通道" }, { status: 403 });
  }
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }
  return accountId;
}

function buildPublicWeixinState(cfg: Awaited<ReturnType<typeof getWeixinConfig>>) {
  const ownerId = cfg.credentials?.ownerUserId ?? "";
  return {
    bound: cfg.credentials !== null,
    enabled: cfg.enabled,
    ownerUserIdMask: maskSecretToken(ownerId),
    botAccountMask: maskSecretToken(cfg.credentials?.accountId),
    hasContextToken: Boolean(ownerId && cfg.contextTokens[ownerId]?.token),
    allowFromCount: cfg.allowFrom.length,
    status: cfg.status,
  };
}

export async function GET() {
  await connection();
  const accountOrErr = await requireAuthedAccount();
  if (accountOrErr instanceof NextResponse) return accountOrErr;

  const repo = getWorkflowRepository();
  const cfg = await getWeixinConfig(repo, accountOrErr);
  return NextResponse.json(buildPublicWeixinState(cfg), {
    headers: { "Cache-Control": "no-store" },
  });
}

export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站请求已被拦截" }, { status: 403 });
  }
  const accountOrErr = await requireAuthedAccount();
  if (accountOrErr instanceof NextResponse) return accountOrErr;
  const accountId = accountOrErr;

  const body = (await request.json().catch(() => ({}))) as {
    action?: string;
    enabled?: boolean;
  };
  const repo = getWorkflowRepository();
  const current = await getWeixinConfig(repo, accountId);
  const action = body.action ?? "toggle";

  if (action === "toggle") {
    if (!current.credentials) {
      return NextResponse.json({ error: "请先扫码绑定微信影伴" }, { status: 400 });
    }
    const nextEnabled = Boolean(body.enabled);
    await repo.setAccountSetting(accountId, CHANNEL_WX_ENABLED_KEY, nextEnabled ? "1" : "0");
    await reloadChannel(accountId, "wechat");
    const updated = await getWeixinConfig(repo, accountId);
    return NextResponse.json({
      ok: true,
      message: nextEnabled ? "已开启微信影伴通道" : "已暂停微信影伴通道",
      state: buildPublicWeixinState(updated),
    });
  }

  if (action === "test") {
    if (!current.credentials) {
      return NextResponse.json({ error: "请先扫码绑定微信影伴" }, { status: 400 });
    }
    const ownerId = current.credentials.ownerUserId;
    const ctxToken = current.contextTokens[ownerId]?.token;
    if (!ctxToken) {
      return NextResponse.json(
        {
          error:
            "微信绑定已完成，但尚未建立会话上下文：请先在手机微信里给影伴发一句「你好」，之后即可双向对话并收发测试消息。",
        },
        { status: 400 },
      );
    }
    const bot = new WeixinMuseBot({
      credentials: current.credentials,
      getSyncBuf: async () => current.syncBuf,
      saveSyncBuf: async () => undefined,
      getAllowFrom: async () => current.allowFrom,
      getContextToken: async () => ctxToken,
      saveContextToken: async () => undefined,
      onUserTurn: async () => ({ text: "" }),
    });
    try {
      await bot.sendTestMessage();
      return NextResponse.json({ ok: true, message: "测试消息已发送至你的微信，请打开手机查收。" });
    } catch (err) {
      return NextResponse.json(
        { error: `发送测试消息失败：${err instanceof Error ? err.message : String(err)}` },
        { status: 502 },
      );
    }
  }

  return NextResponse.json({ error: "不支持的操作类型" }, { status: 400 });
}

export async function DELETE(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站请求已被拦截" }, { status: 403 });
  }
  const accountOrErr = await requireAuthedAccount();
  if (accountOrErr instanceof NextResponse) return accountOrErr;
  const accountId = accountOrErr;

  const repo = getWorkflowRepository();
  await Promise.all([
    repo.setAccountSetting(accountId, CHANNEL_WX_CREDENTIALS_KEY, ""),
    repo.setAccountSetting(accountId, CHANNEL_WX_ENABLED_KEY, "0"),
    repo.setAccountSetting(accountId, CHANNEL_WX_SYNC_BUF_KEY, ""),
    repo.setAccountSetting(accountId, CHANNEL_WX_CONTEXT_TOKENS_KEY, "{}"),
    repo.setAccountSetting(accountId, CHANNEL_WX_ALLOW_FROM_KEY, "[]"),
    repo.setAccountSetting(accountId, CHANNEL_WX_STATUS_KEY, JSON.stringify({ state: "stopped" })),
  ]);
  await reloadChannel(accountId, "wechat");

  return NextResponse.json({ ok: true, message: "已断开并清除微信影伴绑定" });
}
