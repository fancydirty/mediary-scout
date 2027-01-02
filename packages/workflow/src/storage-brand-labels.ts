// Presentation-only entry point; does not import the storage clients or repository.
export const STORAGE_BRAND_LABELS = {
  pan115: "115 网盘",
  quark: "夸克网盘",
  uc: "UC网盘",
  guangya: "光鸭云盘",
  tianyi: "天翼云盘",
  pan123: "123网盘",
  pikpak: "PikPak 网盘",
} as const;

/** Same ordered allowlist for the Emby redirect policy and its settings UI. */
export const DIRECT_REDIRECT_PROVIDERS = [
  "pan115", "pan123", "guangya", "tianyi", "pikpak",
] as const satisfies readonly (keyof typeof STORAGE_BRAND_LABELS)[];

/** Strip trailing "网盘" / "云盘" from a drive display label ("夸克网盘" → "夸克"). */
export function shortDriveLabel(label: string): string {
  return label.replace(/\s*(?:网盘|云盘)$/, "");
}
