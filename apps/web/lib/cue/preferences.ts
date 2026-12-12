import { generateText, type LanguageModel } from "ai";
import { CUE_MEMORY_SYSTEM, cueMemoryDecision, cueMemoryPrompt, cuePreferences, planCueMemory, type CueMemoryChange, type CueMemoryDocument } from "@media-track/workflow/sync";
import { cuePreferenceRevision, editWorkspaceFromUser, loadCueWorkspace, manageCueFile, type WorkspaceRepo } from "./cue-workspace";

export async function readCuePreferences(repo: WorkspaceRepo, accountId: string) {
  const files = await loadCueWorkspace(repo, accountId);
  const documents: CueMemoryDocument[] = files.filter(file => file.path !== "SOUL.md")
    .map(({ path, content, readToken, locked, title, subtitle }) => ({ path, content, revision: readToken, locked, title, subtitle }));
  return { documents, preferences: cuePreferences(documents), revision: cuePreferenceRevision(files) };
}

/** Only pass a semantic decision from the isolated check or a direct Settings gesture. */
export async function changeCuePreference(repo: WorkspaceRepo, accountId: string, change: CueMemoryChange, context?: {
  expectedPreferenceRevision?: string | undefined;
  signal?: AbortSignal | undefined; tainted?: (() => boolean) | undefined; expectedThreadEpoch?: string | null | undefined;
}) {
  const { documents } = await readCuePreferences(repo, accountId);
  const plan = await planCueMemory(documents, change);
  if ("error" in plan) return { ok: false as const, message: plan.error };
  const { revision, ...rest } = plan;
  const input = { ...rest, ...(revision ? { readToken: revision } : {}) };
  const result = context
    ? await manageCueFile(repo, accountId, input, {
        ...(context.signal ? { signal: context.signal } : {}), ...(context.tainted ? { tainted: context.tainted } : {}),
        expectedThreadEpoch: context.expectedThreadEpoch, expectedPreferenceRevision: context.expectedPreferenceRevision,
      })
    : await editWorkspaceFromUser(repo, accountId, input);
  if (!result.ok) {
    return { ok: false as const, message: result.reason === "locked" ? "这条偏好已锁定，请先解锁。"
      : result.reason === "stale_token" ? "这条偏好有了变化，请重新查看。" : "未能更改偏好，请到记忆与隐私查看。" };
  }
  const after = await readCuePreferences(repo, accountId);
  const visible = change.op === "forget"
    ? !after.preferences.some(item => item.id === change.id && item.revision === change.revision)
    : after.preferences.some(item => item.text === change.text.trim());
  if (!visible) return { ok: false as const, message: "暂时无法核实更改，请到记忆与隐私查看。" };
  return { ok: true as const, op: change.op, message: change.op === "forget" ? "已忘记这条偏好。" : change.op === "correct" ? "已更正观影偏好。" : "已记住这条观影偏好。" };
}

export interface CuePreferenceTurn {
  current: string;
  previous: string[];
  model: () => LanguageModel;
  signal: AbortSignal;
  indexRevision?: string | undefined;
  expectedThreadEpoch?: string | null | undefined;
}

/** The live model may propose a change, but cannot supply the target or the text.
 * Only a fresh decision with no tools and no model, web or attachment text can author it. */
export function preferenceWriter(repo: WorkspaceRepo, accountId: string, turn: CuePreferenceTurn | undefined, tainted: () => boolean) {
  const refuse = (message: string) => ({ ok: false as const, blocked: true, message });
  const attempt = async () => {
    if (!turn?.current.trim() || tainted() || turn.signal.aborted) return refuse("本轮没有可核实的偏好修改。");
    const { documents, preferences, revision } = await readCuePreferences(repo, accountId);
    if (turn.indexRevision !== documents.find(doc => doc.path === "MEMORY.md")?.revision) {
      return refuse("偏好已有变化，请重新确认。");
    }
    const signal = AbortSignal.any([turn.signal, AbortSignal.timeout(20_000)]);
    const result = await generateText({
      model: turn.model(), system: CUE_MEMORY_SYSTEM, maxRetries: 0, abortSignal: signal,
      prompt: cueMemoryPrompt(turn.current, turn.previous, preferences),
    });
    const change = cueMemoryDecision(result.text, preferences);
    if (!change) {
      if (JSON.parse(result.text)?.action === "ignore") {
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
