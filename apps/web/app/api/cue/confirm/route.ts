import { randomUUID } from "node:crypto";
import { MUSE_THREAD_EPOCH_SETTING_KEY } from "@media-track/workflow";
import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  MuseActionInputSchema,
  executeMuseAction,
  type MuseActionExecutionResult,
  type MuseActionInput,
  type MuseActionType,
} from "../../../../lib/cue/execute-action";
import { CUE_APPROVAL_TOOL_NAMES as MUSE_APPROVAL_TOOL_NAMES } from "../../../../lib/cue/cue-tools";
import { cueClaimId, cueIntentKey, validCueApproval } from "../../../../lib/cue/approval-intent";
import { managedFor, mediaSignal } from "../../../../lib/sync/v2-access";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { allowsTailnetMedia } from "../../../../lib/tailnet-media";
import {
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getSessionSecret,
  getWorkflowRepository,
  isRemoteRequest,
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

interface DurableSettledRecord {
  state: "settled";
  result: {
    ok: true;
    status: string;
    message: string;
    landedCount?: number;
  };
}

type DurableTerminalState =
  | { kind: "settled"; record?: DurableSettledRecord }
  | { kind: "aborted_uncertain" };

function parseTerminalClaim(raw: string | null): DurableTerminalState | null {
  if (!raw) return null;
  if (raw === "settled") return { kind: "settled" };
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as { state?: string; result?: DurableSettledRecord["result"] };
      if (parsed.state === "settled" && parsed.result && parsed.result.ok === true) {
        return { kind: "settled", record: parsed as DurableSettledRecord };
      }
      if (parsed.state === "aborted_uncertain") {
        return { kind: "aborted_uncertain" };
      }
    } catch {
      return null;
    }
  }
  return null;
}

const inFlightConfirmClaims = new Set<string>();
const CLAIM_LEASE_MS = 3 * 60 * 1000;
const LEASE_RENEW_INTERVAL_MS = 45 * 1000;
const ACTION_EXECUTION_BUDGET_MS = 90 * 1000;

/**
 * Hardened explicit confirmation endpoint:
 * - Enforces same-origin CSRF & JSON content-type.
 * - NEVER trusts client-submitted action arguments! Looks up the server-persisted
 *   `approval-requested` tool part bound to `(accountId, toolCallId)` via exact ID lookup
 *   (no newest-N truncation), executes ONLY immutable server-stored arguments, and settles
 *   the part via repository CAS so it cannot be forged, replayed, or clobbered.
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
  if (
    !repo.findMuseMessageByToolCallId ||
    !repo.getMuseMessageById ||
    !repo.compareAndUpdateMuseMessageParts
  ) {
    return NextResponse.json({ error: "当前存储不支持审批确认" }, { status: 501 });
  }

  const claimKey = `${accountId}:${toolCallId}`;
  if (inFlightConfirmClaims.has(claimKey)) {
    return NextResponse.json({ error: "该审批正在执行中，请勿重复提交" }, { status: 409 });
  }

  inFlightConfirmClaims.add(claimKey);
  try {
    // Exact repository lookup with NO newest-N cap so older approvals are always reachable!
    const matchedMsg = await repo.findMuseMessageByToolCallId(accountId, toolCallId);
    let matchedParts: unknown[] = [];
    let matchedPartIdx = -1;
    let matchedToolName = "";

    if (matchedMsg) {
      try {
        const parsedJson = JSON.parse(matchedMsg.partsJson) as unknown;
        if (Array.isArray(parsedJson)) {
          matchedParts = parsedJson;
          matchedPartIdx = matchedParts.findIndex((rawPart) => {
            if (!rawPart || typeof rawPart !== "object") return false;
            const p = rawPart as StoredToolPart;
            const name = p.toolName ?? (typeof p.type === "string" ? p.type.replace(/^tool-/, "") : "");
            return MUSE_APPROVAL_TOOL_NAMES.has(name) && p.toolCallId === toolCallId;
          });
          if (matchedPartIdx >= 0) {
            const p = matchedParts[matchedPartIdx] as StoredToolPart;
            matchedToolName =
              p.toolName ?? (typeof p.type === "string" ? p.type.replace(/^tool-/, "") : "");
          }
        }
      } catch {
        matchedPartIdx = -1;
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

    let claimId = toolCallId;
    const approvalId = storedPart.approval?.id;
    const bound = approvalId?.startsWith("cue1.");
    const epoch = await repo.getAccountSetting(accountId, MUSE_THREAD_EPOCH_SETTING_KEY);
    const executionSignal = mediaSignal(repo, request.signal);
    if (bound && approvalId) {
      const recent = await repo.listMuseMessages?.(accountId, { limit: 2 });
      const user = recent?.at(-2);
      const turn = { scope: await getActiveWorkspaceScope(), partition: managedFor(repo)?.mediaScope ?? "standalone",
        epoch, side: false, userTurnId: user?.id ?? "" };
      const key = cueIntentKey(turn, mappedAction, storedPart.input);
      if (user?.role !== "user" || recent?.at(-1)?.id !== matchedMsg.id ||
          !validCueApproval(approvalId, await getSessionSecret(), key, toolCallId, storedPart.input)) {
        return NextResponse.json({ error: "这张确认卡已过期或不属于当前对话，请重新发起。" }, { status: 409 });
      }
      claimId = cueClaimId(key);
    }
    const rawActionInput: Record<string, unknown> = {
      ...storedPart.input,
      action: mappedAction,
      ...(mappedAction === "acquire_movie" && { mediaType: "movie" }),
    };
    if ((!bound || mappedAction === "replace_source") && overrides?.reason?.trim()) {
      rawActionInput.reason = overrides.reason.trim().slice(0, 240);
    }
    if (!bound && overrides?.storageId?.trim() === "") delete rawActionInput.storageId;

    const validatedAction = MuseActionInputSchema.safeParse(rawActionInput);
    if (!validatedAction.success) {
      return NextResponse.json({ error: "审批单参数校验未通过" }, { status: 400 });
    }
    const actionInput: MuseActionInput = validatedAction.data;

    // Cross-worker atomic CAS claim in shared storage BEFORE executing.
    const durableClaimKey = `muse:approval_claim:${claimId}`;
    const nowMs = Date.now();
    const claimToken = `claiming:${randomUUID()}:${nowMs}`;
    const currentClaim = await repo.getAccountSetting(accountId, durableClaimKey);
    const terminal = parseTerminalClaim(currentClaim);
    if (terminal?.kind === "aborted_uncertain") {
      return NextResponse.json(
        {
          error:
            "该审批上次在执行途中因租约或超时中断且结果不确定，已锁定防止重复执行，请刷新页面核对片库与队列。",
        },
        { status: 409 },
      );
    }
    let claimActive = terminal !== null;
    if (!claimActive && currentClaim && currentClaim !== "") {
      const leaseMatch = /^claiming:[^:]+:(\d+)$/.exec(currentClaim);
      const claimedAt = leaseMatch ? Number(leaseMatch[1]) : NaN;
      claimActive = !Number.isFinite(claimedAt) || nowMs - claimedAt < CLAIM_LEASE_MS;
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

    // Fail-closed ownership maintenance:
    // - Renew lease every 45s (135s ahead of the 180s expiry). If renewal fails or throws,
    //   immediately abort `executionAbort`.
    // - Enforce a hard 90s execution budget (half the 180s lease).
    let activeClaimToken = claimToken;
    let renewStopped = false;
    let leaseLost = false;
    let renewInFlight: Promise<void> = Promise.resolve();
    const executionAbort = new AbortController();

    const budgetTimer = setTimeout(() => {
      leaseLost = true;
      executionAbort.abort(new Error("execution_budget_exceeded"));
    }, ACTION_EXECUTION_BUDGET_MS);
    budgetTimer.unref?.();

    const renewTimer = setInterval(() => {
      if (renewStopped) return;
      renewInFlight = renewInFlight.then(async () => {
        if (renewStopped) return;
        const prevToken = activeClaimToken;
        const nextToken = `claiming:${randomUUID()}:${Date.now()}`;
        try {
          const renewed = await repo.compareAndSetAccountSetting(
            accountId,
            durableClaimKey,
            prevToken,
            nextToken,
          );
          if (renewed) {
            activeClaimToken = nextToken;
          } else {
            leaseLost = true;
            executionAbort.abort(new Error("lease_lost"));
          }
        } catch {
          leaseLost = true;
          executionAbort.abort(new Error("lease_renew_error"));
        }
      });
    }, LEASE_RENEW_INTERVAL_MS);
    renewTimer.unref?.();

    const stopRenewal = async () => {
      renewStopped = true;
      clearInterval(renewTimer);
      clearTimeout(budgetTimer);
      await renewInFlight;
    };

    const releaseClaimOnly = async () => {
      await stopRenewal();
      await repo
        .compareAndSetAccountSetting(accountId, durableClaimKey, activeClaimToken, "")
        .catch(() => undefined);
    };

    const lockClaimUncertain = async () => {
      await stopRenewal();
      await repo
        .compareAndSetAccountSetting(
          accountId,
          durableClaimKey,
          activeClaimToken,
          JSON.stringify({ state: "aborted_uncertain" }),
        )
        .catch(() => undefined);
    };

    let result: MuseActionExecutionResult;
    let executionSucceeded = false;
    let markedResponded = false;
    let partPersisted = false;
    let persistenceWarning: string | null = null;

    const patchApprovalPart = async (
      transform: (basePart: StoredToolPart) => StoredToolPart | "already_done" | null,
    ): Promise<boolean> => {
      try {
        for (let attempt = 0; attempt < 6; attempt++) {
          const latestMsg = await repo.getMuseMessageById!(accountId, matchedMsg.id);
          if (!latestMsg) {
            persistenceWarning = "message_not_found";
            return false;
          }
          let latestParts: unknown[];
          try {
            const parsedLatest = JSON.parse(latestMsg.partsJson) as unknown;
            if (!Array.isArray(parsedLatest)) {
              persistenceWarning = "invalid_parts_json";
              return false;
            }
            latestParts = parsedLatest;
          } catch {
            persistenceWarning = "invalid_parts_json";
            return false;
          }
          const patchIdx = latestParts.findIndex((rawPart) => {
            if (!rawPart || typeof rawPart !== "object") return false;
            return (rawPart as StoredToolPart).toolCallId === toolCallId;
          });
          if (patchIdx < 0) {
            persistenceWarning = "tool_part_not_found";
            return false;
          }
          const basePart = latestParts[patchIdx] as StoredToolPart;
          const updated = transform(basePart);
          if (updated === "already_done") return true;
          if (!updated) return false;
          const nextParts = [...latestParts];
          nextParts[patchIdx] = updated;
          const casWon = await repo.compareAndUpdateMuseMessageParts!(
            accountId,
            latestMsg.id,
            latestMsg.partsJson,
            JSON.stringify(nextParts),
          );
          if (casWon) return true;
        }
        if (!persistenceWarning) persistenceWarning = "cas_contention";
        return false;
      } catch (persistErr) {
        persistenceWarning = persistErr instanceof Error ? persistErr.message : String(persistErr);
        return false;
      }
    };

    const restoreApprovalRequested = async () => {
      if (!markedResponded || !bound || !approvalId) return;
      await patchApprovalPart((basePart) => {
        if (
          basePart.state !== "approval-responded" ||
          basePart.approval?.id !== approvalId ||
          basePart.approval?.approved !== true
        ) {
          return null;
        }
        return {
          ...basePart,
          state: "approval-requested",
          ...(storedPart.approval ? { approval: storedPart.approval } : {}),
        };
      });
    };

    const persistUncertainReceipt = async (message: string) => {
      if (!markedResponded || !bound || !approvalId) return;
      await patchApprovalPart((basePart) => {
        if (basePart.state === "output-available") return "already_done";
        if (
          basePart.state !== "approval-responded" ||
          basePart.approval?.id !== approvalId
        ) {
          return null;
        }
        return {
          ...basePart,
          state: "output-available",
          approval: {
            id: basePart.approval?.id ?? toolCallId,
            approved: true,
          },
          output: {
            ok: false,
            status: "aborted_in_flight",
            message,
          },
        };
      });
    };

    try {
      const scope = await getActiveWorkspaceScope(actionInput.storageId);
      if (leaseLost || executionAbort.signal.aborted || executionSignal.aborted) {
        await releaseClaimOnly();
        return NextResponse.json(
          { ok: false, error: "审批租约已中断，操作未执行，请刷新页面后重试。" },
          { status: 503 },
        );
      }
      if (bound) {
        const responding = [...matchedParts];
        responding[matchedPartIdx] = { ...storedPart, state: "approval-responded", approval: { id: approvalId, approved: true } };
        if (await repo.getAccountSetting(accountId, MUSE_THREAD_EPOCH_SETTING_KEY) !== epoch ||
            !await repo.compareAndUpdateMuseMessageParts(accountId, matchedMsg.id, matchedMsg.partsJson, JSON.stringify(responding))) {
          await releaseClaimOnly();
          return NextResponse.json({ error: "这次确认已有变化，请刷新查看。" }, { status: 409 });
        }
        markedResponded = true;
      }

      result = await executeMuseAction({
        input: actionInput,
        accountId,
        scope,
        toolCallId: claimId,
        signal: AbortSignal.any([executionSignal, executionAbort.signal]),
        allowProxyStreams: !isRemoteRequest(request.headers) || allowsTailnetMedia(request.headers),
      });

      if (!result.ok) {
        if (result.status === "aborted_in_flight") {
          // Side effect was already in flight when aborted — lock claim so retries cannot duplicate it!
          await lockClaimUncertain();
          await persistUncertainReceipt(result.message);
        } else {
          await releaseClaimOnly();
          await restoreApprovalRequested();
        }
      } else {
        executionSucceeded = true;
        await stopRenewal();
        // Persist structured durable completion record and strictly verify CAS ownership.
        const settledRecord: DurableSettledRecord = {
          state: "settled",
          result: {
            ok: true,
            status: result.status,
            message: result.message,
            ...(result.landedCount !== undefined ? { landedCount: result.landedCount } : {}),
          },
        };
        let settled = false;
        try {
          settled = await repo.compareAndSetAccountSetting(
            accountId,
            durableClaimKey,
            activeClaimToken,
            JSON.stringify(settledRecord),
          );
        } catch {
          settled = false;
        }
        if (!settled) {
          return NextResponse.json(
            {
              ok: false,
              error: "操作已执行，但审批状态未能安全结算，请刷新页面核对结果后再操作。",
            },
            { status: 503 },
          );
        }

        // Exact primary-key read + repository CAS update (NO newest-N window cap!).
        partPersisted = await patchApprovalPart((basePart) => {
          if (basePart.state === "output-available") return "already_done";
          return {
            ...basePart,
            state: "output-available",
            approval: {
              id: basePart.approval?.id ?? toolCallId,
              approved: true,
            },
            output: settledRecord.result,
          };
        });
        if (!partPersisted) {
          console.warn(
            "[muse/confirm] Action succeeded & durable claim settled, but message part was NOT persisted:",
            { toolCallId, reason: persistenceWarning },
          );
        }
      }
    } catch (err) {
      await stopRenewal();
      if (!executionSucceeded) {
        if (executionAbort.signal.aborted) {
          await lockClaimUncertain();
          await persistUncertainReceipt("操作在执行途中中断，结果暂不确定。已锁定防止重复派单，请刷新查看片库与队列。");
        } else {
          await releaseClaimOnly();
          await restoreApprovalRequested();
        }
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
    } finally {
      await stopRenewal();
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
        ...(result.ok && !partPersisted
          ? {
              partPersisted: false,
              warning: "操作已执行完成，但未能同步更新对话卡片状态，请刷新页面查看最新结果。",
            }
          : {}),
      },
      { status: result.httpStatus },
    );
  } finally {
    inFlightConfirmClaims.delete(claimKey);
  }
}
