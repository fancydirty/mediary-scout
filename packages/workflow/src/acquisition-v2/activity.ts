/**
 * Cleaned, human-readable interpretation of the acquisition agent's live work,
 * for the activity page's single-line ticker + rough progress bar. Pure: maps a
 * tool call (name + args) to a 中文 phrase + a coarse pipeline phase, and a phase
 * to a phase-weighted, monotonic progress %.
 *
 * Honest by construction: the phrases describe REAL tool actions (never fabricated
 * filler), expose no ids/paths, and the progress bar is phase-weighted (Microsoft
 * Win32 guidance) — starts ~5%, weights transfer widest, never reaches 100% before
 * the finalize step actually completes, and is clamped monotonic so agent retries
 * don't rewind the bar.
 */
export type AgentPhase = "search" | "pick" | "transfer" | "verify" | "organize" | "mark" | "finalize";

export interface AgentActivity {
  activity: string;
  phase: AgentPhase;
  /** true = 只进 agent_steps 轨迹，不写用户可见横幅（readSkill 等元操作）。 */
  silent?: boolean;
}

/** A single tool event surfaced to the progress/trace sinks: the interpreted activity +
 *  the raw name/args (the sink reads markObtained codes to accumulate obtained). */
export interface AgentToolEvent extends AgentActivity {
  /** Synthetic lifecycle markers start with "__" (__start / __recovery). */
  toolName: string;
  args: Record<string, unknown>;
  /** start = 工具开始执行前（既有语义）；end = 工具返回后。缺省视为 start（向后兼容）。 */
  stage?: "start" | "end";
  /** 仅 end：工具是否成功（返回对象不含 error / 失败状态）。 */
  ok?: boolean;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function countMoveFiles(args: Record<string, unknown>): number {
  const moves = asArray(args.moves) as Array<{ fileIds?: unknown }>;
  return moves.reduce((sum, move) => sum + asArray(move?.fileIds).length, 0);
}

/** Map ONE real or synthetic agent tool start event to a cleaned activity line + phase. */
export function interpretTool(toolName: string, args: Record<string, unknown> = {}): AgentActivity {
  switch (toolName) {
    case "__start":
      return { activity: "正在研判候选资源与入库目录…", phase: "search" };
    case "__recovery":
      return { activity: "上一步被模型中断，正在接着整理已落盘文件…", phase: "organize" };
    case "readSkill": {
      const rawSection = typeof args.section === "string" ? args.section.trim() : "";
      const safeSection = /^[a-z][a-z-]{0,31}$/.test(rawSection) ? rawSection : "";
      return {
        activity: safeSection ? `查阅操作手册（${safeSection}）` : "查阅操作手册",
        phase: "search",
        silent: true,
      };
    }
    case "viewResourceSnapshot":
      return { activity: "正在浏览候选资源…", phase: "search" };
    case "searchWebResources":
      return { activity: Array.isArray(args.pageIds) ? "正在核实网页里的候选…" : "正在联网补查片源…", phase: "search" };
    case "searchResources": {
      const keyword = String(args.keyword ?? "").trim();
      return { activity: keyword ? `正在搜索资源:${keyword}` : "正在搜索资源…", phase: "search" };
    }
    case "transferCandidate":
      return { activity: "正在转存资源到网盘…（大资源包可能需要几分钟）", phase: "transfer" };
    case "transferUntilLanded": {
      const count = asArray(args.candidateIds).length;
      return {
        activity: count > 0 ? `正在依次尝试 ${count} 个分享链接…` : "正在尝试分享链接…",
        phase: "transfer",
      };
    }
    case "inspectStaging":
      return { activity: "正在核对落盘的视频文件…", phase: "verify" };
    case "inspectTargetDir":
      // EARLY orientation: weighs as early setup (low band), NOT verify.
      return { activity: "正在核对入库目录…", phase: "search" };
    case "moveToSeason": {
      const moves = asArray(args.moves) as Array<{ season?: unknown; fileIds?: unknown }>;
      const totalFiles = countMoveFiles(args);
      const seasons = moves
        .map((move) => move?.season)
        .filter((season): season is number => typeof season === "number" && Number.isFinite(season));
      if (seasons.length === 0) {
        return { activity: "正在整理影片文件…", phase: "organize" };
      }
      const unique = Array.from(new Set(seasons));
      if (unique.length === 1) {
        return {
          activity:
            totalFiles > 0
              ? `正在把 ${totalFiles} 个文件整理到第 ${unique[0]} 季…`
              : `正在整理到第 ${unique[0]} 季…`,
          phase: "organize",
        };
      }
      return {
        activity: totalFiles > 0 ? `正在按季整理 ${totalFiles} 个文件…` : "正在按季整理文件…",
        phase: "organize",
      };
    }
    case "deleteFiles": {
      const count = asArray(args.fileIds).length;
      return {
        activity: count > 0 ? `正在清理 ${count} 个多余文件…` : "正在清理多余文件…",
        phase: "organize",
      };
    }
    case "flattenMovie":
      return { activity: "正在整理影片文件…", phase: "organize" };
    case "discardStaging":
      return { activity: "正在清理暂存目录…", phase: "finalize" };
    case "markObtained": {
      const rawCodes = [
        ...asArray(args.codes),
        ...asArray(args.episodes).map((episode) =>
          episode && typeof episode === "object" ? (episode as { code?: unknown }).code : undefined,
        ),
      ].filter((code): code is string => typeof code === "string" && code.trim().length > 0);
      const codes = Array.from(new Set(rawCodes));
      if (codes.length === 1 && codes[0] === "MOVIE") {
        return { activity: "正在核对影片文件…", phase: "mark" };
      }
      const episodeCount = codes.filter((code) => code !== "MOVIE").length;
      return { activity: episodeCount ? `正在核对 ${episodeCount} 集…` : "正在核对入库文件…", phase: "mark" };
    }
    case "viewSubtitleSnapshot":
      return { activity: "正在浏览字幕候选…", phase: "pick" };
    case "transferSubtitle":
      return { activity: "正在下载字幕到本地…", phase: "organize" };
    case "rejectCurrentSource":
      return { activity: "正在记下你不要的那份资源…", phase: "search" };
    case "reportReplacement":
      return { activity: "正在整理换源结果…", phase: "finalize" };
    case "finish":
      return { activity: "正在收尾…", phase: "finalize" };
    case "reportNoCoverage":
      return { activity: "未找到可用资源", phase: "finalize" };
    default:
      return { activity: "处理中…", phase: "search" };
  }
}

/** End-of-tool honest status shown while the model deliberates on its next turn.
 *  Returns null when finishing the tool should not change the banner on its own. */
export function interpretToolEnd(
  toolName: string,
  args: Record<string, unknown>,
  outcome: { ok: boolean },
): AgentActivity | null {
  switch (toolName) {
    case "markObtained":
      return outcome.ok
        ? { activity: "正在整理入库结果…", phase: "mark" }
        : { activity: "文件核对未通过，正在复查…", phase: "mark" };
    case "transferCandidate":
    case "transferUntilLanded":
      return outcome.ok
        ? { activity: "已转存，正在判断下一步…", phase: "transfer" }
        : { activity: "这份资源没转成功，正在判断下一步…", phase: "transfer" };
    case "searchWebResources":
    case "searchResources":
      return outcome.ok
        ? { activity: "搜索完成，正在挑选候选…", phase: "pick" }
        : { activity: "这次搜索没成功，正在判断下一步…", phase: "search" };
    case "viewResourceSnapshot":
      return outcome.ok ? { activity: "正在挑选候选资源…", phase: "pick" } : null;
    case "moveToSeason": {
      if (!outcome.ok) {
        return { activity: "有文件没移动成功，正在判断下一步…", phase: "organize" };
      }
      const totalFiles = countMoveFiles(args);
      return {
        activity:
          totalFiles > 0
            ? `已整理 ${totalFiles} 个文件，正在核对下一步…`
            : "已整理文件，正在核对下一步…",
        phase: "organize",
      };
    }
    case "flattenMovie":
      return outcome.ok ? { activity: "影片文件已整理，正在判断下一步…", phase: "organize" } : null;
    case "transferSubtitle":
      return outcome.ok
        ? { activity: "字幕已保存，正在判断下一步…", phase: "organize" }
        : { activity: "字幕没下载成功，继续处理影片…", phase: "organize" };
    default:
      return null;
  }
}

/** Phase → [start%, end%] band. Weighted by typical wall-clock cost (transfer
 *  widest); finalize tops at 99 so the bar only fills to 100 when the run is
 *  actually marked finished by the runner. */
const PHASE_BANDS: Record<AgentPhase, [number, number]> = {
  search: [5, 15],
  pick: [15, 25],
  transfer: [25, 60],
  verify: [60, 72],
  organize: [72, 85],
  mark: [85, 95],
  finalize: [95, 99],
};

/**
 * Rough, honest progress for a phase. `subFraction` (0–1) drives the band when a
 * real fraction is known (the mark phase's obtained/needed); otherwise the band's
 * midpoint is used so the bar advances without pretending precision it lacks.
 */
export function phaseProgress(phase: AgentPhase, subFraction?: number): number {
  const [start, end] = PHASE_BANDS[phase];
  const fraction = subFraction === undefined ? 0.5 : Math.min(1, Math.max(0, subFraction));
  return Math.round(start + (end - start) * fraction);
}

/** Never let the displayed bar rewind when the agent retries/backtracks a phase. */
export function clampMonotonic(previous: number, next: number): number {
  return Math.max(previous, next);
}
