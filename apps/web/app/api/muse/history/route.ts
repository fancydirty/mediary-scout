import { connection, NextResponse } from "next/server";
import type { UIMessage } from "ai";
import { FREE_LLM_PRESET, isFreeLlmPreset } from "@media-track/workflow";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  ensureDemoSeeded,
  getAccountScopedSettings,
  getCurrentAccountId,
  getWorkflowRepository,
  notificationWindowSince,
  resolveAgentModelConfig,
} from "../../../../lib/workflow-runtime";

export interface MuseRecapItem {
  id: string;
  title: string;
  subtitle: string;
  posterPath: string | null;
  tmdbId: number | null;
  createdAt: string;
}

export interface MuseHistoryResponse {
  messages: Array<UIMessage & { createdAt?: string; channel?: string }>;
  recaps: MuseRecapItem[];
  modelLabel: string;
  isDemo: boolean;
}

export async function GET() {
  await connection();
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();
  const demo = isDemoMode();

  const records =
    accountId && accountId !== "acct_unauthenticated" && repo.listMuseMessages
      ? await repo.listMuseMessages(accountId, { limit: 60 })
      : [];

  const messages: Array<UIMessage & { createdAt?: string; channel?: string }> = records.map((rec) => {
    let parts: UIMessage["parts"] = [];
    try {
      const parsed = JSON.parse(rec.partsJson);
      if (Array.isArray(parsed)) parts = parsed as UIMessage["parts"];
    } catch {
      parts = [{ type: "text", text: rec.partsJson }];
    }
    return {
      id: rec.id,
      role: rec.role,
      parts,
      createdAt: rec.createdAt,
      channel: rec.channel,
    };
  });

  const notifications =
    accountId && accountId !== "acct_unauthenticated"
      ? await repo.listNotifications({
          limit: 12,
          accountId,
          since: notificationWindowSince(),
        })
      : [];

  const recaps: MuseRecapItem[] = notifications
    .filter((n) => n.kind !== "already_current" && n.report !== undefined)
    .slice(0, 3)
    .map((n) => {
      const report = n.report!;
      return {
        id: n.id,
        title: report.titleName,
        subtitle: [report.seasonLabel, report.lines[0] || "已处理完毕"].filter(Boolean).join(" · "),
        posterPath: report.posterPath ?? null,
        tmdbId: report.tmdbId ?? null,
        createdAt: n.createdAt,
      };
    });

  let modelLabel = "演示模式";
  if (!demo && accountId && accountId !== "acct_unauthenticated") {
    const settings = getAccountScopedSettings(accountId);
    const resolved = await resolveAgentModelConfig(settings);
    if (resolved.source === "free-preset" || isFreeLlmPreset(resolved)) {
      modelLabel = `内置免费体验（${FREE_LLM_PRESET.modelId.split("/").pop() ?? "免费模型"}）`;
    } else if (resolved.modelId) {
      modelLabel = resolved.modelId;
    } else {
      modelLabel = "未配置模型";
    }
  }

  return NextResponse.json<MuseHistoryResponse>({
    messages,
    recaps,
    modelLabel,
    isDemo: demo,
  });
}

export async function DELETE() {
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403 });
  }
  const repo = getWorkflowRepository();
  const accountId = await getCurrentAccountId();
  if (accountId && accountId !== "acct_unauthenticated" && repo.clearMuseMessages) {
    await repo.clearMuseMessages(accountId);
  }
  return NextResponse.json({ ok: true });
}
