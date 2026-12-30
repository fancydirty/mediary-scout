import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import jsQR from "jsqr";
import sharp from "sharp";
import { parseLatestRelease } from "../../desktop/src/update-check";
import { linkTarget, mayOpenExternal } from "../../desktop/src/external-links";
import { fetchClientDownloads, fetchLatestDesktopRelease, fetchReleaseFeed, invalidateReleaseFeedCache } from "./release-feed-server";

vi.mock("next/server", () => ({ connection: async () => {} }));
const tag = "v2026.12.30";
const prefix = "https://github.com/fancydirty/mediary-scout/releases/download/" + tag + "/";
const names = ["Mediary.dmg", "Mediary.exe", "Mediary-ANDROID-arm64.apk", "Mediary-Android-TV.apk"];
const asset = (name: string) => ({ name, state: "uploaded", size: 1000, browser_download_url: prefix + encodeURIComponent(name) });
const response = (body: unknown) => vi.fn(async () => Response.json(body));
afterEach(() => { invalidateReleaseFeedCache(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const origin = "https://updates.mediaryscout.app";
const latest = origin + "/desktop/latest.json";
const fixed = {
  macos: origin + "/desktop/Mediary-Scout-macOS-arm64.dmg",
  windows: origin + "/desktop/Mediary-Scout-Windows-x64.exe",
  android: origin + "/mobile/Mediary-Android-arm64.apk",
  androidTv: origin + "/tv/Mediary-TV.apk",
};
const archive = origin + "/releases/" + tag + "/";
const manifest = {
  tag, version: "2026.1230.0", date: "2026-12-30", commit: "b".repeat(40), notes: "- 修复 播放",
  dmgAsset: { name: names[0]!, url: archive + names[0], size: 100, sha256: "a".repeat(64) },
  exeAsset: { name: names[1]!, url: archive + names[1], size: 200, sha256: "c".repeat(64) },
  downloads: { macos: archive + names[0], windows: archive + names[1], android: archive + names[2], androidTv: archive + names[3] },
};

it("P5.7 coalesces the official R2 lookup for the download sheet, desktop update and changelog", async () => {
  const get = vi.fn(async (url: string | Request | URL) => {
    if (url === latest) return Response.json(manifest);
    if (String(url).includes("/matching-refs/")) return Response.json([
      { ref: "refs/tags/v2026.11.29", object: { type: "commit", sha: "a".repeat(40) } },
      { ref: "refs/tags/" + tag, object: { type: "commit", sha: manifest.commit } },
    ]);
    return new Response("", { status: 404 });
  });
  const [desktop, links, feed] = await Promise.all([fetchLatestDesktopRelease(get), fetchClientDownloads(get, {}), fetchReleaseFeed(get)]);
  expect(get.mock.calls.filter(([url]) => url === latest)).toHaveLength(1);
  expect(get.mock.calls.some(([url]) => String(url).endsWith("/releases/latest"))).toBe(false);
  expect(links).toEqual(manifest.downloads);
  expect(desktop).toMatchObject({ tag, dmgUrl: links.macos, exeUrl: links.windows });
  expect(feed.map(r => r.tag)).toEqual([tag, "v2026.11.29"]);
  expect(feed[0]?.notes).toEqual([{ kind: "fix", text: "播放" }]);
  for (const url of [...Object.values(fixed), ...Object.values(links)]) {
    expect(mayOpenExternal(url, false)).toBe(true);
    expect(linkTarget(url, "http://127.0.0.1:3101")).toBe("external");
  }
});

it("P5.7 rejects paths normalized outside the installer contract and validates each platform independently", async () => {
  const bad = ["/", "/desktop/latest.json", "/desktop/a.apk", "/tv/a.dmg", "/mobile/a.exe", "/tv/nested/a.apk",
    "/mobile/../tv/file.apk", "/tv/%2e%2e/mobile/a.apk", "/tv/a%2Fb.apk", "/tv/a%5Cb.apk", "/tv/a%25b.apk",
    "/tv/a.apk?", "/tv/a.apk?key=value", "/tv/a.apk#x", "/releases/../desktop/a.exe", "/releases/tag/nested/a.exe",
    "/x/a.dmg", "/tv/a\\b.apk", "/desktop/a..b.exe", "/mobile/.apk"];
  for (const url of [...bad.map(path => origin + path), "https://x:y@updates.mediaryscout.app/mobile/x.apk",
    "https://updates.mediaryscout.app.evil.example/tv/x.apk", "http://updates.mediaryscout.app/tv/x.apk",
    "https://updates.mediaryscout.app:8443/tv/x.apk"]) expect(mayOpenExternal(url, true), url).toBe(false);
  const get = response({ ...manifest, downloads: { ...manifest.downloads, android: fixed.androidTv, windows: fixed.macos,
    macos: "https://elsewhere.example/mac.dmg" } });
  expect(await fetchClientDownloads(get, {})).toEqual({ ...fixed, androidTv: manifest.downloads.androidTv });
  expect(await fetchClientDownloads(get, { MEDIARY_DOWNLOAD_ANDROID_TV_URL: "https://mirror.test/tv.apk",
    MEDIARY_DOWNLOAD_ANDROID_URL: "https://github.com/fancydirty/mediary-scout/releases/latest" }))
    .toEqual({ ...fixed, androidTv: "https://mirror.test/tv.apk" });
});

it("P5.7 never trusts a redirected, oversized, incomplete or inconsistent desktop update", async () => {
  for (const data of [
    { ...manifest, commit: "abc" }, { ...manifest, version: "2027.101.0" }, { ...manifest, date: "2026-12-31" },
    { ...manifest, dmgAsset: { ...manifest.dmgAsset, size: 1024 ** 3 + 1 } },
    { ...manifest, exeAsset: { ...manifest.exeAsset, sha256: "e".repeat(63) } },
    { ...manifest, dmgAsset: { ...manifest.dmgAsset, url: archive + "other.dmg" } },
    { ...manifest, notes: "字".repeat(6000) },
  ]) {
    invalidateReleaseFeedCache();
    const get = response(data);
    expect(await fetchLatestDesktopRelease(get)).toBeNull();
    expect(await fetchReleaseFeed(get)).toEqual([]);
  }
  for (const status of [302, 206, 503]) {
    invalidateReleaseFeedCache();
    const get = vi.fn(async () => Response.json(manifest, { status }));
    expect(await fetchClientDownloads(get, {})).toEqual(fixed);
    expect(await fetchLatestDesktopRelease(get)).toBeNull();
  }
});

it("P5.7 falls back to GitHub only for updates and still requires one official DMG and EXE", async () => {
  await fc.assert(fc.asyncProperty(fc.shuffledSubarray([...names, "checksums.txt", "unrelated.apk"], { minLength: 6 }), async list => {
    invalidateReleaseFeedCache();
    const body = { tag_name: tag, assets: list.map(asset) };
    const get = vi.fn(async (url: string | Request | URL) => url === latest ? new Response(null, { status: 404 }) : Response.json(body));
    const [desktop, links] = await Promise.all([fetchLatestDesktopRelease(get), fetchClientDownloads(get, {})]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(links).toEqual(fixed);
    expect(desktop).toMatchObject({ tag, dmgUrl: prefix + names[0], exeUrl: prefix + names[1] });
    expect(parseLatestRelease(body)).toMatchObject({ dmgAsset: { url: desktop!.dmgUrl }, exeAsset: { url: desktop!.exeUrl } });
  }), { numRuns: 18 });
  for (const extra of [{ draft: true }, { prerelease: true }, { tag_name: "v1.2.3" },
    { assets: [...names.map(asset), asset("other.exe")] }, { assets: [asset("just.dmg")] }]) {
    invalidateReleaseFeedCache();
    const get = response({ tag_name: tag, assets: names.map(asset), ...extra });
    expect(await fetchClientDownloads(get, {})).toEqual(fixed);
    expect(await fetchLatestDesktopRelease(get)).toBeNull();
  }
});

it("P5.7 keeps the R2 changelog available without inventing an installable NAS git tag", async () => {
  const notes = [{ kind: "improve", text: "播放" }];
  const get = vi.fn(async (url: string | URL | Request) => {
    if (url === latest) return Response.json({ ...manifest, notes });
    throw new Error("GitHub offline");
  });
  expect(await fetchReleaseFeed(get)).toEqual([{ tag, date: manifest.date, commit: manifest.commit, notes, desktopOnly: true }]);
  expect(await fetchLatestDesktopRelease(get)).toMatchObject({ tag });
});

it("P5.6 accepts only the configured mirror links in Electron and never uses them for an update", async () => {
  const get = response({ tag_name: tag, assets: names.map(asset) });
  const local = "http://192.168.1.45:8080/Mediary.apk";
  const macos = "https://mirror.example.org/Mediary.dmg";
  const env = { MEDIARY_DOWNLOAD_ANDROID_URL: local, MEDIARY_DOWNLOAD_MACOS_URL: macos,
    MEDIARY_DOWNLOAD_WINDOWS_URL: "javascript:alert(1)", MEDIARY_DOWNLOAD_ANDROID_TV_URL: "https://bad:passwd@mirror.example.org/Mediary.apk" };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const links = await fetchClientDownloads(get, env);
  expect(links).toEqual({ macos, windows: fixed.windows, android: local, androidTv: fixed.androidTv });
  expect(await fetchLatestDesktopRelease(get)).toMatchObject({ dmgUrl: prefix + names[0], exeUrl: prefix + names[1] });
  for (const url of [local, macos]) {
    expect(linkTarget(url, "http://127.0.0.1:3101")).toBe("external");
    expect(mayOpenExternal(url, false)).toBe(true);
    expect(mayOpenExternal(url + "?other", false)).toBe(false);
  }
  expect(mayOpenExternal(env.MEDIARY_DOWNLOAD_WINDOWS_URL, false)).toBe(false);
  expect(mayOpenExternal(env.MEDIARY_DOWNLOAD_ANDROID_TV_URL, false)).toBe(false);
});

it("P5.6 decodes the local QR to exactly the Android link and makes no QR service request", async () => {
  const get = response({ tag_name: tag, assets: names.map(asset) });
  vi.stubGlobal("fetch", get);
  const { GET } = await import("../app/api/client-downloads/route");
  const result = await (await GET()).json();
  expect(result.androidQr).toMatch(/^data:image\/png;base64,/);
  const { data, info } = await sharp(Buffer.from(result.androidQr.split(",")[1], "base64")).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  expect(jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data).toBe(fixed.android);
  expect(result.android).toBe(fixed.android);
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith(latest, expect.objectContaining({ redirect: "error", credentials: "omit" }));
});

it("P5.6 rejects public plaintext HTTP, shorthand IPv4 and metadata IPs in Electron mirror validation", () => {
  const bad = [
    "http://evil.example.com/Mediary.apk",
    "http://127.1/Mediary.apk",
    "http://2130706433/Mediary.apk",
    "http://169.254.169.254/Mediary.apk",
    "http://100.100.100.200/Mediary.apk",
    "http://user:pass@192.168.1.45/Mediary.apk",
  ];
  for (const url of bad) {
    vi.stubEnv("MEDIARY_DOWNLOAD_ANDROID_URL", url);
    expect(mayOpenExternal(url, false)).toBe(false);
  }
  const goodLan = "http://192.168.1.45:8080/Mediary.apk";
  vi.stubEnv("MEDIARY_DOWNLOAD_ANDROID_URL", goodLan);
  expect(mayOpenExternal(goodLan, false)).toBe(true);
});

it("P5.7 uses fixed links offline and skips all lookups with four local mirrors", async () => {
  const get = vi.fn(async (): Promise<Response> => { throw Error("offline"); });
  const local = "http://192.168.1.45:8080/";
  const env = { MEDIARY_DOWNLOAD_ANDROID_URL: local + "phone.apk", MEDIARY_DOWNLOAD_ANDROID_TV_URL: local + "tv.apk",
    MEDIARY_DOWNLOAD_MACOS_URL: local + "mac.dmg", MEDIARY_DOWNLOAD_WINDOWS_URL: local + "pc.exe" };
  expect(await fetchClientDownloads(get, env)).toEqual({ macos: local + "mac.dmg", windows: local + "pc.exe", android: local + "phone.apk", androidTv: local + "tv.apk" });
  expect(get).not.toHaveBeenCalled();
  expect(await fetchClientDownloads(get, {})).toEqual(fixed);
});
