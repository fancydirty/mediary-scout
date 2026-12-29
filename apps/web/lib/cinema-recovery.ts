export type Fallback = { from: string; duration: number };
export const PROVIDER_PROMO = "该网盘暂时没有返回正片（返回了 60 秒提示视频，可能与网盘会员或播放额度有关）";

export function isProviderPromoStub(
  source: { sizeBytes: number | null; multipart?: boolean } | undefined,
  seconds: number, known: number,
) {
  if (!source || source.multipart || !(seconds > 0 && seconds <= 180)) return false;
  const bytes = source.sizeBytes ?? 0;
  return bytes >= 1024 ** 3 || (bytes >= 512 * 1024 ** 2 && known >= 900);
}

export function differentCut(previous: number, next: number) {
  return previous > 0 && next > 0 && Number.isFinite(previous) && Number.isFinite(next) &&
    Math.abs(previous - next) > Math.max(3, previous * 0.005);
}

type Edition = { storageId: string; brandLabel: string; quality: string | null;
  durationSeconds?: number | null; durationDiffSeconds?: number | null };

export function backupEdition<T extends Edition>(sources: readonly T[], excluded: ReadonlySet<string>, duration: number) {
  const choices = sources.filter(s => !excluded.has(s.storageId));
  const delta = (s: Edition) => duration && s.durationSeconds ? s.durationSeconds - duration : s.durationDiffSeconds;
  return choices.find(s => delta(s) != null && Math.abs(delta(s)!) <= Math.max(3, duration * 0.005)) ??
    choices.find(s => delta(s) == null) ?? choices[0];
}

export const switchedVersion = (from: string, source: Edition) =>
  `${from}版本已失效，已自动切换至 ${[source.brandLabel, source.quality].filter(Boolean).join(" · ")}`;
