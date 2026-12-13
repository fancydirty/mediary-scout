import { NextResponse } from "next/server";
import type { WorkflowRepository } from "@media-track/workflow";
import { canManageCinema } from "../../../lib/sync/access";

export const CINEMA_HOST_ONLY_CHANNEL_ERROR =
  "只有独立设备或正式影院主机可以配置和运行 Telegram 与微信影伴通道，当前设备暂不可用。";

export function cinemaChannelForbiddenResponse(): NextResponse {
  return NextResponse.json(
    { error: CINEMA_HOST_ONLY_CHANNEL_ERROR },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}

export async function requireCinemaChannelHost(
  accountId: string,
  repo: WorkflowRepository,
): Promise<NextResponse | null> {
  const allowed = await canManageCinema(accountId, repo);
  if (!allowed) {
    return cinemaChannelForbiddenResponse();
  }
  return null;
}
