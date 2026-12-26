import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { WorkflowRepository, WorkflowScope } from "@media-track/workflow";
import { cueActionTarget, type CueActionType, type CueApprovalInput, type CueUIMessage } from "./shared";

export interface CueIntentScope {
  scope: WorkflowScope;
  partition: string;
  epoch: string | null;
  userTurnId: string;
  side: boolean;
}

export function cueIntentKey(turn: CueIntentScope, action: CueActionType, input: Partial<Omit<CueApprovalInput, "reason">>) {
  const { accountId, connectedStorageId } = turn.scope;
  return createHash("sha256").update(JSON.stringify([
    "cue-intent-v1", accountId, turn.partition, turn.epoch, turn.side, turn.userTurnId, connectedStorageId,
    cueActionTarget(action, input, connectedStorageId),
  ])).digest("base64url");
}

export const cueClaimId = (intentKey: string) => "cue-intent:" + intentKey;
export const CUE_APPROVAL_TTL = 15 * 60_000;
export function expiredCueApproval(id: string, now = Date.now()) {
  if (!id.startsWith("cue1.")) return false;
  const issued = Number.parseInt(id.split(".")[1] ?? "", 36);
  return !Number.isSafeInteger(issued) || issued > now || now - issued >= CUE_APPROVAL_TTL;
}

// The side panel carries its own history. Bind the server-issued card to both the
// scope and the actual input. A provider's tool call id is never authority.
export function issueCueApproval(secret: string, key: string, callId: string, input: Partial<CueApprovalInput>, now = Date.now()) {
  const stamp = now.toString(36);
  const signature = createHmac("sha256", secret).update(JSON.stringify([
    "cue-approval-v1", stamp, key, callId, input.title, input.year, input.candidateId, input.mediaType,
    input.posterPath, input.reason, input.seasonNumber, input.episodeNumber, input.episodeCode, input.storageId, input.attachmentIds,
    ...(input.conditional === true ? [true] : []),
  ])).digest("base64url");
  return `cue1.${stamp}.${key}.${signature}`;
}

export function validCueApproval(id: string, secret: string, key: string, callId: string, input: Partial<CueApprovalInput>) {
  const issued = Number.parseInt(id.split(".")[1] ?? "", 36);
  if (expiredCueApproval(id)) return false;
  const expected = new TextEncoder().encode(issueCueApproval(secret, key, callId, input, issued));
  const actual = new TextEncoder().encode(id);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** A reconnect can race another worker. Its temporary busy receipt cannot
 * settle a claim or overwrite the original worker's final receipt. */
export async function settleCueApprovals(repo: WorkflowRepository, accountId: string, before: CueUIMessage, reply: CueUIMessage) {
  const settled = new Map(reply.parts.flatMap(p => {
    if (!("toolCallId" in p) || !p.approval || !["output-available", "output-error", "output-denied"].includes(p.state)) return [];
    const status = (p.output as { status?: string } | undefined)?.status;
    return status === "already_in_progress" || status === "claim_conflict" ? [] : [[p.approval.id, p] as const];
  }));
  if (!settled.size || !repo.compareAndUpdateMuseMessageParts) return;
  let raw = JSON.stringify(before.parts);
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts: CueUIMessage["parts"] = JSON.parse(raw);
    const merged = parts.map(p => {
      if (!("state" in p) || p.state !== "approval-responded") return p;
      const result = settled.get(p.approval.id);
      return result?.toolCallId === p.toolCallId ? result : p;
    });
    const next = JSON.stringify(merged);
    if (raw === next || await repo.compareAndUpdateMuseMessageParts(accountId, before.id, raw, next)) return;
    const latest = await repo.getMuseMessageById?.(accountId, before.id);
    if (!latest) return;
    raw = latest.partsJson;
  }
}
