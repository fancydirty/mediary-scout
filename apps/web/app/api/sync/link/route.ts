import { connection, NextResponse, type NextRequest } from "next/server";
import QRCode from "qrcode";
import { z } from "zod";
import { shouldOfferCinemaSetup } from "../../../../lib/cinema-start";
import { isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import { isDemoMode } from "../../../../lib/demo-mode";
import { getWorkflowRepository, requireAuthenticatedAccountId } from "../../../../lib/workflow-runtime";
import { createCinemaLink } from "../../../../lib/sync/cinema-link";
import { cinemaLinkServer, collectCinemaLink, pairMediarySync } from "../../../../lib/sync";
import { formatMasterSyncKey } from "@media-track/workflow/sync";
import { syncHttpStatus } from "../mutation";

const inputSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("start") }),
  z.object({ operation: z.literal("poll"), id: z.string().regex(/^[a-f0-9]{64}$/), deviceLabel: z.string().trim().max(80) }),
  z.object({ operation: z.literal("cancel"), id: z.string().regex(/^[a-f0-9]{64}$/) }),
]);
type Pending = Awaited<ReturnType<typeof createCinemaLink>>;
const pending = new Map<string, Pending>();
const json = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: NextRequest) {
  await connection();
  if (isDemoMode() || !isSameOriginMutation(request)) return json({ error: "无法连接影院。" }, 403);
  const accountId = await requireAuthenticatedAccountId().catch(() => null);
  if (!accountId) return json({ error: "请先登录。" }, 401);
  const parsed = inputSchema.safeParse(await readBoundedBodyBytes(request, 1024)
    .then(bytes => JSON.parse(new TextDecoder().decode(bytes))).catch(() => null));
  if (!parsed.success) return json({ error: "连接请求无效。" }, 400);
  const input = parsed.data;
  try {
    if (input.operation === "start") {
      if (!await shouldOfferCinemaSetup(getWorkflowRepository(), accountId)) return json({ error: "本机已有数据，请改用邀请码。" }, 409);
      const link = await createCinemaLink(cinemaLinkServer());
      pending.set(accountId, link);
      const timeout = setTimeout(() => { if (pending.get(accountId) === link) pending.delete(accountId); }, link.expiresAt - Date.now());
      timeout.unref?.();
      const qr = await QRCode.toDataURL(link.qr, { margin: 2, width: 320 });
      return json({ id: link.id, expiresAt: link.expiresAt, code: link.code, qr });
    }
    const link = pending.get(accountId);
    if (!link || link.id !== input.id || link.expiresAt <= Date.now()) return json({ error: "二维码已失效，请刷新。" }, 410);
    if (input.operation === "cancel") { pending.delete(accountId); return json({ cancelled: true }); }
    const sealed = await collectCinemaLink(link.id);
    if (!sealed) return json({ waiting: true });
    if (pending.get(accountId) !== link) return json({ error: "已取消连接。" }, 410);
    pending.delete(accountId);
    const master = link.open(sealed);
    try {
      const result = await pairMediarySync({ accountId, keyOrUri: formatMasterSyncKey(master), deviceLabel: input.deviceLabel });
      return result.ok ? json(result) : json({ error: result.message }, syncHttpStatus(result));
    } finally { master.fill(0); }
  } catch { return json({ error: "扫码连接未完成，请刷新二维码或改用邀请码。" }, 502); }
}
