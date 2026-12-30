/** Pure URL contract shared with the Web download sheet and the Electron main process. */
export const UPDATES_ORIGIN = "https://updates.mediaryscout.app";
export const DESKTOP_MANIFEST_URL = UPDATES_ORIGIN + "/desktop/latest.json";
export const CLIENT_INSTALLERS = {
  macos: UPDATES_ORIGIN + "/desktop/Mediary-Scout-macOS-arm64.dmg",
  windows: UPDATES_ORIGIN + "/desktop/Mediary-Scout-Windows-x64.exe",
  android: UPDATES_ORIGIN + "/mobile/Mediary-Android-arm64.apk",
  androidTv: UPDATES_ORIGIN + "/tv/Mediary-TV.apk",
};
type Platform = keyof typeof CLIENT_INSTALLERS;
export const INSTALLER_SUFFIX = { macos: ".dmg", windows: ".exe", android: ".apk", androidTv: ".apk" };

/** Match the original string before URL() can normalize away traversal, userinfo or backslashes. */
export function officialInstaller(value: unknown, platform?: Platform): value is string {
  if (typeof value !== "string" || value.length > 440 || !value.startsWith(UPDATES_ORIGIN + "/") ||
      value.includes("..") || /\s/.test(value)) return false;
  const path = value.slice(UPDATES_ORIGIN.length);
  const match = /^\/(desktop|mobile|tv|releases\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79})\/([a-zA-Z0-9](?:[a-zA-Z0-9_.-]|%20){0,175}\.(dmg|exe|apk))$/.exec(path);
  if (!match) return false;
  const [, dir, name, ext] = match;
  if (platform && !name!.endsWith(INSTALLER_SUFFIX[platform])) return false;
  if (dir === "desktop") return ext === "dmg" || ext === "exe";
  if (dir === "mobile" || dir === "tv") return ext === "apk" && (!platform || platform === (dir === "tv" ? "androidTv" : "android"));
  if (ext !== "apk" || !platform) return true;
  const tv = /(?:^|[._ -])tv[._ -]/i.test(decodeURIComponent(name!));
  return platform === (tv ? "androidTv" : "android");
}
