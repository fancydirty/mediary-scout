import { generateText, type LanguageModel } from "ai";
import {
  CUE_MEMORY_SYSTEM, cueCommitReceipt, cueMemoryDecision, cueMemoryPrompt, cuePreferences, planCueMemory,
  type CueMemoryChange, type CueMemoryDocument, type CueSubject,
} from "@media-track/workflow/sync";
import { cuePreferenceRevision, editWorkspaceFromUser, loadCueWorkspace, manageCueFile, type WorkspaceRepo } from "./cue-workspace";
import { canEditCueMemory, CUE_READ_ONLY, cueMemoryScope } from "./memory-scope";
import { CUE_RECALL_PART, refreshCueRecall } from "./recall-context";
import type { CueUIMessage } from "./shared";

export async function readCuePreferences(repo: WorkspaceRepo, accountId: string) {
  const files = await loadCueWorkspace(repo, accountId);
  const documents: CueMemoryDocument[] = files.filter(file => file.path !== "SOUL.md")
    .map(({ path, content, readToken, locked, title, subtitle }) => ({ path, content, revision: readToken, locked, title, subtitle }));
  const preferences = cuePreferences(documents).map(item => {
    const version = files.find(f => f.path === (item.id.startsWith("index:") ? "MEMORY.md" : item.id))?.editStamp;
    return { ...item, ...(version && { version }) };
  });
  return { documents, preferences, revision: cuePreferenceRevision(files) };
}

/** A stale receipt is no longer an instruction to undo, or a source of forgotten text. */
export async function refreshCueReceipts(repo: WorkspaceRepo, accountId: string, messages: readonly { role: string; parts: readonly unknown[] }[]) {
  const outputs: Record<string, unknown>[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const raw of message.parts) {
      const part = raw as { type?: string; toolName?: string; output?: Record<string, unknown> } | null;
      if ((part?.type === "tool-rememberPreference" || part?.toolName === "rememberPreference") && part.output?.receipt) {
        outputs.push(part.output);
      }
    }
  }
  const hasRecall = messages.some(m => m.parts.some(p => (p as { type?: string } | null)?.type === CUE_RECALL_PART));
  if (!outputs.length && !hasRecall) return;
  const files = await loadCueWorkspace(repo, accountId).catch(() => []);
  if (hasRecall) refreshCueRecall(messages as readonly CueUIMessage[], files, cueMemoryScope(repo, accountId));
  for (const output of outputs) {
    const receipt = output.receipt as { id?: string; revision?: string; version?: string };
    const path = typeof receipt.id === "string" && receipt.id.startsWith("index:") ? "MEMORY.md" : receipt.id;
    if (receipt.version && files.some(f => f.path === path && !f.locked && f.readToken === receipt.revision && f.editStamp === receipt.version)) continue;
    delete output.receipt;
    output.retired = true;
  }
}

/** Only pass a semantic decision from the isolated check or a direct Settings gesture. */
export async function changeCuePreference(repo: WorkspaceRepo, accountId: string, change: CueMemoryChange, context?: {
  expectedVersion?: string | undefined;
  expectedPreferenceRevision?: string | undefined;
  signal?: AbortSignal | undefined; tainted?: (() => boolean) | undefined; expectedThreadEpoch?: string | null | undefined;
}) {
  const { documents, preferences } = await readCuePreferences(repo, accountId);
  const plan = await planCueMemory(documents, change);
  if ("error" in plan) return { ok: false as const, message: plan.error };
  const { revision, ...rest } = plan;
  const input = { ...rest, ...(revision ? { readToken: revision } : {}) };
  const result = context
    ? await manageCueFile(repo, accountId, input, {
        ...(context.signal ? { signal: context.signal } : {}), ...(context.tainted ? { tainted: context.tainted } : {}),
        expectedThreadEpoch: context.expectedThreadEpoch, expectedPreferenceRevision: context.expectedPreferenceRevision,
        expectedVersion: context.expectedVersion,
      })
    : await editWorkspaceFromUser(repo, accountId, input);
  if (!result.ok) {
    return { ok: false as const, message: result.reason === "locked" ? "这条偏好已锁定，请先解锁。"
      : result.reason === "stale_token" ? "这条偏好有了变化，请重新查看。" : "未能更改偏好，请到记忆与隐私查看。" };
  }
  if (change.op === "forget") return { ok: true as const, op: change.op, message: "已忘记这条偏好。" };
  const file = result.file;
  const written = cuePreferences([{ ...file, revision: file.readToken }]);
  const receipt = cueCommitReceipt(preferences, written, change, file.editStamp ?? "");
  if (!receipt) return { ok: false as const, message: "没有新的偏好需要保存。" };
  const message = receipt.reminder ? "已记下，片库里有了会在动态里提醒你。不会自动下载。"
    : change.op === "correct" ? "已更正观影偏好。" : "已记住这条观影偏好。";
  return { ok: true as const, op: change.op, message, receipt };
}

export interface CuePreferenceTurn {
  subjects?: () => CueSubject[];
  current: string;
  previous: string[];
  model: () => LanguageModel;
  signal: AbortSignal;
  indexRevision?: string | undefined;
  preferenceRevision?: string | undefined;
  scope?: string | undefined;
  expectedThreadEpoch?: string | null | undefined;
}

/** The live model may propose a change, but cannot supply the target or the text.
 * Only a fresh decision with no tools and no model, web or attachment text can author it. */
export function preferenceWriter(repo: WorkspaceRepo, accountId: string, turn: CuePreferenceTurn | undefined, tainted: () => boolean) {
  const refuse = (message: string) => ({ ok: false as const, blocked: true, message });
  const attempt = async () => {
    if (!turn?.current.trim() || tainted() || turn.signal.aborted) return refuse("本轮没有可核实的偏好修改。");
    if (!await canEditCueMemory(repo, accountId)) return refuse(CUE_READ_ONLY);
    const { documents, preferences, revision } = await readCuePreferences(repo, accountId);
    if (turn.indexRevision !== documents.find(doc => doc.path === "MEMORY.md")?.revision ||
        (turn.preferenceRevision && turn.preferenceRevision !== revision) || (turn.scope && turn.scope !== cueMemoryScope(repo, accountId))) {
      return refuse("偏好已有变化，请重新确认。");
    }
    const signal = AbortSignal.any([turn.signal, AbortSignal.timeout(20_000)]);
    const subjects = turn.subjects?.() ?? [];
    const result = await generateText({
      model: turn.model(), system: CUE_MEMORY_SYSTEM, maxRetries: 0, abortSignal: signal,
      prompt: cueMemoryPrompt(turn.current, turn.previous, preferences, subjects),
    });
    if (turn.scope && turn.scope !== cueMemoryScope(repo, accountId)) return refuse("影院已有变化，请重新确认。");
    const change = cueMemoryDecision(result.text, preferences, subjects);
    if (!change) {
      const action = JSON.parse(result.text)?.action;
      if (action === "clarify") return refuse("这是只限这一次，还是以后都要更改原来的偏好？");
      if (action === "ignore") {
        return { ok: false as const, status: "unchanged", message: "这次没有修改长期偏好。" };
      }
      return refuse("没有核实到可修改的偏好，请到记忆与隐私查看。");
    }
    return changeCuePreference(repo, accountId, change, {
      signal, tainted, expectedThreadEpoch: turn.expectedThreadEpoch, expectedPreferenceRevision: revision,
    });
  };
  let result: ReturnType<typeof attempt> | undefined;
  return () => result ??= attempt().catch(() => refuse("未能核实这次更改，请在记忆与隐私中查看。"));
}
