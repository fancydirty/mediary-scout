export const CUE_UNVERIFIED_MEDIA = "unverified_media";

/** A step marker scopes SDK interaction state, but isn't visible chat content. */
export function findAdjacentCueToolStepBlock<T extends { kind: string }>(blocks: readonly T[]): T | undefined {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (!block || block.kind === "stepBoundary") continue;
    return block.kind === "toolSteps" ? block : undefined;
  }
  return undefined;
}

export function summarizeCueToolResult(name: string, output: unknown): string | null {
  if (!output || typeof output !== "object") return null;
  const out = output as Record<string, unknown>;
  if (out.duplicate === true && typeof out.previousSummary === "string") return `已跳过重复调用 · ${out.previousSummary}`;
  if (name === "queryLibrary" && Array.isArray(out.matches)) return `命中 ${out.matches.length} 部`;
  if (name === "searchTmdb" && Array.isArray(out.results)) return `找到 ${out.results.length} 部候选`;
  if (name === "checkMovieResources" || name === "checkEpisodeResources") {
    if (out.status === "found" && typeof out.count === "number") return `核实到 ${out.count} 个候选`;
    if (out.status === "empty") return "未找到匹配资源";
    if (out.status === "unconfigured") return out.sourceSetup === "connect_drive" ? "网盘尚未连接" : "尚无可用片源";
    return "尚未核实片源";
  }
  if (name === "searchPastConversations" && Array.isArray(out.hits)) return `回溯 ${out.hits.length} 条记录`;
  if (name === "webSearchMedia" && Array.isArray(out.hits)) return `检索到 ${out.hits.length} 条线索`;
  if (name === "readWebPage") return typeof out.content === "string" && out.content.length > 0 ? "已读取网页正文" : "未读到网页正文";
  if (name === "inspectDrivesAndQueue" && Array.isArray(out.drives)) {
    const active = typeof out.activeQueueCount === "number" ? out.activeQueueCount : 0;
    return `${out.drives.length} 个网盘 · ${active} 个进行中任务`;
  }
  if (name === "viewCueFile") return out.ok === true ? "已查阅记忆档案" : "未找到影伴档案";
  if (name === "manageCueFile") return out.ok === true && typeof out.changeSummary === "string" ? out.changeSummary : "档案未修改";
  if (out.status === CUE_UNVERIFIED_MEDIA) return "未找到已核实的影片，未发起确认";
  return null;
}
