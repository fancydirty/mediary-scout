import { connection, NextResponse, type NextRequest } from "next/server";
import { TelegramMuseBot } from "@media-track/workflow";
import { reloadChannel } from "../../../../lib/channel-supervisor";
import { isDemoMode } from "../../../../lib/demo-mode";
import { resolveSafeTelegramApiRoot, sameLlmOrigin } from "../../../../lib/llm-endpoint-guard";
import { parseTelegramBotTokenInput } from "../../../../lib/telegram-token";
import {
  CHANNEL_TG_ALLOW_FROM_KEY,
  CHANNEL_TG_API_ROOT_KEY,
  CHANNEL_TG_BOT_TOKEN_KEY,
  CHANNEL_TG_ENABLED_KEY,
  CHANNEL_TG_PAIRING_PENDING_KEY,
  CHANNEL_TG_STATUS_KEY,
  approveTelegramPairingCode,
  getTelegramConfig,
  maskSecretToken,
  rejectTelegramPairingCode,
  removeTelegramAllowedUser,
  setTelegramStatus,
} from "../../../../lib/cue/channel-store";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { getCurrentAccountId, getWorkflowRepository } from "../../../../lib/workflow-runtime";
import { requireCinemaChannelHost } from "../cinema-access";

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

function buildPublicTelegramState(cfg: Awaited<ReturnType<typeof getTelegramConfig>>) {
  return {
    configured: cfg.token.length > 0,
    enabled: cfg.enabled,
    tokenMask: maskSecretToken(cfg.token),
    apiRoot: cfg.apiRoot,
    allowFrom: cfg.allowFrom,
    pendingPairings: cfg.pendingPairings,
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

  const cfg = await getTelegramConfig(repo, accountOrErr);
  return NextResponse.json(buildPublicTelegramState(cfg), {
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

  const repo = getWorkflowRepository();
  const forbidden = await requireCinemaChannelHost(accountId, repo);
  if (forbidden) return forbidden;

  const body = (await request.json().catch(() => ({}))) as {
    action?: string;
    token?: string;
    apiRoot?: string;
    enabled?: boolean;
    code?: string;
    userId?: string;
  };

  const current = await getTelegramConfig(repo, accountId);
  const action = body.action ?? "save";

  if (action === "save") {
    const rawSubmittedToken = typeof body.token === "string" ? body.token.trim() : "";
    const parsedToken = parseTelegramBotTokenInput(rawSubmittedToken);
    if (parsedToken.error) {
      return NextResponse.json({ error: parsedToken.error }, { status: 400 });
    }
    const submittedToken = parsedToken.token ?? "";
    const effectiveToken = submittedToken || current.token;
    if (!effectiveToken) {
      return NextResponse.json({ error: "请先填写从 @BotFather 获取的 Bot Token" }, { status: 400 });
    }

    const rawRoot = (body.apiRoot ?? "").trim();
    const safeRoot = await resolveSafeTelegramApiRoot(rawRoot);
    if (!safeRoot.ok) {
      return NextResponse.json({ error: safeRoot.error }, { status: 400 });
    }
    const normalizedApiRoot = safeRoot.apiRoot ?? "";

    // Never forward a previously saved Bot Token to a brand-new custom apiRoot host without explicit re-entry!
    const prevRootForOrigin = current.apiRoot || "https://api.telegram.org";
    const nextRootForOrigin = normalizedApiRoot || "https://api.telegram.org";
    const originChanged = !sameLlmOrigin(prevRootForOrigin, nextRootForOrigin);
    if (!submittedToken && current.token && originChanged) {
      return NextResponse.json(
        { error: "更换自定义反代地址时，为防止旧 Bot Token 发往新主机，请重新粘贴 Bot Token 后保存。" },
        { status: 400 },
      );
    }

    // Validate bot token connectivity via getMe() before activating
    const probeBot = new TelegramMuseBot({
      token: effectiveToken,
      apiRoot: safeRoot.apiRoot,
      ...(safeRoot.fetchImpl ? { fetchImpl: safeRoot.fetchImpl } : {}),
      getAllowFrom: async () => [],
      getPendingPairings: async () => [],
      savePendingPairings: async () => undefined,
      onUserTurn: async () => ({ text: "" }),
      onConfirmAction: async () => ({ ok: false, message: "" }),
      onQueueCommand: async () => "",
      onCancelPending: async () => "",
    });
    const verified = await probeBot.validateBotToken();
    if (!verified.ok) {
      return NextResponse.json({ error: verified.error }, { status: 400 });
    }

    const postProbeForbidden = await requireCinemaChannelHost(accountId, repo);
    if (postProbeForbidden) return postProbeForbidden;

    const nextEnabled = body.enabled !== undefined ? Boolean(body.enabled) : true;
    const updates = [
      { key: CHANNEL_TG_API_ROOT_KEY, value: normalizedApiRoot },
      { key: CHANNEL_TG_BOT_TOKEN_KEY, value: effectiveToken },
      { key: CHANNEL_TG_ENABLED_KEY, value: nextEnabled ? "1" : "0" },
    ];
    if (repo.setAccountSettingsBatch) {
      await repo.setAccountSettingsBatch(accountId, updates);
    } else {
      // Sequential fallback: if apiRoot origin changed, wipe the old token FIRST, then write
      // apiRoot before botToken so a concurrent reader can never pair the old token with the new root.
      if (originChanged) {
        await repo.setAccountSetting(accountId, CHANNEL_TG_BOT_TOKEN_KEY, "");
      }
      await repo.setAccountSetting(accountId, CHANNEL_TG_API_ROOT_KEY, normalizedApiRoot);
      await repo.setAccountSetting(accountId, CHANNEL_TG_BOT_TOKEN_KEY, effectiveToken);
      await repo.setAccountSetting(accountId, CHANNEL_TG_ENABLED_KEY, nextEnabled ? "1" : "0");
    }
    await setTelegramStatus(repo, accountId, {
      state: nextEnabled ? "running" : "stopped",
      botUsername: verified.username,
      lastPollAt: new Date().toISOString(),
    });

    await reloadChannel(accountId, "telegram");
    const updated = await getTelegramConfig(repo, accountId);
    return NextResponse.json({
      ok: true,
      message: verified.username
        ? `已连接 Telegram 机器人 @${verified.username}。请先给它发一句任意消息获取配对码，再在下方点击批准绑定。`
        : "Telegram 机器人已保存并启动。",
      state: buildPublicTelegramState(updated),
    });
  }

  if (action === "toggle") {
    if (!current.token) {
      return NextResponse.json({ error: "请先保存 Bot Token" }, { status: 400 });
    }
    const nextEnabled = Boolean(body.enabled);
    await repo.setAccountSetting(accountId, CHANNEL_TG_ENABLED_KEY, nextEnabled ? "1" : "0");
    await reloadChannel(accountId, "telegram");
    const updated = await getTelegramConfig(repo, accountId);
    return NextResponse.json({
      ok: true,
      message: nextEnabled ? "已开启 Telegram 影伴通道" : "已暂停 Telegram 影伴通道",
      state: buildPublicTelegramState(updated),
    });
  }

  if (action === "approve_pairing") {
    const res = await approveTelegramPairingCode(repo, accountId, body.code ?? "");
    if (!res.ok) {
      return NextResponse.json({ error: res.error }, { status: 400 });
    }
    // Best-effort welcome push to the newly approved user
    if (current.token) {
      const safeRoot = await resolveSafeTelegramApiRoot(current.apiRoot);
      if (safeRoot.ok) {
        const notifier = new TelegramMuseBot({
          token: current.token,
          apiRoot: safeRoot.apiRoot,
          ...(safeRoot.fetchImpl ? { fetchImpl: safeRoot.fetchImpl } : {}),
          getAllowFrom: async () => [res.userId],
          getPendingPairings: async () => [],
          savePendingPairings: async () => undefined,
          onUserTurn: async () => ({ text: "" }),
          onConfirmAction: async () => ({ ok: false, message: "" }),
          onQueueCommand: async () => "",
          onCancelPending: async () => "",
        });
        await notifier
          .sendTestMessage(res.userId, "✅ 主人配对已通过！你现在可以直接在这里找影伴荐片、追更、补字幕或一键审批入库。")
          .catch(() => undefined);
      }
    }
    const updated = await getTelegramConfig(repo, accountId);
    return NextResponse.json({
      ok: true,
      message: `已批准用户 ${res.userId}，可以开始在 Telegram 对话。`,
      state: buildPublicTelegramState(updated),
    });
  }

  if (action === "reject_pairing") {
    await rejectTelegramPairingCode(repo, accountId, body.code ?? "");
    const updated = await getTelegramConfig(repo, accountId);
    return NextResponse.json({
      ok: true,
      message: "已拒绝该配对申请",
      state: buildPublicTelegramState(updated),
    });
  }

  if (action === "remove_allowed") {
    const uid = (body.userId ?? "").trim();
    if (!uid) return NextResponse.json({ error: "缺少用户 ID" }, { status: 400 });
    await removeTelegramAllowedUser(repo, accountId, uid);
    const updated = await getTelegramConfig(repo, accountId);
    return NextResponse.json({
      ok: true,
      message: `已移除授权用户 ${uid}`,
      state: buildPublicTelegramState(updated),
    });
  }

  if (action === "test") {
    if (!current.token) {
      return NextResponse.json({ error: "尚未配置 Bot Token" }, { status: 400 });
    }
    const requestedUid = (body.userId ?? "").trim();
    if (requestedUid && !current.allowFrom.includes(requestedUid)) {
      return NextResponse.json({ error: "只能向已授权的主人 Telegram 账号发送测试消息" }, { status: 400 });
    }
    const safeRoot = await resolveSafeTelegramApiRoot(current.apiRoot);
    if (!safeRoot.ok) {
      return NextResponse.json({ error: safeRoot.error }, { status: 400 });
    }
    const targetUserId = requestedUid || current.allowFrom[0] || "";
    const bot = new TelegramMuseBot({
      token: current.token,
      apiRoot: safeRoot.apiRoot,
      ...(safeRoot.fetchImpl ? { fetchImpl: safeRoot.fetchImpl } : {}),
      getAllowFrom: async () => current.allowFrom,
      getPendingPairings: async () => [],
      savePendingPairings: async () => undefined,
      onUserTurn: async () => ({ text: "" }),
      onConfirmAction: async () => ({ ok: false, message: "" }),
      onQueueCommand: async () => "",
      onCancelPending: async () => "",
    });
    if (!targetUserId) {
      const check = await bot.validateBotToken();
      if (!check.ok) return NextResponse.json({ error: check.error }, { status: 400 });
      return NextResponse.json({
        ok: true,
        message: `机器人 @${check.username} 连接正常，但尚未有已配对的主人账号。请先在 Telegram 给它发一条消息，再点下方「批准绑定」。`,
      });
    }
    try {
      await bot.sendTestMessage(targetUserId);
      return NextResponse.json({ ok: true, message: `测试消息已发送至 Telegram 用户 ${targetUserId}` });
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
  const forbidden = await requireCinemaChannelHost(accountId, repo);
  if (forbidden) return forbidden;

  await Promise.all([
    repo.setAccountSetting(accountId, CHANNEL_TG_BOT_TOKEN_KEY, ""),
    repo.setAccountSetting(accountId, CHANNEL_TG_API_ROOT_KEY, ""),
    repo.setAccountSetting(accountId, CHANNEL_TG_ENABLED_KEY, "0"),
    repo.setAccountSetting(accountId, CHANNEL_TG_ALLOW_FROM_KEY, "[]"),
    repo.setAccountSetting(accountId, CHANNEL_TG_PAIRING_PENDING_KEY, "[]"),
    repo.setAccountSetting(accountId, CHANNEL_TG_STATUS_KEY, JSON.stringify({ state: "stopped" })),
  ]);
  await reloadChannel(accountId, "telegram");

  return NextResponse.json({ ok: true, message: "已断开并清除 Telegram 影伴配置" });
}
