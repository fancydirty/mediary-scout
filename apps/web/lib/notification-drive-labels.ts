import type { ConnectedStorage, NotificationEvent } from "@media-track/workflow";
import { shortDriveLabel, STORAGE_BRAND_LABELS } from "@media-track/workflow/storage-brand-labels";

const brandByProvider = new Map(Object.entries(STORAGE_BRAND_LABELS).map(([provider, label]) => [provider, shortDriveLabel(label)]));
const brandByUpper = new Map([...brandByProvider.values()].map((label) => [label.toUpperCase(), label]));
const brandByFullUpper = new Map(Object.values(STORAGE_BRAND_LABELS).map((label) => [label.toUpperCase(), shortDriveLabel(label)]));
const landedReportlessKinds = new Set([
  "series_initialized", "package_initialized", "tracking_initialized",
  "episodes_restored", "tracking_completed", "replacement_done",
]);

interface DriveBrandLookups {
  driveBrandById?: ReadonlyMap<string, string>;
  driveBrandByNickname?: ReadonlyMap<string, string | null>;
}

export function buildNotificationDriveLookups(storages: readonly Pick<ConnectedStorage, "id" | "label" | "provider">[]) {
  const driveLabelById = new Map<string, string>();
  const driveBrandById = new Map<string, string>();
  const driveBrandByNickname = new Map<string, string | null>();
  for (const storage of storages) {
    const nickname = storage.label?.trim();
    const brand = brandByProvider.get(storage.provider);
    driveLabelById.set(storage.id, nickname || brand || storage.provider);
    if (!brand) continue;
    driveBrandById.set(storage.id, brand);
    if (!nickname) continue;
    // Keep the full nickname so similarly named disks like Archive网盘 and
    // Archive云盘 can still be distinguished when the report carries it.
    const prev = driveBrandByNickname.get(nickname);
    driveBrandByNickname.set(nickname, prev === undefined || prev === brand ? brand : null);
  }
  return { driveLabelById, driveBrandById, driveBrandByNickname };
}

function normalizeDriveBrand(label: string, nicknames?: ReadonlyMap<string, string | null>): string | undefined {
  const full = label.trim();
  if (!full) return undefined;
  const upper = full.toUpperCase();
  // Exact registry names identify brands even when used as another disk's nickname.
  const canonical = brandByUpper.get(upper) ?? brandByFullUpper.get(upper);
  if (canonical) return canonical;
  // resolveAccountActiveDrives supplies 品牌网盘（昵称） to the runner. Match
  // the full registry prefix, so a bare nickname like UC（备用） is still valid.
  const nicknameStart = full.indexOf("（");
  if (nicknameStart > 0 && full.endsWith("）")) {
    const brand = brandByFullUpper.get(full.slice(0, nicknameStart).trim().toUpperCase());
    if (brand) return brand;
  }
  const exact = nicknames?.get(full);
  if (exact !== undefined) return exact ?? undefined;
  // Older reports may shorten or re-case a nickname. Only use that match
  // if the shortened label maps to a single destination brand.
  const short = shortDriveLabel(full).toUpperCase();
  let match: string | undefined;
  for (const [nickname, brand] of nicknames ?? []) {
    if (shortDriveLabel(nickname).toUpperCase() !== short) continue;
    if (!brand || (match !== undefined && match !== brand)) return undefined;
    match = brand;
  }
  return match;
}

function hasReportedDestinationDrives(report: NotificationEvent["report"], nicknames?: ReadonlyMap<string, string | null>): boolean {
  return report?.driveLabels?.some((label) => Boolean(normalizeDriveBrand(label, nicknames))) ?? false;
}

export function isInitializedWithFiles(
  { kind, report }: NotificationEvent,
  nicknames?: ReadonlyMap<string, string | null>,
): boolean {
  return (kind === "series_initialized" || kind === "package_initialized" || kind === "tracking_initialized") &&
    ((report?.fileCount ?? 0) > 0 || hasReportedDestinationDrives(report, nicknames));
}

export function isReportlessLanded(item: NotificationEvent): boolean {
  return !item.report && landedReportlessKinds.has(item.kind);
}

export function hasLandedContent(item: NotificationEvent, nicknames?: ReadonlyMap<string, string | null>): boolean {
  const { kind, report } = item;
  // An actual landing is still a fact if a later leg of the same run failed.
  if (report?.newlyObtained?.some((code) => code.trim())) return true;
  const status = report?.status;
  if (
    kind === "no_coverage" || kind === "transfer_failed" || kind === "failed" ||
    status === "no_coverage" || status === "failed" || status === "retrying"
  ) return false;
  return status === "complete" || status === "acquired" || status === "replaced" || kind === "replacement_done" ||
    isInitializedWithFiles(item, nicknames) || hasReportedDestinationDrives(report, nicknames) || isReportlessLanded(item);
}

/** Resolve a landed run's destination before falling back to its original drive scope. */
export function resolveDestinationDriveLabels(item: NotificationEvent, lookups: DriveBrandLookups): string[] {
  const brands = new Set<string>();
  for (const label of item.report?.driveLabels ?? []) {
    const brand = normalizeDriveBrand(label, lookups.driveBrandByNickname);
    if (brand) brands.add(brand);
  }
  if (brands.size > 0) return [...brands];
  // Preserve the feed's legacy fallback when the report has no recognized
  // destination, including when an old nickname is no longer in the registry.
  const scoped = item.connectedStorageId ? lookups.driveBrandById?.get(item.connectedStorageId) : undefined;
  const fallback = scoped ? normalizeDriveBrand(scoped, lookups.driveBrandByNickname) : undefined;
  return fallback ? [fallback] : [];
}
