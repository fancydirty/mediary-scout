import type { ResourceSnapshot } from "./domain.js";
import type { ResourceProvider } from "./ports.js";
import {
  classifySourceFailure,
  mergeSourceHealth,
  type SourceStatus,
} from "./resource-source-health.js";

export interface FallbackResourceProviderOptions {
  primary: { name: string; provider: ResourceProvider };
  /** Explicitly supplied secondary provider; this utility defines no endpoints. */
  secondary: { name: string; provider: ResourceProvider };
  fallbackOnEmpty?: boolean;
}

/** Prefer the primary source. If it fails, a successful secondary response is
 * still marked degraded so the primary failure remains visible. */
export class FallbackResourceProvider implements ResourceProvider {
  private readonly primary: FallbackResourceProviderOptions["primary"];
  private readonly secondary: FallbackResourceProviderOptions["secondary"];
  private readonly fallbackOnEmpty: boolean;

  constructor(options: FallbackResourceProviderOptions) {
    this.primary = options.primary;
    this.secondary = options.secondary;
    this.fallbackOnEmpty = options.fallbackOnEmpty === true;
  }

  async search(input: { keyword: string; workflowRunId?: string }): Promise<ResourceSnapshot> {
    const primary = await attempt(this.primary.provider, input);
    if (primary.ok && isUsable(primary.snapshot)) {
      if (this.fallbackOnEmpty && primary.snapshot.candidates.length === 0) {
        const secondary = await attempt(this.secondary.provider, input);
        if (secondary.ok && isUsable(secondary.snapshot) && secondary.snapshot.candidates.length > 0) {
          console.warn(
            `[fallback] primary empty rescued source=${this.primary.name} rescuedBy=${this.secondary.name} count=${secondary.snapshot.candidates.length} keyword=${input.keyword} workflowRunId=${input.workflowRunId ?? "adhoc"}`,
          );
          return {
            ...secondary.snapshot,
            sourceHealth: mergeSourceHealth([
              { status: "degraded", source: this.primary.name },
              { status: "healthy", source: this.secondary.name },
            ]),
          };
        }
      }
      return primary.snapshot;
    }
    // 主源的真实病因:抛错时来自 classifySourceFailure,自报不健康时来自它
    // 自己的 status。带着它走,fallback 之后 UI 仍能给出对症的建议。
    const primaryStatus: "unreachable" | "protocol_error" = primary.ok
      ? primary.snapshot.sourceHealth?.status === "protocol_error"
        ? "protocol_error"
        : "unreachable"
      : primary.status;

    // 可观测性:主源失败必须出声(即使备源救回)。此前失败只体现在返回值的
    // sourceHealth 里,日志一片安静——一次源抖动放大成候选池丢失时无从追查。
    // 形制跟随 worker.ts 的 console.warn([标签] 键=值…)。
    console.warn(
      `[fallback] search source failed source=${this.primary.name} class=${primaryStatus} keyword=${input.keyword} workflowRunId=${input.workflowRunId ?? "adhoc"}`,
    );

    const secondary = await attempt(this.secondary.provider, input);
    if (secondary.ok && isUsable(secondary.snapshot)) {
      // 搜索成功了,但主源坏着 —— 用 degraded 把这件事带出去。
      return {
        ...secondary.snapshot,
        sourceHealth: mergeSourceHealth([
          { status: primaryStatus, source: this.primary.name },
          { status: "healthy", source: this.secondary.name },
        ]),
      };
    }

    // 两个都不可用:给出明确的故障快照,而不是一个看起来像「没找到」的空快照。
    const secondaryStatus: "unreachable" | "protocol_error" = secondary.ok
      ? secondary.snapshot.sourceHealth?.status === "protocol_error"
        ? "protocol_error"
        : "unreachable"
      : secondary.status;
    console.warn(
      `[fallback] search source failed source=${this.secondary.name} class=${secondaryStatus} keyword=${input.keyword} workflowRunId=${input.workflowRunId ?? "adhoc"}`,
    );
    const base = secondary.ok ? secondary.snapshot : primary.ok ? primary.snapshot : null;
    return {
      id: base?.id ?? `fallback_unreachable_${input.workflowRunId ?? "adhoc"}`,
      provider: "fallback",
      keyword: input.keyword,
      candidates: [],
      createdAt: base?.createdAt ?? new Date().toISOString(),
      sourceHealth: mergeSourceHealth([
        { status: primaryStatus, source: this.primary.name },
        { status: secondaryStatus, source: this.secondary.name },
      ]),
    };
  }
}

type Attempt =
  | { ok: true; snapshot: ResourceSnapshot }
  // attempt() 的 catch 只可能从 classifySourceFailure 得到这两种,不会出现
  // degraded —— 类型收紧以免后续误把 degraded 当「异常原因」用。
  | { ok: false; status: "unreachable" | "protocol_error" };

/** 保留失败原因而不是 `catch { return null }`。丢掉它会把主源的
 *  protocol_error 压成 unreachable —— 而这两者存在的全部理由就是给用户
 *  不同的处置建议(「地址填错了」vs「源挂了」)。在一个专门消灭
 *  「静默吞错」的改动里再写一个 bare catch,是自相矛盾的。 */
async function attempt(
  provider: ResourceProvider,
  input: { keyword: string; workflowRunId?: string },
): Promise<Attempt> {
  try {
    return { ok: true, snapshot: await provider.search(input) };
  } catch (error) {
    return { ok: false, status: classifySourceFailure(error) };
  }
}

/** 缺 sourceHealth 的老 provider 视为可用(向后兼容)。degraded 也算可用 ——
 *  证据不完整但确实拿到了东西,不值得为此再打一遍备源。 */
function isUsable(snapshot: ResourceSnapshot): boolean {
  const status = snapshot.sourceHealth?.status ?? "healthy";
  return status === "healthy" || status === "degraded";
}
