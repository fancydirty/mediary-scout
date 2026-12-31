import { CUE_AUTO_RECOMMENDATIONS_PREFERENCE, isCueAutoRecommendationsEnabled } from "@media-track/workflow/sync";

/** Account setting behind 设置 → 自动选片推荐. "0" = off. Absent / anything else = on. */
export const CUE_AUTO_RECOMMENDATIONS_SETTING_KEY = CUE_AUTO_RECOMMENDATIONS_PREFERENCE;

/** The effective value. Under Mediary Sync this is already the household winner. */
export async function readCueAutoRecommendations(
  repo: { getAccountSetting(accountId: string, key: string): Promise<string | null> },
  accountId: string,
): Promise<boolean> {
  return isCueAutoRecommendationsEnabled(
    await repo.getAccountSetting(accountId, CUE_AUTO_RECOMMENDATIONS_SETTING_KEY).catch(() => null),
  );
}
