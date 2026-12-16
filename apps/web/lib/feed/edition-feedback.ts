import { cueTitleKey } from "@media-track/workflow/sync";
import type { CueEditionUnit } from "./edition";

/** The same decision applies while the list is open, and when updating the stored issue. */
export function hiddenByFeedback(unit: CueEditionUnit, dismissed: ReadonlySet<string>) {
  const origin = unit.evidence;
  return dismissed.has(cueTitleKey(unit)) || (origin?.kind === "seed" &&
    dismissed.has(cueTitleKey({ mediaType: origin.seedMediaType, tmdbId: origin.seedTmdbId })));
}
