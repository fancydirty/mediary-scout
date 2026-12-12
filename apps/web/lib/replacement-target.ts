import { isCueEpisodeMessage, isCueFill, userMessageDrive, type WorkflowRepository, type WorkflowRunActivity } from "@media-track/workflow";
import { parseEpisodeCodeParts } from "./episode-ranges";

// A replacement locks the work on its first tracked season. Only the requests
// actually carried by this run can identify a target in the UI.
export async function replacementTarget(
  repository: Partial<Pick<WorkflowRepository, "listUserMessages">>,
  accountId: string,
  { title, workflowRun: run, connectedStorageId }: Pick<WorkflowRunActivity, "title" | "workflowRun"> & { connectedStorageId?: string | null | undefined },
) {
  if (run.kind !== "replace_request" || title.type === "movie" || !repository.listUserMessages ||
      (run.status !== "queued" && run.status !== "running")) return null;
  const messages = (await repository.listUserMessages({
    accountId, drive: userMessageDrive(connectedStorageId), titleKey: title.id,
  })).filter(m => run.status === "queued" ? m.status === "pending" : m.status === "processing" && m.runId === run.id);
  const first = messages[0];
  if (!first || !isCueEpisodeMessage(first) || first.episodeTags.length !== 1) return null;
  const tag = first.episodeTags[0]!;
  const fill = isCueFill(first.id);
  if (!messages.every(m => isCueEpisodeMessage(m) && m.episodeTags.length === 1 &&
      m.episodeTags[0] === tag && isCueFill(m.id) === fill)) return null;
  const { seasonNumber, episodeNumber } = parseEpisodeCodeParts(tag);
  if (!seasonNumber || !episodeNumber) return null;
  return { seasonNumber, label: `第 ${seasonNumber} 季第 ${episodeNumber} 集 · ${fill ? "补集" : "换源"}` };
}
