import { describe, expect, it, vi } from "vitest";
import {
  decideUpdateNotice,
  parseLatestRelease,
  PUBLIC_RELEASE_NOTES_PAGE,
  readR2Manifest,
  RELEASES_REPO,
  shouldCheckForUpdate,
  UPDATE_CHECK_INTERVAL_MS,
} from "../src/update-check.js";

const PAGE = "https://github.com/fancydirty/mediary-scout/releases/tag/v2026.10.02";
const DOWNLOAD = "https://github.com/fancydirty/mediary-scout/releases/download/v2026.10.02";
const asset = (name: string, url = `${DOWNLOAD}/${name}`) => ({ name, browser_download_url: url });

it("bounds the R2 manifest request with an eight-second abort signal", async () => {
  const signal = new AbortController().signal;
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
  try {
    await readR2Manifest(async (_url, init) => {
      expect(init.signal).toBe(signal);
      return Response.json({});
    });
    expect(timeout).toHaveBeenCalledWith(8_000);
  } finally {
    timeout.mockRestore();
  }
});

describe("parseLatestRelease", () => {
  it("reads a date release that has both installers and links its release page on GitHub", () => {
    expect(
      parseLatestRelease({
        tag_name: "v2026.10.02",
        html_url: "https://elsewhere.example/x",
        assets: [asset("Mediary.Scout-2026.1002.0-arm64.dmg"), asset("Mediary.Scout.Setup.2026.1002.0.exe")],
      }),
    ).toEqual({
      tag: "v2026.10.02",
      version: "2026.1002.0",
      pageUrl: PAGE,
      dmgAsset: { name: "Mediary.Scout-2026.1002.0-arm64.dmg", size: null, url: DOWNLOAD + "/Mediary.Scout-2026.1002.0-arm64.dmg" },
      exeAsset: { name: "Mediary.Scout.Setup.2026.1002.0.exe", size: null, url: DOWNLOAD + "/Mediary.Scout.Setup.2026.1002.0.exe" },
    });
  });

  it("ignores a date release until both installers are on this repo's download URL", () => {
    expect(parseLatestRelease({ tag_name: "v2026.10.02", assets: [] })).toBeNull();
    expect(parseLatestRelease({ tag_name: "v2026.10.02", assets: [asset("a.dmg")] })).toBeNull();
    expect(parseLatestRelease({ tag_name: "v2026.10.02", assets: [asset("a.exe")] })).toBeNull();
    expect(
      parseLatestRelease({
        tag_name: "v2026.10.02",
        assets: [asset("a.dmg", "https://elsewhere.example/a.dmg"), asset("a.exe", "https://elsewhere.example/a.exe")],
      }),
    ).toBeNull();
  });

  it("ignores anything that is not a date release", () => {
    for (const body of [{ tag_name: "v1.4.1" }, { tag_name: 42 }, {}, null, "v2026.10.02"]) {
      expect(parseLatestRelease(body)).toBeNull();
    }
  });

  it("allows missing or null digest while rejecting malformed digests and shares public URLs", () => {
    expect(parseLatestRelease({
      tag_name: "v2026.10.02",
      assets: [{ ...asset("a.dmg"), digest: null }, { ...asset("a.exe"), digest: undefined }],
    })).not.toBeNull();
    expect(parseLatestRelease({
      tag_name: "v2026.10.02",
      assets: [{ ...asset("a.dmg"), digest: 123 }, asset("a.exe")],
    })).toBeNull();
    expect(PUBLIC_RELEASE_NOTES_PAGE).toBe(`https://github.com/${RELEASES_REPO}/tree/main/release-notes`);
  });
});

describe("decideUpdateNotice", () => {
  const latest = parseLatestRelease({ tag_name: "v2026.10.02", assets: [asset("a.dmg"), asset("a.exe")] })!;

  it("offers a newer release, and notifies once per release", () => {
    expect(decideUpdateNotice({ latest, currentVersion: "2026.928.0", notifiedTag: null })).toEqual({
      offer: latest,
      notify: true,
    });
    expect(decideUpdateNotice({ latest, currentVersion: "2026.928.0", notifiedTag: "v2026.10.02" })).toEqual({
      offer: latest,
      notify: false,
    });
    expect(decideUpdateNotice({ latest, currentVersion: "2026.928.0", notifiedTag: "v2026.09.30" }).notify).toBe(true);
  });

  it("never offers the running release or an older one", () => {
    const none = { offer: null, notify: false };
    expect(decideUpdateNotice({ latest, currentVersion: "2026.1002.0", notifiedTag: null })).toEqual(none);
    expect(decideUpdateNotice({ latest, currentVersion: "2026.1015.0", notifiedTag: null })).toEqual(none);
    expect(decideUpdateNotice({ latest: null, currentVersion: "2026.928.0", notifiedTag: null })).toEqual(none);
  });

  it("offers the first date release to a 1.x install", () => {
    expect(decideUpdateNotice({ latest, currentVersion: "1.4.1", notifiedTag: null }).offer).toBe(latest);
  });
});

describe("shouldCheckForUpdate", () => {
  const start = Date.UTC(2026, 9, 1);

  it("checks when it never has, then once a day of wall-clock time has passed", () => {
    expect(shouldCheckForUpdate({ now: start, lastCheckedAt: null })).toBe(true);
    expect(shouldCheckForUpdate({ now: start + UPDATE_CHECK_INTERVAL_MS - 1, lastCheckedAt: start })).toBe(false);
    expect(shouldCheckForUpdate({ now: start + UPDATE_CHECK_INTERVAL_MS, lastCheckedAt: start })).toBe(true);
  });

  it("checks again when the clock went backwards", () => {
    expect(shouldCheckForUpdate({ now: start - 1000, lastCheckedAt: start })).toBe(true);
  });
});
