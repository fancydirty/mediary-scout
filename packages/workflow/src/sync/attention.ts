/** An order carrier alone does not imply a user-selected destination. */
export interface AttentionScope {
  intent?: "replace" | "explicit";
  requestedAt?: number;
  targetSeasons?: readonly number[];
  episodeTags?: readonly string[];
  /** This resolution depends on the reader's local access to a copy.
   * A withdrawal or a superseding request is unconditional instead. */
  resolvedByInventory?: true;
}
export type AttentionDemand = AttentionScope & {
  titleKey: string | null; driveKey: string | null; seasonNumber: number | null; createdAt: string;
};
export type PlayableUnit = { season: number; episode: number; driveKey: string; recordedAt: number };
export type AiredSeason = { season: number; aired: number; excluded?: ReadonlySet<number> };

/** Only pass locally playable, physically present copies. Unknown dates are
 * acceptable for an ordinary gap, never as proof of a replacement. */
export function demandMet(item: AttentionDemand, copies: readonly PlayableUnit[], seasons: readonly AiredSeason[]) {
  if (!item.titleKey || !copies.length) return false;
  const constrained = item.intent === "replace" || item.intent === "explicit";
  if (constrained && !item.driveKey) return false;
  const since = item.requestedAt ?? Date.parse(item.createdAt);
  const eligible = copies.filter(c => !constrained || c.driveKey === item.driveKey);
  const fresh = (copy: PlayableUnit) => !constrained || Number.isFinite(copy.recordedAt) && copy.recordedAt >= since;
  if (item.titleKey.startsWith("movie:")) return eligible.some(c => c.season === 1 && c.episode === 1 && fresh(c));
  if (item.episodeTags?.length) return item.episodeTags.every(code => {
    const parts = /^S(\d+)E(\d+)$/.exec(code);
    return parts && eligible.some(c => c.season === Number(parts[1]) && c.episode === Number(parts[2]) && fresh(c));
  });
  const scope = item.targetSeasons?.length ? item.targetSeasons : item.seasonNumber == null ? null : [item.seasonNumber];
  const targets = seasons.filter(s => scope ? scope.includes(s.season) : s.season > 0);
  if (scope?.some(n => !targets.some(s => s.season === n))) return false;
  let required = 0, changed = false;
  for (const { season, aired, excluded } of targets) {
    if (aired <= 0) {
      if (!scope) continue;
      return false;
    }
    if (aired > eligible.length + (excluded?.size ?? 0)) return false;
    const available = new Set<number>();
    for (const c of eligible) if (c.season === season && c.episode > 0 && c.episode <= aired && !excluded?.has(c.episode)) {
      available.add(c.episode);
      if (fresh(c)) changed = true;
    }
    for (let n = 1; n <= aired; n++) {
      if (excluded?.has(n)) continue;
      required++;
      if (!available.has(n)) return false;
    }
  }
  return required > 0 && changed;
}

export function attentionScope(row: Record<string, unknown>): AttentionScope {
  const intent = row.intent === "replace" || row.intent === "explicit" ? row.intent : undefined;
  return {
    ...(intent && { intent }),
    ...(typeof row.requestedAt === "number" && Number.isSafeInteger(row.requestedAt) && row.requestedAt > 0 && { requestedAt: row.requestedAt }),
    ...(row.resolvedByInventory === true && { resolvedByInventory: true as const }),
    ...(Array.isArray(row.targetSeasons) && row.targetSeasons.length <= 200 &&
        row.targetSeasons.every(x => Number.isSafeInteger(x) && x >= 0) && { targetSeasons: row.targetSeasons }),
    ...(Array.isArray(row.episodeTags) && row.episodeTags.length <= 200 &&
        row.episodeTags.every(x => typeof x === "string" && /^(MOVIE|S\d{1,4}E\d{1,5})$/.test(x)) && { episodeTags: row.episodeTags }),
  };
}
