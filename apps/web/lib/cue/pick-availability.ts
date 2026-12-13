import { isUserVisibleWorkflowKind, type WorkflowRepository } from "@media-track/workflow";
import { playbackMode } from "../playback-mode";
import { createDetailSourceInventory, loadDetailEpisodeCopies } from "../library-catalog";
import type { CueChoiceCardItem, CueUIMessage } from "./shared";
import { cueMediaKey } from "./turn-guard";

// One account-scoped read for a reply or a history page. Never mint or retain
// playback URLs, tokens, drive names or file IDs in conversation history.
export async function updateCueAvailability(
  repo: WorkflowRepository, accountId: string, choices: CueChoiceCardItem[], allowProxyStreams: boolean,
) {
  if (!choices.length) return;
  const keys = new Set(choices.map(cueMediaKey));
  const scope = { accountId, connectedStorageId: null };
  const [states, active, mode] = await Promise.all([
    repo.listTrackedSeasonStates(scope), repo.listActiveWorkflowRuns(scope), playbackMode(repo, allowProxyStreams),
  ]);
  const enabled = mode !== "off";
  const tracked = states.filter(({ title }) => keys.has(cueMediaKey({ tmdbId: title.tmdbId, mediaType: title.type })));
  const busy = new Set(active.filter(r => isUserVisibleWorkflowKind(r.workflowRun.kind)).map(({ title }) => cueMediaKey({ tmdbId: title.tmdbId, mediaType: title.type })));
  const [storages, copies] = enabled && tracked.length ? await Promise.all([
    repo.listConnectedStorages(accountId), loadDetailEpisodeCopies(repo, tracked.map(t => t.season.id)),
  ]) : [[], []];
  const results = new Map<string, { inLibrary: boolean; playable: boolean; acquiring: boolean }>();
  for (const item of choices) {
    const key = cueMediaKey(item);
    if (!results.has(key)) {
      const isMovie = item.mediaType === "movie";
      const rows = tracked.filter(t => t.title.tmdbId === item.tmdbId && (t.title.type === "movie") === isMovie);
      let playable = false;
      if (enabled && rows.length) {
        const ids = new Set(rows.map(t => t.season.id));
        const inventory = createDetailSourceInventory({ trackedStates: rows, isMovie, driveOrderRaw: null, storages,
          copies: copies.filter(c => ids.has(c.trackedSeasonId)), allowProxyStreams });
        const available = (code: string) => inventory.badgesFor(code).some(b => b.playable);
        playable = isMovie ? available("MOVIE") : rows.some(row => row.episodes.some(ep => available(ep.episodeCode)));
      }
      results.set(key, { inLibrary: !!rows.length, playable, acquiring: busy.has(key) });
    }
    Object.assign(item, results.get(key));
  }
}

export async function refreshCueHistoryChoices(
  repo: WorkflowRepository, accountId: string, messages: CueUIMessage[], allowProxyStreams: boolean,
) {
  const choices: CueChoiceCardItem[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.type !== "tool-presentMediaChoices" || part.state !== "output-available") continue;
      const output = part.output as { choices?: CueChoiceCardItem[] } | undefined;
      if (!Array.isArray(output?.choices)) continue;
      for (const item of output.choices) if (item && Number.isSafeInteger(item.tmdbId)) choices.push(item);
    }
  }
  // Old snapshots remain readable when a drive or the library cannot be
  // checked. In that case only the detail link is safe to show.
  try {
    await updateCueAvailability(repo, accountId, choices, allowProxyStreams);
  } catch {
    for (const item of choices) item.playable = undefined;
  }
}
