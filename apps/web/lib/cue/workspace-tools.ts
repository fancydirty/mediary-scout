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
      description: "按 MEMORY.md 索引按需查阅某份 memories/<slug>.md 专题记忆（或 SOUL.md / MEMORY.md）的全文及当前修订令牌。",
      inputSchema: z.object({ path: z.string().max(64) }),
      execute: ({ path }) => viewCueFile(repo, accountId, path),
    }),
    manageCueFile: tool({
      description:
        "整理影伴记忆库：长期复用的具体口味偏好、常驻观影场景习惯（如平时周末陪家人）、私人推荐格式规矩与待看片单线索一律新建或原地 patch 到独立的 memories/<slug>.md（传入中文 title 与一句话高信息密度 subtitle，系统会自动将其索引同步至 MEMORY.md）；MEMORY.md 仅维护称呼、硬雷区与选源规则；单次临时情况（如今晚加班困、今天临时陪朋友看一次）绝不持久化；过时的 memories/<slug>.md 可 delete。修改已有文件必须传当前 readToken；同一轮对同一文件的多处改动合并为单次调用；若同一轮既改 MEMORY.md 又新建专题，优先先改 MEMORY.md。",
      inputSchema: ManageCueFileSchema,
      execute: (input) => manageCueFile(repo, accountId, input, context),
    }),
  };
}
