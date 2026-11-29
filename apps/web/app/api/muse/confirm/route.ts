import { randomUUID } from "node:crypto";
import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  MuseActionInputSchema,
  executeMuseAction,
  type MuseActionExecutionResult,
  type MuseActionInput,
  type MuseActionType,
} from "../../../../lib/muse/execute-action";
import { MUSE_APPROVAL_TOOL_NAMES } from "../../../../lib/muse/muse-tools";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getWorkflowRepository,
} from "../../../../lib/workflow-runtime";

const MuseConfirmRequestSchema = z.object({
  toolCallId: z.string().trim().min(1).max(120),
  overrides: z
    .object({
      reason: z.string().max(240).optional(),
      storageId: z.string().max(120).optional(),
    })
    .optional(),
});

export type MuseConfirmActionInput = z.infer<typeof MuseConfirmRequestSchema>;

const TOOL_NAME_TO_ACTION: Record<string, MuseActionType> = {
  acquireMovie: "acquire_movie",
  acquireSeries: "acquire_series",
  replaceSource: "replace_source",
  fetchSubtitles: "fetch_subtitles",
};

interface StoredToolPart {
  type?: string;
  toolName?: string;
  toolCallId?: string;
  state?: string;
  input?: Record<string, unknown>;
  approval?: { id?: string; approved?: boolean; reason?: string };
  output?: unknown;
}

const inFlightConfirmClaims = new Set<string>();

/**
 * Hardened explicit confirmation endpoint:
 * - Enforces same-origin CSRF & JSON content-type.
 * - NEVER trusts client-submitted action arguments! Looks up the server-persisted
 *   `approval-requested` tool part bound to `(accountId, toolCallId)` in `muse_messages`,
 *   executes ONLY the immutable server-stored action arguments, and settles the part
 *   so it cannot be forged or replayed.
 */
export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "请求必须使用 JSON 格式" }, { status: 415 });
  }

  if (isDemoMode()) {
    return NextResponse.json(
      {
        ok: true,
        demo: true,
        message: "当前是演示模式，已模拟确认该操作；自部署后会立即连接你的网盘执行。",
      },
      { status: 200 },
    );
  }

  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }

  const rawBody = await request.json().catch(() => null);
  const parsed = MuseConfirmRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ error: "确认操作参数无效（缺少有效审批单号）" }, { status: 400 });
  }

  const { toolCallId, overrides } = parsed.data;
  const repo = getWorkflowRepository();
  if (!repo.listMuseMessages || !repo.appendMuseMessage) {
    return NextResponse.json({ error: "当前存储不支持审批确认" }, { status: 501 });
  }

  const claimKey = `${accountId}:${toolCallId}`;
  if (inFlightConfirmClaims.has(claimKey)) {
    return NextResponse.json({ error: "该审批正在执行中，请勿重复提交" }, { status: 409 });
  }

  inFlightConfirmClaims.add(claimKey);
  try {
    const recent = await repo.listMuseMessages(accountId, { limit: 60 });
    let matchedMsg: (typeof recent)[number] | null = null;
    let matchedParts: unknown[] = [];
    let matchedPartIdx = -1;
    let matchedToolName = "";

    for (let i = recent.length - 1; i >= 0; i -= 1) {
      const msg = recent[i]!;
      if (msg.role !== "assistant") continue;
      let parts: unknown[];
      try {
        const parsedJson = JSON.parse(msg.partsJson) as unknown;
        if (!Array.isArray(parsedJson)) continue;
        parts = parsedJson;
      } catch {
        continue;
      }
      const idx = parts.findIndex((rawPart) => {
        if (!rawPart || typeof rawPart !== "object") return false;
        const p = rawPart as StoredToolPart;
        const name = p.toolName ?? (typeof p.type === "string" ? p.type.replace(/^tool-/, "") : "");
        return MUSE_APPROVAL_TOOL_NAMES.has(name) && p.toolCallId === toolCallId;
      });
      if (idx >= 0) {
        const p = parts[idx] as StoredToolPart;
        matchedToolName = p.toolName ?? (typeof p.type === "string" ? p.type.replace(/^tool-/, "") : "");
        matchedMsg = msg;
        matchedParts = parts;
        matchedPartIdx = idx;
        break;
      }
    }

    if (!matchedMsg || matchedPartIdx < 0) {
      return NextResponse.json(
        { error: "未找到对应的待确认操作，可能已过期或不存在" },
        { status: 404 },
      );
    }

    const storedPart = matchedParts[matchedPartIdx] as StoredToolPart;
    if (storedPart.state !== "approval-requested") {
      return NextResponse.json(
        { error: "该确认操作已处理过，无法重复执行" },
        { status: 409 },
      );
    }

    const mappedAction = TOOL_NAME_TO_ACTION[matchedToolName];
    if (!mappedAction || !storedPart.input || typeof storedPart.input !== "object") {
      return NextResponse.json({ error: "审批单记录异常，无法执行" }, { status: 400 });
    }

    const rawActionInput: Record<string, unknown> = {
      ...storedPart.input,
      action: mappedAction,
    };
    if (overrides?.reason?.trim()) {
      rawActionInput.reason = overrides.reason.trim().slice(0, 240);
    }
    if (overrides?.storageId !== undefined) {
      const trimmedDrive = overrides.storageId.trim().slice(0, 120);
      if (trimmedDrive) {
        rawActionInput.storageId = trimmedDrive;
      } else {
        delete rawActionInput.storageId;
      }
    }

    const validatedAction = MuseActionInputSchema.safeParse(rawActionInput);
    if (!validatedAction.success) {
      return NextResponse.json({ error: "审批单参数校验未通过" }, { status: 400 });
    }
    const actionInput: MuseActionInput = validatedAction.data;

    // Cross-worker atomic CAS claim in shared storage BEFORE mutating `muse_messages` or executing.
    // Supports lease expiry on crashed `claiming:<uuid>:<ts>` markers so an uncompleted crash
    // cannot wedge the approval forever, while active/settled claims return 409 immediately.
    const durableClaimKey = `muse:approval_claim:${toolCallId}`;
    const nowMs = Date.now();
    const claimToken = `claiming:${randomUUID()}:${nowMs}`;
    const currentClaim = await repo.getAccountSetting(accountId, durableClaimKey);
    const CLAIM_LEASE_MS = 3 * 60 * 1000;
    let claimActive = false;
    if (currentClaim && currentClaim !== "") {
      if (currentClaim === "settled") {
        claimActive = true;
      } else {
        const leaseMatch = /^claiming:[^:]+:(\d+)$/.exec(currentClaim);
        const claimedAt = leaseMatch ? Number(leaseMatch[1]) : NaN;
        claimActive = !Number.isFinite(claimedAt) || nowMs - claimedAt < CLAIM_LEASE_MS;
      }
    }
    if (claimActive) {
      return NextResponse.json(
        { error: "该确认操作正在执行或已处理完成，请勿重复提交" },
        { status: 409 },
      );
    }
    const wonClaim = await repo.compareAndSetAccountSetting(
      accountId,
      durableClaimKey,
      currentClaim,
      claimToken,
    );
    if (!wonClaim) {
      return NextResponse.json(
        { error: "该确认操作已被其他请求认领，请勿重复提交" },
        { status: 409 },
      );
    }

    const releaseClaimOnly = async () => {
      await repo
        .compareAndSetAccountSetting(accountId, durableClaimKey, claimToken, "")
        .catch(() => undefined);
    };

    // Do NOT write an intermediate `approval-responded` row before execution: the durable CAS
    // claim above already serializes cross-worker requests, so if this worker crashes mid-flight,
    // `muse_messages` stays cleanly `approval-requested` and recovers automatically once the lease expires.
    let result: MuseActionExecutionResult;
    let executionSucceeded = false;
    try {
      const scope = await getActiveWorkspaceScope(actionInput.storageId);
      result = await executeMuseAction({
        input: actionInput,
        accountId,
        scope,
        toolCallId,
      });

      if (!result.ok) {
        // Retryable/fixable failure (e.g. invalid storage, missing subtitle token): release
        // our claim without touching `muse_messages` so the user can fix the issue and confirm again.
        await releaseClaimOnly();
      } else {
        executionSucceeded = true;
        // Mark durable claim permanently settled FIRST — even if the UI history write below
        // fails transiently, the approval can NEVER be reopened or re-executed!
        await repo
          .compareAndSetAccountSetting(accountId, durableClaimKey, claimToken, "settled")
          .catch(() => undefined);

        // Re-read the latest message row so we only patch THIS toolCallId part without
        // clobbering sibling tool parts updated concurrently in the same message.
        const latestRows = await repo.listMuseMessages(accountId, { limit: 60 });
        const latestMsg = latestRows.find((m) => m.id === matchedMsg!.id) ?? matchedMsg;
        let latestParts: unknown[] = [...matchedParts];
        try {
          const parsedLatest = JSON.parse(latestMsg.partsJson) as unknown;
          if (Array.isArray(parsedLatest)) latestParts = parsedLatest;
        } catch {
          // keep matchedParts fallback
        }
        const targetIdx = latestParts.findIndex((rawPart) => {
          if (!rawPart || typeof rawPart !== "object") return false;
          return (rawPart as StoredToolPart).toolCallId === toolCallId;
        });
        const patchIdx = targetIdx >= 0 ? targetIdx : matchedPartIdx;
        const basePart = (latestParts[patchIdx] as StoredToolPart | undefined) ?? storedPart;
        latestParts[patchIdx] = {
          ...basePart,
          state: "output-available",
          approval: {
            id: basePart.approval?.id ?? toolCallId,
            approved: true,
          },
          output: {
            ok: result.ok,
            status: result.status,
            message: result.message,
            ...(result.landedCount !== undefined ? { landedCount: result.landedCount } : {}),
          },
        };
        await repo
          .appendMuseMessage({
            ...latestMsg,
            partsJson: JSON.stringify(latestParts),
          })
          .catch((persistErr) => {
            // Side effect already succeeded & claim is settled; log warning instead of reopening!
            console.warn(
              "[muse/confirm] Action succeeded but failed to persist settled message part:",
              persistErr instanceof Error ? persistErr.message : String(persistErr),
            );
          });
      }
    } catch (err) {
      if (!executionSucceeded) {
        await releaseClaimOnly();
      }
      return NextResponse.json(
        {
          ok: false,
          error:
            err instanceof Error && err.message.trim()
              ? `执行操作时发生异常：${err.message.slice(0, 200)}`
              : "执行操作时发生暂时异常，请稍后重试",
        },
        { status: 500 },
      );
    }

    if (!result.ok && result.httpStatus >= 400) {
      return NextResponse.json(
        { ok: false, status: result.status, error: result.message, message: result.message },
        { status: result.httpStatus },
      );
    }

    return NextResponse.json(
      {
        ok: result.ok,
        status: result.status,
        message: result.message,
        ...(result.landedCount !== undefined ? { landedCount: result.landedCount } : {}),
        ...(result.deduplicated ? { deduplicated: true } : {}),
      },
      { status: result.httpStatus },
    );
  } finally {
    inFlightConfirmClaims.delete(claimKey);
  }
}
