export function parseDisplaySeasonNumber(seasonLabel: string | null | undefined, fallbackText?: string): number | null {
  const label = seasonLabel?.trim();
  if (label) {
    const match = /^(?:第\s*(\d+)\s*季|(?:s|season\s*)(\d+))$/i.exec(label);
    return match ? Number(match[1] ?? match[2]) : null;
  }
  const matches = [...(fallbackText ?? "").matchAll(/第\s*(\d+)\s*季/g)];
  return matches.length === 1 ? Number(matches[0]?.[1]) : null;
}

export function parseEpisodeCodeParts(rawCode: string): {
  seasonNumber: number | null;
  episodeNumber: number | null;
} {
  const trimmed = rawCode.trim();
  const sxe = /^S(\d+)E(\d+)$/i.exec(trimmed) ?? /^(\d+)x(\d+)$/i.exec(trimmed);
  if (sxe) return { seasonNumber: Number(sxe[1]), episodeNumber: Number(sxe[2]) };
  const trailing = /(\d+)$/.exec(trimmed);
  return { seasonNumber: null, episodeNumber: trailing ? Number(trailing[1]) : null };
}

export function reportedMissingEpisodes(report?: { realMissing?: readonly string[]; stillMissing?: readonly string[] }): readonly string[] {
  return report?.realMissing ?? report?.stillMissing ?? [];
}

/** Keep the season prefix when the enclosing label does not already say it. */
export function formatDisplayEpisodeCode(rawCode: string, knownSeasonNumber: number | null): string {
  const { seasonNumber, episodeNumber } = parseEpisodeCodeParts(rawCode);
  if (episodeNumber === null || !Number.isFinite(episodeNumber)) return rawCode.trim();
  const episode = `E${String(episodeNumber).padStart(2, "0")}`;
  return seasonNumber === null || seasonNumber === knownSeasonNumber
    ? episode
    : `S${String(seasonNumber).padStart(2, "0")}${episode}`;
}

/**
 * Collapse contiguous episode codes ("E01" through "E164" → "E01–E164").
 * Explicit season prefixes survive; a range must never cross seasons.
 */
export function collapseToRanges(codes: readonly string[]): string[] {
  const sorted = codes
    .map((code) => ({ code, ...parseEpisodeCodeParts(code) }))
    .filter((entry): entry is typeof entry & { episodeNumber: number } => Number.isFinite(entry.episodeNumber))
    .sort((a, b) => (a.seasonNumber ?? -1) - (b.seasonNumber ?? -1) || a.episodeNumber - b.episodeNumber);

  const ranges: string[] = [];
  let start = sorted[0];
  let end = start;
  for (const entry of sorted.slice(1)) {
    if (end && entry.seasonNumber === end.seasonNumber) {
      if (entry.episodeNumber === end.episodeNumber) continue;
      if (entry.episodeNumber === end.episodeNumber + 1) {
        end = entry;
        continue;
      }
    }
    if (start && end) ranges.push(start === end ? start.code : `${start.code}–${end.code}`);
    start = end = entry;
  }
  if (start && end) ranges.push(start === end ? start.code : `${start.code}–${end.code}`);
  return ranges;
}
