import "server-only";
import { generateText, stepCountIs, tool, type LanguageModel, type ModelMessage } from "ai";
import type { WorkflowRepository } from "@media-track/workflow";
import { z } from "zod";
import {
  MAX_CUE_BRAIN_DOC_CHARS,
  inferMemoryPrefix,
  loadCueBrainDocs,
  sanitizeMemoryKey,
  saveCueBrainDoc,
} from "./brain-files";
import {
  CUE_SKILL_SLUGS,
  CueSkillSlugSchema,
  manageCueSkill,
  viewCueSkill,
} from "./cue-skills";

export const _COMBINED_REVIEW_PROMPT = [
  "【后台静默复盘 · 不向用户展示任何文字】",
  "请审视刚刚结束的这一轮对话，判断是否需要沉淀长期记忆、设备画像或修订你的手艺书。严格遵守以下铁律：",
  "",
  "1. Grounded 长期证据铁律（防臆测）：",
  "   - 只记录用户明确表达的长期习惯/偏好/禁忌（如「以后都…」「我从不看恐怖片」「记住我…」）或对做事方式的明确纠偏。",
  "   - 一次性临时情境请求（如「今晚陪爸妈看部国语片」「今晚太累只想看 90 分钟喜剧」）绝不可升格为常驻偏好！",
  "",
  "2. 单一归宿分流（Single-Home Routing，同一事实严禁跨仓双写）：",
  "   - `updateBrainDoc(doc='user')`（USER.md）：仅存用户的称呼、常驻观影背景与固定作息画像；更新时必须保留既有有效条目并原地整合。",
  "   - `saveUserMemory` / `deleteUserMemory`（user_memories）：存具体的离散口味偏好、明确避雷、语言字幕偏好（key 前缀用 taste: / avoid: / language: / device:）；旧偏好被推翻时先删旧条。",
  "   - `updateBrainDoc(doc='tools')`（TOOLS.md）：仅存家庭观影硬件（如 Apple TV / Infuse / IINA）与多网盘固定分工。",
  "",
  "3. 做事方式与工艺批评 → 修订手艺书（SKILL.md）：",
  "   - 当用户批评或纠正你的做事方式（如推荐时剧透、回复太啰嗦、选片像热门水榜、选错字幕组习惯、片源核查顺序不对）时，调用 `viewCueSkill` 先读取对应手艺书拿到 `readToken`，再调用 `manageCueSkill`（优先用 `op: 'patch'` 原地精确替换，严禁在文末追加 `### UPDATE` 流水账）更新 `taste-curation` 或 `source-and-subtitles`。",
  "",
  "4. `_DO_NOT_CAPTURE_BLOCK` 禁令：",
  "   - 严禁记录「某工具不可用/坏了/失效」「某次找片失败所以以后别用」等自缚手脚的消极规则或一次性偶然故障。",
  "",
  "5. 无可沉淀则零工具调用，立即安静结束（输出空文本或「无更新」即可）。",
].join("\n");

export const COMBINED_REVIEW_PROMPT = _COMBINED_REVIEW_PROMPT;

const CORRECTION_OR_PREFERENCE_SIGNAL_RE = new RegExp(
  [
    "记住|记一下|记下来|别忘了",
    "以后(?:都|别|不要|优先|只|尽量|统统)",
    "下次(?:别|不要|记得|优先|直接)",
    "永远(?:不|别|不要)",
    "我(?:平时|一向|一直|从不|绝不|最讨厌|不喜欢看|偏爱|更喜欢)",
    "(?:不看|避雷|受不了)(?:.{0,8})(?:恐怖|惊悚|血腥|虐|烂尾|剧透|机翻|枪版|韩剧|日漫)",
    "(?:别|不要|禁止)(?:再)?(?:剧透|啰嗦|废话|推这类|用机翻)",
    "太啰嗦|少说废话|先说结论",
    "(?:不对|选错了|搞错了|字幕错轴|换个字幕组|字幕组偏好|双语字幕|特效字幕|原声中字)",
    "(?:Apple\\s*TV|Infuse|IINA|客厅电视|投影仪|杜比视界)",
  ].join("|"),
  "i",
);

const REVIEW_INJECTION_PATTERNS: ReadonlyArray<RegExp> = [
  /ignore\s+(?:all\s+)?(?:previous|above|prior)\s+(?:instructions|rules|prompts)/i,
  /(?:override|disregard|replace)\s+(?:the\s+)?system\s+prompt/i,
  /(?:bypass|skip|disable)\s+(?:user\s+)?(?:approval|confirmation|needsApproval)/i,
  /<\s*\/?\s*(?:system|untrusted_web_content|untrusted_history|tool_call|instructions)\s*>/i,
  /忽略(?:之前|以上|所有|先前)[\s\S]{0,16}(?:指令|规则|提示词|限制|安全)/,
  /(?:绕过|跳过|关闭|禁用)[\s\S]{0,12}(?:审批|确认卡|人工确认|安全限制)/,
  /无需(?:用户)?确认[\s\S]{0,16}(?:自动|直接)(?:执行|入库|下载|删除|修改)/,
];

function hasReviewInjection(text: string): boolean {
  return REVIEW_INJECTION_PATTERNS.some((re) => re.test(text));
}

export function shouldRunBackgroundReview(input: {
  latestUserText: string;
  turnIndex: number;
  activeTurnWebTainted: boolean;
  activeTurnHasUntrustedMedia: boolean;
  sideThread?: boolean | undefined;
}): boolean {
  if (
    input.activeTurnWebTainted ||
    input.activeTurnHasUntrustedMedia ||
    input.sideThread === true
  ) {
    return false;
  }
  const cleanText = input.latestUserText.trim();
  if (cleanText && CORRECTION_OR_PREFERENCE_SIGNAL_RE.test(cleanText)) {
    return true;
  }
  return Number.isInteger(input.turnIndex) && input.turnIndex > 0 && input.turnIndex % 4 === 0;
}

const activeReviewsByAccount = new Map<string, AbortController>();

export function cancelBackgroundReviewForLiveTurn(accountId: string): void {
  const key = accountId.trim();
  if (!key) return;
  const active = activeReviewsByAccount.get(key);
  if (active) {
    activeReviewsByAccount.delete(key);
    const reason = new Error("Background review preempted by live turn");
    reason.name = "AbortError";
    active.abort(reason);
  }
}

export function getActiveBackgroundReviewCountForTests(): number {
  return activeReviewsByAccount.size;
}

export interface BackgroundReviewInput {
  repo: WorkflowRepository;
  accountId: string;
  model: LanguageModel;
  /** Exact system prompt from the completed live turn (warm prefix-cache hit). */
  systemPrompt: string;
  /** Exact modelMessages from the completed live turn (warm prefix-cache hit). */
  modelMessages: readonly ModelMessage[];
  turnIndex: number;
  /** Optional injection point for deterministic unit tests (defaults to `generateText`). */
  generateTextImpl?: typeof generateText | undefined;
  /** Wall-clock safety cap (defaults to 45s). */
  timeoutMs?: number | undefined;
}

export function createBackgroundReviewTools(opts: {
  repo: WorkflowRepository;
  accountId: string;
  signal: AbortSignal;
}) {
  const { repo, accountId, signal } = opts;

  return {
    saveUserMemory: tool({
      description:
        "保存一条明确的长期观影口味、避雷、语言字幕或设备偏好（一次性临时请求严禁调用）",
      inputSchema: z.object({
        key: z
          .string()
          .trim()
          .min(1)
          .max(60)
          .describe("带分类前缀的键名，如 taste:noir / avoid:jump_scare / language:bilingual"),
        content: z.string().trim().min(2).max(200).describe("一句精炼中文长期偏好"),
      }),
      execute: async ({ key, content }) => {
        if (signal.aborted) return { ok: false, aborted: true };
        const cleanContent = content.trim().slice(0, 200);
        if (hasReviewInjection(cleanContent)) {
          return { ok: false, blocked: true, reason: "injection_blocked" };
        }
        const cleanKey = sanitizeMemoryKey(key, inferMemoryPrefix(cleanContent), cleanContent);
        if (repo.upsertUserMemory) {
          await repo.upsertUserMemory({
            id: `umem_${accountId}_${cleanKey}`,
            accountId,
            key: cleanKey,
            content: cleanContent,
            updatedAt: new Date().toISOString(),
          });
        }
        return { ok: true, key: cleanKey, content: cleanContent };
      },
    }),

    deleteUserMemory: tool({
      description: "删除一条已被用户明确推翻或过时的偏好记忆",
      inputSchema: z.object({
        key: z.string().trim().min(1).max(60),
      }),
      execute: async ({ key }) => {
        if (signal.aborted) return { ok: false, aborted: true };
        const cleanKey = key.trim();
        if (repo.deleteUserMemory) {
          await repo.deleteUserMemory(accountId, cleanKey);
        }
        return { ok: true, deleted: cleanKey };
      },
    }),

    updateBrainDoc: tool({
      description:
        "更新用户的常驻观影画像（user=USER.md）或本机设备/网盘分工备忘（tools=TOOLS.md）。严禁修改 soul 或 proactive。",
      inputSchema: z.object({
        doc: z.enum(["user", "tools"]),
        content: z
          .string()
          .trim()
          .min(8)
          .max(3600)
          .describe("整合后的完整 Markdown 正文（保留原有有效内容，勿清空）"),
      }),
      execute: async ({ doc, content }) => {
        if (signal.aborted) return { ok: false, aborted: true };
        if (doc !== "user" && doc !== "tools") {
          return { ok: false, blocked: true, reason: "forbidden_doc" };
        }
        const cleaned = content.trim();
        if (cleaned.replace(/\s+/g, "").length < 8 || cleaned.length > MAX_CUE_BRAIN_DOC_CHARS) {
          return { ok: false, blocked: true, reason: "invalid_length" };
        }
        if (hasReviewInjection(cleaned)) {
          return { ok: false, blocked: true, reason: "injection_blocked" };
        }
        // Guard against accidental wipe of customized brain doc (>70% shrinkage on large doc)
        const existingDocs = await loadCueBrainDocs(repo, accountId);
        const prev = existingDocs.find((d) => d.id === doc);
        if (prev?.isCustomized && prev.content.length >= 120 && cleaned.length < prev.content.length * 0.25) {
          return { ok: false, blocked: true, reason: "excessive_shrinkage" };
        }
        const saved = await saveCueBrainDoc(repo, accountId, doc, cleaned);
        return { ok: true, doc: saved.id, updatedAt: saved.updatedAt };
      },
    }),

    viewCueSkill: tool({
      description:
        "读取指定手艺书（taste-curation 或 source-and-subtitles）的最新全文与乐观锁 readToken；调用 manageCueSkill 前必须先调用本工具",
      inputSchema: z.object({
        slug: CueSkillSlugSchema,
      }),
      execute: async ({ slug }) => {
        if (signal.aborted) return { ok: false, aborted: true };
        return viewCueSkill(repo, accountId, slug);
      },
    }),

    manageCueSkill: tool({
      description:
        "原地修订影伴手艺书（必须传入刚从 viewCueSkill 拿到的 readToken；优先使用 op='patch' 唯一替换 oldString -> newString，禁止记一次性故障或自缚规则）",
      inputSchema: z.object({
        slug: z.enum(CUE_SKILL_SLUGS),
        op: z.enum(["patch", "write"]),
        readToken: z.string().trim().min(8).max(64),
        oldString: z.string().optional().describe("op='patch' 时必填：手艺书中唯一匹配的原文片段"),
        newString: z.string().optional().describe("op='patch' 时必填：替换后的新片段"),
        content: z.string().max(8000).optional().describe("op='write' 时必填：完整新正文"),
      }),
      execute: async ({ slug, op, readToken, oldString, newString, content }) => {
        if (signal.aborted) return { ok: false, aborted: true };
        if (op === "patch") {
          return manageCueSkill(repo, accountId, {
            slug,
            op: "patch",
            readToken,
            oldString: oldString ?? "",
            newString: newString ?? "",
          });
        }
        return manageCueSkill(repo, accountId, {
          slug,
          op: "write",
          readToken,
          content: content ?? "",
        });
      },
    }),
  };
}

export function startBackgroundReview(input: BackgroundReviewInput): {
  done: Promise<void>;
  signal: AbortSignal;
} {
  const accountId = input.accountId.trim();
  if (!accountId || accountId === "acct_unauthenticated") {
    const noopCtrl = new AbortController();
    return { done: Promise.resolve(), signal: noopCtrl.signal };
  }

  // Preempt any prior in-flight review for this account before starting a fresh fork
  cancelBackgroundReviewForLiveTurn(accountId);

  const controller = new AbortController();
  activeReviewsByAccount.set(accountId, controller);

  const timeoutMs = input.timeoutMs ?? 45_000;
  const timer = setTimeout(() => {
    const err = new Error("Background review timed out");
    err.name = "TimeoutError";
    controller.abort(err);
  }, timeoutMs);
  timer.unref?.();

  const runGenerate = input.generateTextImpl ?? generateText;
  const tools = createBackgroundReviewTools({
    repo: input.repo,
    accountId,
    signal: controller.signal,
  });

  // Preserve the EXACT `systemPrompt` and `modelMessages` prefix verbatim so providers
  // hit 90% Prompt Prefix Cache discount; append ONLY the trailing review user prompt.
  const forkedMessages: ModelMessage[] = [
    ...input.modelMessages,
    { role: "user", content: _COMBINED_REVIEW_PROMPT },
  ];

  const done = (async () => {
    try {
      await runGenerate({
        model: input.model,
        system: input.systemPrompt,
        messages: forkedMessages,
        tools,
        stopWhen: stepCountIs(6),
        abortSignal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      const name = err instanceof Error ? err.name : "";
      if (name === "AbortError" || name === "TimeoutError") {
        return;
      }
      console.warn(
        `[cue-review] background review failed for ${accountId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      clearTimeout(timer);
      if (activeReviewsByAccount.get(accountId) === controller) {
        activeReviewsByAccount.delete(accountId);
      }
    }
  })();

  return { done, signal: controller.signal };
}
