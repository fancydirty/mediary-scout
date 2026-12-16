import { tool } from "ai";
import { z } from "zod";
import { TAINTED_WRITE_BLOCK_REASON } from "./workspace-safety";
import { preferenceWriter, type CuePreferenceTurn } from "./preferences";
import { ManageCueFileSchema, manageCueFile, viewCueFile, type WorkspaceRepo } from "./cue-workspace";

// Conservative allowlist for the exceptional persona write. Ambiguous requests
// can always be clarified; permission is derived from the actual user message,
// never a model-supplied argument, prior turn, or retrieved document.
export function requestsSoulEdit(text: string) {
  const trimmed = text.trim();
  if (/[?？]|(?:是否|如果|假设|举例)|\b(?:if)\b/i.test(trimmed)) return false;
  const match =
    /^(?<prefix>(?:(?:请|帮我|我要|给我|现在|直接|你|把|将)\s*)*)(?:修改|更新|调整|改写|重写|改变|改成|改一下).{0,10}(?:SOUL\.md|你的性格|你的语气|影伴性格|说话风格)|^(?<prefix2>(?:请)?)(?:把|将)(?:你的|影伴的)?(?:人设|性格|语气|说话风格|SOUL\.md).{0,6}(?:改成|改为|调成)|^(?<prefix3>(?:please\s+)?)(?:edit|update|change|rewrite)\s+(?:your persona|SOUL\.md)\b/i.exec(
      trimmed,
    );
  if (!match) return false;
  const commandHead = trimmed.slice(0, match[0].length);
  return !/(?:不要|不用|别|禁止|不许|无需|不需要|不能|不想)|\b(?:don't|do not|not|never)\b/i.test(commandHead);
}
export function workspaceTools(
  repo: WorkspaceRepo,
  accountId: string,
  context: { tainted: () => boolean; turn?: CuePreferenceTurn | undefined },
) {
  return {
    viewCueFile: tool({
      description: "按 MEMORY.md 索引按需查阅某份 memories/<slug>.md 专题记忆（或 SOUL.md / MEMORY.md）的全文及当前修订令牌。",
      inputSchema: z.object({ path: z.string().max(64) }),
      execute: ({ path }) => viewCueFile(repo, accountId, path),
    }),
    rememberPreference: tool({
      description: "用户本人明确表达长期偏好，纠正、忘记偏好，或明确想等某季收齐、高清版入库或取消此提醒时调用一次。先核实作品，详情已指定时直接使用。不填参数。普通推荐和临时心情不调用。仅 ok=true 后按回执答复，提醒不等于获取。",
      inputSchema: z.object({}).strict(),
      execute: preferenceWriter(repo, accountId, context.turn, context.tainted),
      toModelOutput: ({ output }) => ({ type: "text", value: output.message }),
    }),
    manageCueFile: tool({
      description: "仅在本轮用户明确要求改变你的性格或聊天风格时，凭当前 readToken 修改 SOUL.md。观影偏好必须调用 rememberPreference。",
      inputSchema: ManageCueFileSchema,
      execute: async input => {
        if (context.tainted()) return { ok: false, blocked: true, reason: TAINTED_WRITE_BLOCK_REASON };
        const turn = context.turn;
        if (!turn || input.path !== "SOUL.md" || !requestsSoulEdit(turn.current)) {
          return { ok: false, blocked: true, reason: "没有本轮明确的聊天风格修改请求。" };
        }
        return manageCueFile(repo, accountId, input, {
          tainted: context.tainted, signal: turn.signal, expectedThreadEpoch: turn.expectedThreadEpoch, allowSoul: true,
        });
      },
    }),
  };
}
