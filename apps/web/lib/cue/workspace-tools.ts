import { tool } from "ai";
import { z } from "zod";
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
  context: { allowSoul?: boolean; allowDelete?: boolean; tainted?: () => boolean; signal?: AbortSignal },
) {
  return {
    viewCueFile: tool({
      description: "按索引查阅一份影伴档案、专题记忆或手艺的全文及当前修订令牌。",
      inputSchema: z.object({ path: z.string().max(64) }),
      execute: ({ path }) => viewCueFile(repo, accountId, path),
    }),
    manageCueFile: tool({
      description:
        "整理工作区：新建专注的专题或手艺，优先原地 patch，或删除过时的自建文件。已有文件必须传当前 readToken；同一轮改同一文件多处时合并在一次调用中（勿并发多次 patch 同一文件）。新建时给出 title 与单行 subtitle 说明何时查阅。",
      inputSchema: ManageCueFileSchema,
      execute: (input) => manageCueFile(repo, accountId, input, context),
    }),
  };
}
