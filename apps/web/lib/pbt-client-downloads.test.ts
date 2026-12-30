import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import jsQR from "jsqr";
import sharp from "sharp";
import { parseLatestRelease } from "../../desktop/src/update-check";
import { linkTarget, mayOpenExternal } from "../../desktop/src/external-links";
import { fetchClientDownloads, fetchLatestDesktopRelease, invalidateReleaseFeedCache } from "./release-feed-server";
import { PUBLIC_RELEASES_LATEST_PAGE as page } from "./release-version";

vi.mock("next/server", () => ({ connection: async () => {} }));
const tag = "v2026.12.30";
const prefix = "https://github.com/fancydirty/mediary-scout/releases/download/" + tag + "/";
const names = ["Mediary.dmg", "Mediary.exe", "Mediary-ANDROID-arm64.apk", "Mediary-Android-TV.apk"];
const asset = (name: string) => ({ name, state: "uploaded", size: 1000, browser_download_url: prefix + encodeURIComponent(name) });
const response = (body: unknown) => vi.fn(async () => Response.json(body));
afterEach(() => { invalidateReleaseFeedCache(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("P5.6 shares one official release between four downloads and the unchanged two-installer desktop contract", async () => {
  await fc.assert(fc.asyncProperty(fc.shuffledSubarray([...names, "checksums.txt", "unrelated.apk"], { minLength: 6 }), async list => {
    invalidateReleaseFeedCache();
    const body = { tag_name: tag, assets: list.map(asset) };
    const get = response(body);
    const [desktop, links] = await Promise.all([fetchLatestDesktopRelease(get), fetchClientDownloads(get, {})]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(links).toEqual({ macos: prefix + names[0], windows: prefix + names[1], android: prefix + names[2], androidTv: prefix + names[3] });
    expect(desktop).toEqual({ tag, pageUrl: page.replace("latest", "tag/" + tag), dmgUrl: links.macos, exeUrl: links.windows });
    expect(parseLatestRelease(body)).toMatchObject({ dmgAsset: { url: links.macos }, exeAsset: { url: links.windows } });
    expect(Object.values(links).every(url => mayOpenExternal(url, false))).toBe(true);
  }), { numRuns: 18 });
});

it("P5.6 falls back independently when an upload is missing, duplicated, incomplete or not an official URL", async () => {
  const body = { tag_name: tag, assets: [asset("a.dmg"), asset("b.dmg"), asset("tv.apk"), { ...asset("android.apk"), state: "starter" },
    { ...asset("a.exe"), browser_download_url: "https://example.org/a.exe" }] };
  const get = response(body);
  expect(await fetchClientDownloads(get, {})).toEqual({ macos: page, windows: page, android: page, androidTv: prefix + "tv.apk" });
  expect(await fetchLatestDesktopRelease(get)).toBeNull();
  expect(parseLatestRelease(body)).toBeNull();
  for (const extra of [{ draft: true }, { prerelease: true }, { tag_name: "v1.2.3" }]) {
    invalidateReleaseFeedCache();
    const fetcher = response({ tag_name: tag, assets: names.map(asset), ...extra });
    expect(Object.values(await fetchClientDownloads(fetcher, {}))).toEqual([page, page, page, page]);
    expect(await fetchLatestDesktopRelease(fetcher)).toBeNull();
  }
});

it("P5.6 keeps the desktop success TTL while the download sheet can pick up a late APK", async () => {
  let published = names.slice(0, 2);
  const get = vi.fn(async () => Response.json({ tag_name: tag, assets: published.map(asset) }));
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    expect(await fetchLatestDesktopRelease(get)).toMatchObject({ tag });
    expect((await fetchClientDownloads(get, {})).android).toBe(page);
    published = names;
    clock.mockReturnValue(start + 5 * 60 * 1000);
    expect(await fetchLatestDesktopRelease(get)).toMatchObject({ tag });
    expect(get).toHaveBeenCalledTimes(1);
    expect((await fetchClientDownloads(get, {})).android).toBe(prefix + names[2]);
    expect(get).toHaveBeenCalledTimes(2);
  } finally { clock.mockRestore(); }
});

it("P5.6 accepts only the configured mirror links in Electron and never uses them for an update", async () => {
  const get = response({ tag_name: tag, assets: names.map(asset) });
  const local = "http://192.168.1.45:8080/Mediary.apk";
  const macos = "https://mirror.example.org/Mediary.dmg";
  const env = { MEDIARY_DOWNLOAD_ANDROID_URL: local, MEDIARY_DOWNLOAD_MACOS_URL: macos,
    MEDIARY_DOWNLOAD_WINDOWS_URL: "javascript:alert(1)", MEDIARY_DOWNLOAD_ANDROID_TV_URL: "https://bad:passwd@mirror.example.org/Mediary.apk" };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const links = await fetchClientDownloads(get, env);
  expect(links).toEqual({ macos, windows: prefix + names[1], android: local, androidTv: prefix + names[3] });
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
  expect(jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data).toBe(prefix + names[2]);
  expect(result.android).toBe(prefix + names[2]);
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith("https://api.github.com/repos/fancydirty/mediary-scout/releases/latest", expect.anything());
});

it("P5.6 tightens APK platform matching and protects valid desktop cache on failed APK retry", async () => {
  const tricky = [
    ...names.slice(0, 2),
    "Mediary-Android-notv.apk",
    "Mediary-AndroidAuto.apk",
    "Mediary-tvOS.apk",
    "Mediary-Android_tv_arm64.apk",
  ];
  const get = response({ tag_name: tag, assets: tricky.map(asset) });
  expect(await fetchClientDownloads(get, {})).toEqual({
    macos: prefix + names[0],
    windows: prefix + names[1],
    android: prefix + "Mediary-Android-notv.apk",
    androidTv: prefix + "Mediary-Android_tv_arm64.apk",
  });

  invalidateReleaseFeedCache();
  let fail = false;
  const flaky = vi.fn(async () => fail ? new Response("rate limited", { status: 403 }) : Response.json({ tag_name: tag, assets: names.slice(0, 2).map(asset) }));
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    expect(await fetchLatestDesktopRelease(flaky)).toMatchObject({ tag });
    fail = true;
    clock.mockReturnValue(start + 5 * 60 * 1000);
    // APK retry fails with 403, yet the still-valid 1h desktop cache stays intact.
    const downloads = await fetchClientDownloads(flaky, {});
    expect(downloads.macos).toBe(prefix + names[0]);
    expect(downloads.windows).toBe(prefix + names[1]);
    expect(downloads.android).toBe(page);
    expect(await fetchLatestDesktopRelease(flaky)).toMatchObject({ dmgUrl: prefix + names[0], exeUrl: prefix + names[1] });
    expect(flaky).toHaveBeenCalledTimes(2);
  } finally { clock.mockRestore(); }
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

it("P5.6 uses the public page offline and skips GitHub entirely with four local mirrors", async () => {
  const get = vi.fn(async (): Promise<Response> => { throw Error("offline"); });
  const local = "http://192.168.1.45:8080/";
  const env = { MEDIARY_DOWNLOAD_ANDROID_URL: local + "phone.apk", MEDIARY_DOWNLOAD_ANDROID_TV_URL: local + "tv.apk",
    MEDIARY_DOWNLOAD_MACOS_URL: local + "mac.dmg", MEDIARY_DOWNLOAD_WINDOWS_URL: local + "pc.exe" };
  expect(await fetchClientDownloads(get, env)).toEqual({ macos: local + "mac.dmg", windows: local + "pc.exe", android: local + "phone.apk", androidTv: local + "tv.apk" });
  expect(get).not.toHaveBeenCalled();
  expect(Object.values(await fetchClientDownloads(get, {}))).toEqual([page, page, page, page]);
});
