import type { WorkflowRunProgress } from "@media-track/workflow";

const stage: Record<string, string> = {
  search: "查找片源",
  pick: "挑选版本",
  transfer: "转存",
  verify: "核对文件",
  organize: "整理",
  mark: "核实入库",
  finalize: "收尾",
};

// The bar shows the workflow's high-water mark, never bytes transferred.
// The requested count is an estimate, especially for replacements and early releases.
export function activityStage(progress: WorkflowRunProgress | null | undefined, movie: boolean) {
  if (!progress) return null;
  const count = progress.obtained ?? 0;
  const verified = !movie && Number.isSafeInteger(count) && count > 0 ? `已核实 ${count} 集` : "";
  const label = stage[progress.phase] ?? "处理中";
  return {
    label,
    verified,
    percent: Number.isFinite(progress.percent) && progress.percent > 0 ? Math.min(progress.percent, 99) : null,
  };
}
