import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { WeixinMuseBot } from "@media-track/workflow";
import { withAccountChannelTransition } from "../../../../lib/channel-supervisor";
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
} from "../../../../lib/cue/channel-store";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { canManageCinema } from "../../../../lib/sync/access";
import { getCurrentAccountId, getWorkflowRepository } from "../../../../lib/workflow-runtime";
import { cinemaChannelForbiddenResponse, requireCinemaChannelHost } from "../cinema-access";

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
  const forbidden = await requireCinemaChannelHost(accountOrErr, repo);
  if (forbidden) return forbidden;

  const cfg = await getWeixinConfig(repo, accountOrErr);
  return NextResponse.json(buildPublicWeixinState(cfg), {
    headers: { "Cache-Control": "no-store" },
  });
}

const WeixinActionBodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("toggle"),
    enabled: z.boolean(),
  }),
  z.object({
    action: z.literal("test"),
  }),
]);

export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站请求已被拦截" }, { status: 403 });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "请求必须使用 JSON 格式" }, { status: 415 });
  }
  const accountOrErr = await requireAuthedAccount();
  if (accountOrErr instanceof NextResponse) return accountOrErr;
  const accountId = accountOrErr;

  const repo = getWorkflowRepository();
  const forbidden = await requireCinemaChannelHost(accountId, repo);
  if (forbidden) return forbidden;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: "请求数据格式无效" }, { status: 400 });
  }
  const parsed = WeixinActionBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ error: "操作参数无效" }, { status: 400 });
  }
  const body = parsed.data;
  const current = await getWeixinConfig(repo, accountId);

  if (body.action === "toggle") {
    const toggleOutcome = await withAccountChannelTransition(accountId, "wechat", async () => {
      if (!(await canManageCinema(accountId, repo))) {
        return { forbidden: true as const };
      }
      const latest = await getWeixinConfig(repo, accountId);
      if (!latest.credentials) {
        return { error: "请先扫码绑定微信影伴" as const };
      }
      await repo.setAccountSetting(accountId, CHANNEL_WX_ENABLED_KEY, body.enabled ? "1" : "0");
      return { ok: true as const };
    });
    if ("forbidden" in toggleOutcome) {
      return cinemaChannelForbiddenResponse();
    }
    if ("error" in toggleOutcome) {
      return NextResponse.json({ error: toggleOutcome.error }, { status: 400 });
    }
    const updated = await getWeixinConfig(repo, accountId);
    return NextResponse.json({
      ok: true,
      message: body.enabled ? "已开启微信影伴通道" : "已暂停微信影伴通道",
      state: buildPublicWeixinState(updated),
    });
  }

  // body.action === "test"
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

export async function DELETE(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站请求已被拦截" }, { status: 403 });
  }
  const accountOrErr = await requireAuthedAccount();
  if (accountOrErr instanceof NextResponse) return accountOrErr;
  const accountId = accountOrErr;

  const repo = getWorkflowRepository();
  const forbidden = await requireCinemaChannelHost(accountId, repo);
  if (forbidden) return forbidden;

  if (!repo.setAccountSettingsBatch) {
    return NextResponse.json(
      { error: "当前存储不支持原子解绑微信通道配置，请升级存储后端" },
      { status: 501 },
    );
  }
  const clearEntries: Array<{ key: string; value: string }> = [
    { key: CHANNEL_WX_CREDENTIALS_KEY, value: "" },
    { key: CHANNEL_WX_ENABLED_KEY, value: "0" },
    { key: CHANNEL_WX_SYNC_BUF_KEY, value: "" },
    { key: CHANNEL_WX_CONTEXT_TOKENS_KEY, value: "{}" },
    { key: CHANNEL_WX_ALLOW_FROM_KEY, value: "[]" },
    { key: CHANNEL_WX_STATUS_KEY, value: JSON.stringify({ state: "stopped" }) },
  ];
  // Strictly serialized with bind/toggle transitions: stops active poller BEFORE clearing
  // persisted settings atomically and reconciles runner state afterwards.
  const deleteOutcome = await withAccountChannelTransition(accountId, "wechat", async () => {
    if (!(await canManageCinema(accountId, repo))) {
      return { forbidden: true as const };
    }
    await repo.setAccountSettingsBatch!(accountId, clearEntries);
    return { ok: true as const };
  });
  if ("forbidden" in deleteOutcome) {
    return cinemaChannelForbiddenResponse();
  }

  return NextResponse.json({ ok: true, message: "已断开并清除微信影伴绑定" });
}
