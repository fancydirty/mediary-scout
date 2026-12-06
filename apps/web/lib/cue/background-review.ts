import "server-only";
import { generateText, stepCountIs, type LanguageModel, type ModelMessage } from "ai";
import type { WorkflowRepository } from "@media-track/workflow";
import { workspaceTools } from "./workspace-tools";

export const _COMBINED_REVIEW_PROMPT = [
  "【后台静默复盘 · 不向用户展示任何文字】",
  "只记录用户明确表达的称呼偏好、长期口味偏好、常驻观影习惯、硬雷区与私人推荐规矩，不记单次临时心境或一次性场景。若无新事实或本轮已写入完毕，零工具调用直接结束。",
  "MEMORY.md 只维护称呼、硬雷区（## 明确避雷）与选源规则；具体的导演/类型审美、常驻观影场景、待看片单线索及用户约定的推荐格式规矩，一律归入独立的 memories/<slug>.md（先 viewCueFile 查已有专题并精确 patch，没有对应专题时 create 并提供清晰的 title 与单行 subtitle 摘要，系统会自动同步进 MEMORY.md 索引）。绝不修改 SOUL.md。",
  "_DO_NOT_CAPTURE_BLOCK：不记工具故障、自缚规则或 UPDATE 流水账。",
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
  ].join("|"),
  "i",
);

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
  return workspaceTools(opts.repo, opts.accountId, { signal: opts.signal, allowDelete: false });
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
