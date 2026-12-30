import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_ID } from "./app-identity.js";
import { readLocalDevicePreferences, writeLocalDevicePreferences } from "./device-preferences.js";
import { DesktopUpdater, platformDownload, writableApp } from "./silent-update.js";
import { decideUpdateNotice, parseLatestRelease, RELEASES_LATEST_URL, type DesktopUpdateState } from "./update-check.js";
import { backupDatabase, bootOkReceiptPath, installPreparedUpdate, stopServerForUpdate, SWAP_APP } from "./update-install.js";

const exec = promisify(execFile);
const tag = "v2026.12.25";
const version = "2026.1225.0";
const prefix = "https://github.com/fancydirty/mediary-scout/releases/download/" + tag + "/";
const name = "Mediary.Scout-" + version + "-arm64.dmg";
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const dmg = Buffer.from("a small test disk image");
const sums = sha(dmg) + "  " + name + "\n";
const installer = (name: string, size = dmg.length) => ({ name, size, browser_download_url: prefix + encodeURIComponent(name) });
const exe = installer("Mediary.Scout.Setup." + version + ".exe");
const release = (asset: object, ...extra: object[]) => ({ tag_name: tag, assets: [asset, exe, ...extra] });
const mac = { ...installer(name), digest: "sha256:" + sha(dmg) };
const r2Base = "https://updates.mediaryscout.app";
const r2Latest = r2Base + "/desktop/latest.json";
const r2 = {
  tag, version, commit: "e".repeat(40), date: "2026-12-25", notes: [],
  dmgAsset: { name, size: dmg.length, url: r2Base + "/releases/" + tag + "/" + name, sha256: sha(dmg) },
  exeAsset: { name: exe.name, size: 127, url: r2Base + "/desktop/" + exe.name, sha256: "a".repeat(64) },
};
const bundle = "Mediary Scout.app";
const signer = "P8GK36YA6D";
let dir: string, target: string, execPath: string, userData: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "mediary update 影院 ' $(false)-"));
  userData = path.join(dir, "user data");
  target = path.join(dir, bundle);
  execPath = path.join(target, "Contents", "MacOS", "Mediary Scout");
  await mkdir(path.dirname(execPath), { recursive: true });
  await mkdir(userData);
});
afterEach(async () => {
  await chmod(target, 0o700).catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

function scenario(options: {
  platform?: NodeJS.Platform; packaged?: boolean; current?: string; release?: object; r2?: object;
  content?: Uint8Array; manifest?: string; redirect?: string; fail?: string;
  team?: string; sourceTeam?: string; adHoc?: boolean; appId?: string; version?: string;
} = {}) {
  const states: DesktopUpdateState[] = [];
  const stage = path.join(userData, ".desktop-updates", tag);
  const fetch = vi.fn(async (url: string, _init: RequestInit) => {
    if (url === r2Latest) return options.r2 ? Response.json(options.r2) : new Response(null, { status: 404 });
    if (url === RELEASES_LATEST_URL) return Response.json(options.release ?? release(mac));
    if (url === prefix + "SHA256SUMS.txt") return new Response(options.manifest ?? sums);
    if (options.redirect && url !== options.redirect) return new Response(null, { status: 302, headers: { location: options.redirect } });
    if (url !== mac.browser_download_url && url !== r2.dmgAsset.url && url !== options.redirect) throw new Error("unexpected URL");
    const bytes = options.content ?? dmg;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes.subarray(0, 5)));
        controller.enqueue(new Uint8Array(bytes.subarray(5)));
        controller.close();
      },
    }));
  });
  const run = vi.fn(async (file: string, args: string[], _signal?: AbortSignal) => {
    const cmd = path.basename(file);
    const arg = args[0];
    if (options.fail === cmd || options.fail === arg || options.fail === "detach-once" && arg === "detach" && args[1] !== "-force") {
      throw new Error("simulated " + cmd + " failure");
    }
    let stdout = "", stderr = "";
    if (cmd === "hdiutil" && arg === "attach") {
      expect(args.slice(0, 6)).toEqual(["attach", "-nobrowse", "-readonly", "-noverify", "-noautoopen", "-mountpoint"]);
      expect(await readFile(args.at(-1)!)).toEqual(dmg);
      await mkdir(path.join(args.at(-2)!, bundle));
    } else if (cmd === "hdiutil" && arg === "detach") {
      await rm(path.join(args.at(-1)!, bundle), { recursive: true, force: true });
    } else if (cmd === "ditto") {
      const contents = path.join(args[1]!, "Contents");
      await mkdir(contents, { recursive: true });
      await writeFile(path.join(contents, "Info.plist"), "test");
    } else if (cmd === "plutil") {
      stdout = (args[1] === "CFBundleIdentifier" ? options.appId ?? APP_ID : options.version ?? version) + "\n";
    } else if (cmd === "codesign" && arg === "-dv") {
      const active = !args.at(-1)!.includes(".desktop-updates");
      const team = active ? options.sourceTeam ?? signer : options.team ?? signer;
      stderr = "Identifier=" + APP_ID + "\nTeamIdentifier=" + team + "\n" +
        (!active && options.adHoc ? "Signature=adhoc" : "Authority=Developer ID Application: Example (" + team + ")");
    }
    return { stdout, stderr };
  });
  const updater = new DesktopUpdater({
    platform: options.platform ?? "darwin", isPackaged: options.packaged ?? true, currentVersion: options.current ?? "2026.1129.0",
    execPath, userData, fetch, run,
  }, s => states.push(s), () => {});
  return { updater, states, fetch, run, stage };
}

describe("release boundary", () => {
  it("P5.7 prefers R2 with both digests, never auto-runs the EXE and falls back only to official GitHub metadata", async () => {
    const win = scenario({ platform: "win32", r2 });
    expect(await win.updater.check()).toMatchObject({ status: "manual", reason: "unsigned", canRestartToUpdate: false,
      download: { file: "exe", url: r2.exeAsset.url } });
    expect(win.fetch.mock.calls.map(([url]) => url)).toEqual([r2Latest]);
    expect(win.run).not.toHaveBeenCalled();
    for (const bad of [{ ...r2, version: "2026.1224.0" }, { ...r2, notes: "x".repeat(16384) },
      { ...r2, exeAsset: { ...r2.exeAsset, sha256: undefined } },
      { ...r2, dmgAsset: { ...r2.dmgAsset, sha256: "1".repeat(63) } },
      { ...r2, dmgAsset: { ...r2.dmgAsset, url: mac.browser_download_url } },
      { ...r2, dmgAsset: { ...r2.dmgAsset, url: r2.dmgAsset.url.replace(tag, "v2026.12.20") } }]) {
      const check = scenario({ platform: "win32", r2: bad });
      expect(await check.updater.check()).toMatchObject({ download: { url: exe.browser_download_url } });
      expect(check.fetch.mock.calls.map(([url]) => url)).toEqual([r2Latest, RELEASES_LATEST_URL]);
    }
  });

  it("never offers or stages the public 1.x v2026.11.29 over the checked-in desktop build", async () => {
    const current = JSON.parse(await readFile(path.resolve("apps/desktop/package.json"), "utf8")).version;
    const legacy = JSON.parse(JSON.stringify(release(mac)).replaceAll(tag, "v2026.11.29").replaceAll(version, "2026.1129.0"));
    const latest = parseLatestRelease(legacy);
    expect(latest?.version).toBe("2026.1129.0");
    expect(decideUpdateNotice({ latest, currentVersion: current, notifiedTag: null })).toEqual({ offer: null, notify: false });
    const { updater, fetch, run, states } = scenario({ current, release: legacy });
    expect(await updater.check()).toMatchObject({ status: "latest", canRestartToUpdate: false });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([r2Latest, RELEASES_LATEST_URL]);
    expect(states.some(s => s.canRestartToUpdate || s.status === "downloading")).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("requires the precise tag, repository and matching safe filename, with no traversal, query or fragment", () => {
    fc.assert(fc.property(fc.string({ minLength: 1 }), suffix => {
      const url = mac.browser_download_url;
      for (const value of [url + "?" + suffix, url + "#" + suffix, prefix + "../" + suffix + "/" + name,
        url.replace(tag, "v2026.11.29"), url.replace("github.com", "github.com.example.org"), prefix + "%2e%2e%2f" + name]) {
        expect(parseLatestRelease(release({ ...mac, browser_download_url: value }))).toBeNull();
      }
    }));
    expect(parseLatestRelease(release(mac))).toMatchObject({ version, dmgAsset: { url: mac.browser_download_url,
      sha256: sha(dmg), name, size: dmg.length }, exeAsset: { url: exe.browser_download_url } });
    for (const invalid of [installer("../a.dmg"), installer("a\\b.dmg"), { ...mac, digest: "sha256:invalid" }, { ...mac, size: -1 }]) {
      expect(parseLatestRelease(release(invalid))).toBeNull();
    }
    expect(parseLatestRelease(release(mac, mac))).toBeNull();
  });

  it("never downloads an installer on Windows, in development or for an old release", async () => {
    for (const [options, status] of [[{ platform: "win32" }, "manual"], [{ packaged: false }, "idle"],
      [{ current: version }, "latest"], [{ current: "2027.101.0" }, "latest"]] as const) {
      const { updater, fetch, run } = scenario(options);
      const state = await updater.check();
      expect(state).toMatchObject({ status, canRestartToUpdate: false });
      if (status === "manual") expect(state).toMatchObject({ reason: "unsigned", download: { file: "exe", url: exe.browser_download_url } });
      expect(fetch.mock.calls.every(([url]) => url === r2Latest || url === RELEASES_LATEST_URL)).toBe(true);
      expect(run).not.toHaveBeenCalled();
      const install = vi.fn();
      await updater.apply(install);
      expect(install).not.toHaveBeenCalled();
    }
    const parsed = parseLatestRelease(release(mac))!;
    expect(platformDownload("darwin", parsed)).toEqual({ file: "dmg", url: mac.browser_download_url });
    expect(platformDownload("win32", parsed)).toEqual({ file: "exe", url: exe.browser_download_url });
    expect(platformDownload("linux", parsed)).toEqual({ file: null, url: parsed.pageUrl });
  });
});

describe.skipIf(process.platform === "win32")("signed macOS staging", () => {
  it("P5.7 streams one R2 DMG and applies the same bundle identity, Developer ID and Gatekeeper verification", async () => {
    const check = scenario({ r2 });
    expect(await check.updater.check()).toMatchObject({ status: "ready", tag, canRestartToUpdate: true });
    expect(check.fetch.mock.calls.map(([url]) => url)).toEqual([r2Latest, r2.dmgAsset.url]);
    expect(check.fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "error", credentials: "omit" });
    expect(check.fetch.mock.calls[1]?.[1]).toMatchObject({ redirect: "manual", credentials: "omit" });
    expect(check.run.mock.calls.filter(([, args]) => args.some(arg => arg.includes("anchor apple generic")))).toHaveLength(2);
    expect(check.run.mock.calls.some(([file, args]) => file === "/usr/sbin/spctl" && args.includes("execute"))).toBe(true);
    expect(check.states.some(state => state.status === "downloading" && state.percent === 100)).toBe(true);
  });

  it("P5.7 never falls through to GitHub, mounts a tampered DMG, or follows redirects once an R2 asset is chosen", async () => {
    const redirected = scenario({ r2, redirect: "https://release-assets.githubusercontent.com/assets/123" });
    expect(await redirected.updater.check()).toMatchObject({ status: "manual", reason: "verification", canRestartToUpdate: false });
    expect(redirected.updater.state.download).toBeUndefined();
    expect(redirected.fetch.mock.calls.map(([url]) => url)).toEqual([r2Latest, r2.dmgAsset.url]);
    expect(redirected.run).not.toHaveBeenCalled();
    expect(existsSync(redirected.stage)).toBe(false);

    for (const options of [{ content: Buffer.alloc(dmg.length) }, { content: dmg.subarray(1) }, { content: Buffer.concat([dmg, dmg]) }]) {
      const check = scenario({ r2, ...options });
      expect(await check.updater.check()).toMatchObject({ status: "manual", canRestartToUpdate: false });
      expect(check.fetch.mock.calls.map(([url]) => url)).toEqual([r2Latest, r2.dmgAsset.url]);
      expect(check.run).not.toHaveBeenCalled();
      expect(existsSync(check.stage)).toBe(false);
    }
    for (const options of [{ fail: "codesign" }, { fail: "spctl" }, { team: "XXXXXXXXXX" }]) {
      const check = scenario({ r2, ...options });
      expect(await check.updater.check()).toMatchObject({ status: "manual", reason: "verification", canRestartToUpdate: false });
      expect(check.updater.state.download).toBeUndefined();
      expect(existsSync(check.stage)).toBe(false);
    }
  });

  it("P5.7 preserves a verified ready R2 stage when R2 times out and falls back to an older GitHub release", async () => {
    const r2Tag = "v2026.12.28";
    const r2Version = "2026.1228.0";
    const r2New = {
      tag: r2Tag,
      version: r2Version,
      commit: "f".repeat(40),
      date: "2026-12-28",
      notes: [],
      dmgAsset: { name, size: dmg.length, url: r2Base + "/releases/" + r2Tag + "/" + name, sha256: sha(dmg) },
      exeAsset: { name: exe.name, size: 127, url: r2Base + "/desktop/" + exe.name, sha256: "a".repeat(64) },
    };
    const oldGithub = JSON.parse(JSON.stringify(release(mac)).replaceAll(tag, "v2026.11.29").replaceAll(version, "2026.1129.0"));
    let r2Available = true;
    const fetch = vi.fn(async (url: string) => {
      if (url === r2Latest) {
        if (r2Available) return Response.json(r2New);
        throw new Error("timeout");
      }
      if (url === RELEASES_LATEST_URL) return Response.json(oldGithub);
      return new Response(dmg);
    });
    const run = vi.fn(async (file: string, args: string[]) => {
      const cmd = path.basename(file);
      let stdout = "", stderr = "";
      if (cmd === "hdiutil" && args[0] === "attach") {
        await mkdir(path.join(args.at(-2)!, bundle));
      } else if (cmd === "hdiutil" && args[0] === "detach") {
        await rm(path.join(args.at(-1)!, bundle), { recursive: true, force: true });
      } else if (cmd === "ditto") {
        const contents = path.join(args[1]!, "Contents");
        await mkdir(contents, { recursive: true });
        await writeFile(path.join(contents, "Info.plist"), "test");
      } else if (cmd === "plutil") {
        stdout = (args[1] === "CFBundleIdentifier" ? APP_ID : r2Version) + "\n";
      } else if (cmd === "codesign" && args[0] === "-dv") {
        stderr = "Identifier=" + APP_ID + "\nTeamIdentifier=" + signer + "\nAuthority=Developer ID Application: Example (" + signer + ")";
      }
      return { stdout, stderr };
    });
    const updater = new DesktopUpdater({
      platform: "darwin", isPackaged: true, currentVersion: "2026.1101.0", execPath, userData, fetch, run,
    }, () => {}, () => {});
    const staged = path.join(userData, ".desktop-updates", r2Tag);

    expect(await updater.check()).toMatchObject({ status: "ready", tag: r2Tag, canRestartToUpdate: true });
    expect(existsSync(staged)).toBe(true);

    r2Available = false;
    expect(await updater.check()).toMatchObject({ status: "ready", tag: r2Tag, canRestartToUpdate: true });
    expect(existsSync(staged)).toBe(true);
  });
  it("refuses a read-only or translocated target before any artifact download", async () => {
    expect(writableApp("/Volumes/Release/" + bundle + "/Contents/MacOS/Mediary Scout")).toBeNull();
    const relocated = path.join(dir, "AppTranslocation", "id", bundle, "Contents", "MacOS", "app");
    await mkdir(path.dirname(relocated), { recursive: true });
    expect(writableApp(relocated)).toBeNull();
    if (process.getuid?.() !== 0) {
      await chmod(target, 0o555);
      const { updater, fetch } = scenario();
      expect(await updater.check()).toMatchObject({ status: "manual", reason: "location", canRestartToUpdate: false });
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  });

  it("streams once, honors the checksum manifest and validates code, team, Gatekeeper, then quarantine removal", async () => {
    const { updater, states, run, fetch, stage } = scenario({
      release: release(installer(name), installer("SHA256SUMS.txt", Buffer.byteLength(sums))),
      redirect: "https://release-assets.githubusercontent.com/assets/123", fail: "detach-once",
    });
    const [a, b] = await Promise.all([updater.check(), updater.check()]);
    expect(a).toBe(b);
    expect(a).toMatchObject({ status: "ready", canRestartToUpdate: true, tag });
    expect(JSON.stringify(a)).not.toContain(dir);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(states.some(s => s.status === "downloading" && s.percent! > 0 && s.percent! < 100)).toBe(true);
    expect(states.filter(s => s.canRestartToUpdate).map(s => s.status)).toEqual(["ready"]);
    const calls = run.mock.calls;
    expect(calls.filter(([,args]) => args[0] === "detach")).toHaveLength(2);
    expect(calls.some(([,args]) => args[0] === "detach" && args[1] === "-force")).toBe(true);
    expect(calls.some(([,args]) => args.join(" ").includes("--verify --deep --strict --verbose=2"))).toBe(true);
    expect(calls.filter(([,args]) => args.some(arg => arg.includes("anchor apple generic") && arg.includes(signer)))).toHaveLength(2);
    expect(calls.slice(-2).map(([file]) => file)).toEqual(["/usr/sbin/spctl", "/usr/bin/xattr"]);
    expect((await stat(stage)).mode & 0o777).toBe(0o700);
    expect(await readdir(stage)).toEqual([bundle]);
    const install = vi.fn(async () => {});
    await Promise.all([updater.apply(install), updater.apply(install)]);
    expect(install).toHaveBeenCalledOnce();
  });

  it("still checks Apple signatures for old releases without a digest", async () => {
    const { updater, run } = scenario({ release: release(installer(name)) });
    expect((await updater.check()).status).toBe("ready");
    expect(run.mock.calls.some(([file]) => file === "/usr/sbin/spctl")).toBe(true);
  });

  it("never mounts wrong digests, short or oversized payloads, invalid manifests, or foreign redirects", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: dmg.length - 1 }), async i => {
      const corrupted = Buffer.from(dmg);
      corrupted[i] = corrupted[i]! ^ 1;
      const { updater, run, stage } = scenario({ content: corrupted });
      expect(await updater.check()).toMatchObject({ status: "manual", canRestartToUpdate: false });
      expect(run).not.toHaveBeenCalled();
      expect(existsSync(stage)).toBe(false);
    }), { numRuns: 12 });
    for (const options of [
      { content: dmg.subarray(1) }, { content: Buffer.concat([dmg, Buffer.from("x")]) },
      { redirect: "https://release-assets.githubusercontent.com.example.org/evil" },
      { release: release(installer(name, 2 ** 31)) },
      { release: release(installer(name), installer("SHA256SUMS.txt", 3)), manifest: "bad" },
      { release: release(installer(name), installer("SHA256SUMS.txt", sums.length)), manifest: sums.replace(sha(dmg), "0".repeat(64)) },
    ]) {
      const { updater, run } = scenario(options);
      expect((await updater.check()).status).toBe("manual");
      expect(run).not.toHaveBeenCalled();
    }
  });

  it.each([{ team: "XYZABC1234" }, { sourceTeam: "not set" }, { adHoc: true }, { appId: "other.app" },
    { version: "2025.101.0" }, { fail: "spctl" }, { fail: "codesign" }, { fail: "ditto" }, { fail: "xattr" }])(
    "cleans up and suppresses direct download on failed validation %o", async options => {
      const { updater, run, stage } = scenario(options);
      const state = await updater.check();
      expect(state).toMatchObject({ status: "manual", reason: "verification", canRestartToUpdate: false });
      expect(state.download).toBeUndefined();
      expect(existsSync(stage)).toBe(false);
      expect(run.mock.calls.some(([, args]) => args[0] === "detach")).toBe(true);
      if (!("fail" in options && options.fail === "xattr")) expect(run.mock.calls.some(([f]) => f === "/usr/bin/xattr")).toBe(false);
    });

  it("distinguishes transient download failures from verification failures", async () => {
    const states: DesktopUpdateState[] = [];
    const fetch = vi.fn(async (url: string) => {
      if (url === r2Latest) return new Response(null, { status: 404 });
      if (url === RELEASES_LATEST_URL) return Response.json(release(mac));
      return new Response("upstream down", { status: 503 });
    });
    const updater = new DesktopUpdater({
      platform: "darwin", isPackaged: true, currentVersion: "2026.1129.0", execPath, userData, fetch,
    }, s => states.push(s), () => {});
    const state = await updater.check();
    expect(state).toMatchObject({ status: "manual", reason: "download", canRestartToUpdate: false,
      download: { file: "dmg", url: mac.browser_download_url } });
  });

  it("rechecks remote release metadata after ready: keeps same tag, upgrades on newer, clears on withdrawn", async () => {
    const newerTag = "v2026.12.26";
    const newerVersion = "2026.1226.0";
    const newerPrefix = "https://github.com/fancydirty/mediary-scout/releases/download/" + newerTag + "/";
    const newerName = "Mediary.Scout-" + newerVersion + "-arm64.dmg";
    const newerDmg = Buffer.from("newer release disk image bytes");
    const newerMac = { name: newerName, size: newerDmg.length,
      browser_download_url: newerPrefix + encodeURIComponent(newerName), digest: "sha256:" + sha(newerDmg) };
    const newerExe = { name: "Mediary.Scout.Setup." + newerVersion + ".exe", size: newerDmg.length,
      browser_download_url: newerPrefix + "Mediary.Scout.Setup." + newerVersion + ".exe" };
    let currentRelease: object = release(mac);
    let currentBytes = dmg;
    let downloadCount = 0;
    let currentVersion = version;
    const fetch = vi.fn(async (url: string) => {
      if (url === r2Latest) return new Response(null, { status: 404 });
      if (url === RELEASES_LATEST_URL) return Response.json(currentRelease);
      downloadCount++;
      return new Response(currentBytes);
    });
    const run = vi.fn(async (file: string, args: string[]) => {
      const cmd = path.basename(file);
      let stdout = "", stderr = "";
      if (cmd === "hdiutil" && args[0] === "attach") {
        await mkdir(path.join(args.at(-2)!, bundle));
      } else if (cmd === "hdiutil" && args[0] === "detach") {
        await rm(path.join(args.at(-1)!, bundle), { recursive: true, force: true });
      } else if (cmd === "ditto") {
        const contents = path.join(args[1]!, "Contents");
        await mkdir(contents, { recursive: true });
        await writeFile(path.join(contents, "Info.plist"), "test");
      } else if (cmd === "plutil") {
        stdout = (args[1] === "CFBundleIdentifier" ? APP_ID : currentVersion) + "\n";
      } else if (cmd === "codesign" && args[0] === "-dv") {
        stderr = "Identifier=" + APP_ID + "\nTeamIdentifier=" + signer + "\nAuthority=Developer ID Application: Example (" + signer + ")";
      }
      return { stdout, stderr };
    });
    const updater = new DesktopUpdater({
      platform: "darwin", isPackaged: true, currentVersion: "2026.1129.0", execPath, userData, fetch, run,
    }, () => {}, () => {});

    // 1. First prepare v2026.12.25
    expect(await updater.check()).toMatchObject({ status: "ready", tag, canRestartToUpdate: true });
    expect(downloadCount).toBe(1);
    const oldStage = path.join(userData, ".desktop-updates", tag);
    expect(existsSync(oldStage)).toBe(true);

    // 2. Recheck same tag -> zero re-download
    expect(await updater.check()).toMatchObject({ status: "ready", tag, canRestartToUpdate: true });
    expect(downloadCount).toBe(1);

    // 3. Newer release published -> removes old stage and prepares newer release
    currentRelease = { tag_name: newerTag, assets: [newerMac, newerExe] };
    currentBytes = newerDmg;
    currentVersion = newerVersion;
    expect(await updater.check()).toMatchObject({ status: "ready", tag: newerTag, canRestartToUpdate: true });
    expect(downloadCount).toBe(2);
    expect(existsSync(oldStage)).toBe(false);
    const newStage = path.join(userData, ".desktop-updates", newerTag);
    expect(existsSync(newStage)).toBe(true);

    // 4. Withdrawn (remote latest is now older than running) -> clears stage and returns latest
    currentRelease = { tag_name: "v2026.11.01", assets: [
      { name: "a.dmg", size: dmg.length, browser_download_url: "https://github.com/fancydirty/mediary-scout/releases/download/v2026.11.01/a.dmg" },
      { name: "a.exe", size: dmg.length, browser_download_url: "https://github.com/fancydirty/mediary-scout/releases/download/v2026.11.01/a.exe" },
    ] };
    expect(await updater.check()).toMatchObject({ status: "latest", canRestartToUpdate: false });
    expect(existsSync(newStage)).toBe(false);
  });

  it("aborts in-flight ditto on shutdown and still runs hdiutil detach without the abort signal", async () => {
    let dittoStarted!: () => void;
    const started = new Promise<void>(resolve => { dittoStarted = resolve; });
    const detachSignals: Array<AbortSignal | undefined> = [];
    const fetch = vi.fn(async (url: string) => {
      if (url === r2Latest) return new Response(null, { status: 404 });
      if (url === RELEASES_LATEST_URL) return Response.json(release(mac));
      return new Response(dmg);
    });
    const run = vi.fn(async (file: string, args: string[], signal?: AbortSignal) => {
      const cmd = path.basename(file);
      if (cmd === "hdiutil" && args[0] === "attach") {
        await mkdir(path.join(args.at(-2)!, bundle));
        return { stdout: "", stderr: "" };
      }
      if (cmd === "ditto") {
        dittoStarted();
        return await new Promise<{ stdout: string; stderr: string }>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("ditto aborted")), { once: true });
        });
      }
      if (cmd === "hdiutil" && args[0] === "detach") {
        detachSignals.push(signal);
        await rm(path.join(args.at(-1)!, bundle), { recursive: true, force: true });
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });
    const updater = new DesktopUpdater({
      platform: "darwin", isPackaged: true, currentVersion: "2026.1129.0", execPath, userData, fetch, run,
    }, () => {}, () => {});
    const pending = updater.check();
    await started;
    await updater.shutdown();
    await pending;
    expect(detachSignals).toHaveLength(1);
    expect(detachSignals[0]).toBeUndefined();
    expect(existsSync(path.join(userData, ".desktop-updates", tag))).toBe(false);
  });

  it("rechecks the verified app on click before stopping any player or server", async () => {
    const options = { team: signer };
    const { updater, stage } = scenario(options);
    expect((await updater.check()).status).toBe("ready");
    options.team = "ABC1234567";
    const install = vi.fn();
    await expect(updater.apply(install)).rejects.toThrow(/team/);
    expect(install).not.toHaveBeenCalled();
    expect(updater.state).toMatchObject({ status: "manual", canRestartToUpdate: false });
    expect(existsSync(stage)).toBe(false);
  });

  it("rejects same-tag package swaps (changed digest or size) and symlink staging replacement before apply", async () => {
    const swappedDmg = Buffer.from("replaced package with same tag!!");
    let currentRelease: object = release(mac);
    let currentBytes = dmg;
    let downloadCount = 0;
    const fetch = vi.fn(async (url: string) => {
      if (url === r2Latest) return new Response(null, { status: 404 });
      if (url === RELEASES_LATEST_URL) return Response.json(currentRelease);
      downloadCount++;
      return new Response(currentBytes);
    });
    const run = vi.fn(async (file: string, args: string[]) => {
      const cmd = path.basename(file);
      let stdout = "", stderr = "";
      if (cmd === "hdiutil" && args[0] === "attach") {
        await mkdir(path.join(args.at(-2)!, bundle));
      } else if (cmd === "hdiutil" && args[0] === "detach") {
        await rm(path.join(args.at(-1)!, bundle), { recursive: true, force: true });
      } else if (cmd === "ditto") {
        const contents = path.join(args[1]!, "Contents");
        await mkdir(contents, { recursive: true });
        await writeFile(path.join(contents, "Info.plist"), "test");
      } else if (cmd === "plutil") {
        stdout = (args[1] === "CFBundleIdentifier" ? APP_ID : version) + "\n";
      } else if (cmd === "codesign" && args[0] === "-dv") {
        stderr = "Identifier=" + APP_ID + "\nTeamIdentifier=" + signer + "\nAuthority=Developer ID Application: Example (" + signer + ")";
      }
      return { stdout, stderr };
    });
    const updater = new DesktopUpdater({
      platform: "darwin", isPackaged: true, currentVersion: "2026.1129.0", execPath, userData, fetch, run,
    }, () => {}, () => {});

    // 1. Initial verified ready.
    expect(await updater.check()).toMatchObject({ status: "ready", tag, canRestartToUpdate: true });
    expect(downloadCount).toBe(1);

    // 2. Same tag, swapped digest -> must invalidate stage and re-fetch; tampered bytes must block ready.
    currentRelease = release({ ...installer(name, swappedDmg.length), digest: "sha256:" + sha(swappedDmg) });
    currentBytes = Buffer.from("corrupted payload for swapped!!!");
    const blocked = await updater.check();
    expect(downloadCount).toBe(2);
    expect(blocked).toMatchObject({ status: "manual", reason: "verification", canRestartToUpdate: false });
    expect(blocked.download).toBeUndefined();

    // 3. Re-prepare cleanly, then swap stagedApp for a symlink before apply -> must reject before install.
    currentBytes = swappedDmg;
    expect(await updater.check()).toMatchObject({ status: "ready", tag, canRestartToUpdate: true });
    const stageApp = path.join(userData, ".desktop-updates", tag, bundle);
    const decoy = path.join(userData, "decoy.app");
    await mkdir(path.join(decoy, "Contents"), { recursive: true });
    await writeFile(path.join(decoy, "Contents", "Info.plist"), "evil");
    await rm(stageApp, { recursive: true, force: true });
    await symlink(decoy, stageApp);
    const install = vi.fn();
    await expect(updater.apply(install)).rejects.toThrow(/Invalid staging location/);
    expect(install).not.toHaveBeenCalled();
    expect(updater.state.canRestartToUpdate).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("restart boundary", () => {
  it.each([true, false])("executes real POSIX moves with quoted paths and restores the old app on failure (stage exists: %s)", async available => {
    const staged = path.join(userData, "staging", bundle);
    const receipt = bootOkReceiptPath(userData, version);
    await mkdir(path.dirname(receipt), { recursive: true });
    await writeFile(path.join(target, "old"), "old");
    if (available) {
      await mkdir(staged, { recursive: true });
      await writeFile(path.join(staged, "new"), "new");
    }
    const swap = exec("/bin/sh", ["-c", SWAP_APP, "test", "1234", target, staged, "/usr/bin/true", receipt, "20", "0.05"]);
    if (available) {
      setTimeout(() => void writeFile(receipt, "ok"), 80);
      await swap;
    } else {
      await expect(swap).rejects.toThrow();
    }
    expect(await readdir(target)).toContain(available ? "new" : "old");
    expect(existsSync(target + ".prev-1234")).toBe(false);
    expect(existsSync(staged)).toBe(false);
    expect(existsSync(receipt)).toBe(false);
  });

  it("rolls back to previous bundle and reopens old app when boot-ok receipt times out", async () => {
    const staged = path.join(userData, "timeout-stage", bundle);
    const receipt = bootOkReceiptPath(userData, version);
    const openerLog = path.join(userData, "opener.log");
    const opener = path.join(userData, "fake-open.sh");
    await mkdir(path.dirname(receipt), { recursive: true });
    await mkdir(staged, { recursive: true });
    await writeFile(path.join(target, "old"), "old");
    await writeFile(path.join(staged, "new"), "new");
    await writeFile(opener, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$OPENER_LOG"\nexit 0\n', { mode: 0o755 });
    await expect(exec("/bin/sh", ["-c", SWAP_APP, "test", "5678", target, staged, opener, receipt, "3", "0.05"], {
      env: { ...process.env, OPENER_LOG: openerLog },
    })).rejects.toThrow();
    expect(await readFile(path.join(target, "old"), "utf8")).toBe("old");
    expect(existsSync(target + ".prev-5678")).toBe(false);
    expect(existsSync(target + ".failed-5678")).toBe(false);
    const opened = (await readFile(openerLog, "utf8")).trim().split("\n");
    expect(opened).toHaveLength(2);
    expect(opened[0]).toContain(target);
    expect(opened[1]).toContain(target);
  });

  it("does not continue on a server timeout", async () => {
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); console.log('ready');setInterval(()=>{},1000)"]);
    await once(child.stdout, "data");
    try { await expect(stopServerForUpdate(child, 100)).rejects.toThrow(/及时停止/); }
    finally { child.kill("SIGKILL"); await once(child, "exit"); }
  });

  it("restores the previous bundle if the new app cannot be opened even when staged path is blocked", async () => {
    const staged = path.join(userData, "stage", bundle);
    const receipt = bootOkReceiptPath(userData, version);
    const openerLog = path.join(userData, "opener-fail.log");
    const opener = path.join(userData, "fail-open.sh");
    await mkdir(path.dirname(receipt), { recursive: true });
    await mkdir(staged, { recursive: true });
    await writeFile(path.join(target, "old"), "old");
    await writeFile(path.join(staged, "new"), "new");
    // Occupy staged path inside fake opener so moving target back to staged fails and rollback must move target to .failed-pid.
    await writeFile(opener, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$OPENER_LOG"\nif [ ! -e "$STAGED_PATH" ]; then mkdir -p "$STAGED_PATH"; fi\nexit 1\n', { mode: 0o755 });
    await expect(exec("/bin/sh", ["-c", SWAP_APP, "test", "9999", target, staged, opener, receipt, "3", "0.05"], {
      env: { ...process.env, OPENER_LOG: openerLog, STAGED_PATH: staged },
    })).rejects.toThrow();
    expect(await readFile(path.join(target, "old"), "utf8")).toBe("old");
    expect(existsSync(target + ".prev-9999")).toBe(false);
    expect(existsSync(target + ".failed-9999")).toBe(false);
    expect((await readFile(openerLog, "utf8")).trim().split("\n")).toHaveLength(2);
  });

  it("cancels installation before SIGTERM when the final playback receipt is missing", async () => {
    const { updater } = scenario();
    expect((await updater.check()).status).toBe("ready");
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"]);
    const launch = vi.fn();
    try {
      await expect(updater.apply(update => installPreparedUpdate(update, { userData, server: child, launch,
        stopPlayer: async () => { throw new Error("missing receipt"); },
      }))).rejects.toThrow(/missing receipt/);
      expect(child.killed).toBe(false);
      expect(updater.state.canRestartToUpdate).toBe(false);
      expect(launch).not.toHaveBeenCalled();
    } finally { child.kill("SIGKILL"); await once(child, "exit"); }
  });

  it.skipIf(!existsSync("/usr/bin/sqlite3"))("drains mpv, waits for SIGTERM, backs up WAL pages and only then starts the helper", async () => {
    const file = path.join(userData, "mediary.db");
    const db = new Database(file);
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>setTimeout(()=>process.exit(143),70)); console.log('ready');setInterval(()=>{},1000)"]);
    const order: string[] = [];
    try {
      db.pragma("journal_mode=WAL");
      db.pragma("wal_autocheckpoint=0");
      db.exec("CREATE TABLE positions(ticks INTEGER)");
      await once(child.stdout, "data");
      child.once("exit", () => order.push("server"));
      const { updater } = scenario();
      expect((await updater.check()).status).toBe("ready");
      await updater.apply(update => installPreparedUpdate(update, { server: child, userData,
        stopPlayer: async () => {
          expect(child.killed).toBe(false);
          db.exec("INSERT INTO positions VALUES (9223372036854775806)");
          expect((await stat(file + "-wal")).size).toBeGreaterThan(0);
          order.push("mpv");
        },
        launch: async () => {
          const output = file + ".pre-update-" + tag + ".bak";
          expect((await stat(output)).mode & 0o777).toBe(0o600);
          const copy = new Database(output, { readonly: true });
          try {
            expect(copy.prepare("SELECT CAST(ticks AS TEXT) FROM positions").pluck().get()).toBe("9223372036854775806");
            order.push("backup", "helper");
          } finally { copy.close(); }
        } }));
      expect(order).toEqual(["mpv", "server", "backup", "helper"]);
      for (const day of [26, 27, 28]) await backupDatabase(file, "v2026.12." + day);
      const backups = (await readdir(userData)).filter(f => f.endsWith(".bak")).sort();
      expect(backups).toEqual([26, 27, 28].map(day => "mediary.db.pre-update-v2026.12." + day + ".bak"));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      db.close();
    }
  });

  it.skipIf(!existsSync("/usr/bin/sqlite3"))("backs up every persisted cinema partition even when playback permit partition is undefined", async () => {
    const mainDbPath = path.join(userData, "mediary.db");
    const mainDb = new Database(mainDbPath);
    const partIdA = "a".repeat(32);
    const partIdB = "b".repeat(32);
    const partDirA = path.join(userData, "cinemas", "cinema_" + partIdA);
    const partDirB = path.join(userData, "cinemas", "cinema_" + partIdB);
    await mkdir(partDirA, { recursive: true });
    await mkdir(partDirB, { recursive: true });
    const dbA = new Database(path.join(partDirA, "cinema.sqlite"));
    const dbB = new Database(path.join(partDirB, "cinema.sqlite"));
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>process.exit(143)); console.log('ready');setInterval(()=>{},1000)"]);
    const staleReceipt = bootOkReceiptPath(userData, version);
    await mkdir(path.dirname(staleReceipt), { recursive: true });
    await writeFile(staleReceipt, "stale");
    try {
      mainDb.exec("CREATE TABLE ok(v INTEGER); INSERT INTO ok VALUES (1)");
      dbA.exec("CREATE TABLE items(name TEXT); INSERT INTO items VALUES ('alpha')");
      dbB.exec("CREATE TABLE items(name TEXT); INSERT INTO items VALUES ('beta')");
      await once(child.stdout, "data");
      const { updater } = scenario();
      expect((await updater.check()).status).toBe("ready");
      let receivedReceipt = "";
      await updater.apply(update => installPreparedUpdate(update, {
        server: child, userData, partition: undefined,
        stopPlayer: async () => {},
        launch: async (_u, receipt) => { receivedReceipt = receipt; },
      }));
      expect(receivedReceipt).toBe(staleReceipt);
      expect(existsSync(staleReceipt)).toBe(false);
      expect(existsSync(path.join(partDirA, `cinema.sqlite.pre-update-${tag}.bak`))).toBe(true);
      expect(existsSync(path.join(partDirB, `cinema.sqlite.pre-update-${tag}.bak`))).toBe(true);
      const copyA = new Database(path.join(partDirA, `cinema.sqlite.pre-update-${tag}.bak`), { readonly: true });
      try { expect(copyA.prepare("SELECT name FROM items").pluck().get()).toBe("alpha"); } finally { copyA.close(); }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      mainDb.close();
      dbA.close();
      dbB.close();
    }
  });

  it.skipIf(!existsSync("/usr/bin/sqlite3"))("aborts update before launching helper if a persisted cinema.sqlite backup fails", async () => {
    const mainDbPath = path.join(userData, "mediary.db");
    const mainDb = new Database(mainDbPath);
    const badPartDir = path.join(userData, "cinemas", "cinema_" + "c".repeat(32));
    await mkdir(path.join(badPartDir, "cinema.sqlite"), { recursive: true });
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>process.exit(143)); console.log('ready');setInterval(()=>{},1000)"]);
    const launch = vi.fn();
    try {
      mainDb.exec("CREATE TABLE ok(v INTEGER)");
      await once(child.stdout, "data");
      const { updater } = scenario();
      expect((await updater.check()).status).toBe("ready");
      await expect(updater.apply(update => installPreparedUpdate(update, {
        server: child, userData, stopPlayer: async () => {}, launch,
      }))).rejects.toThrow(/托管片库数据库路径异常/);
      expect(launch).not.toHaveBeenCalled();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      mainDb.close();
    }
  });
});

it("keeps an opt-out through restart, checks manually without assets and resumes verified downloads after re-enabling", async () => {
  const file = path.join(userData, "device-preferences.json");
  writeLocalDevicePreferences(file, { ...readLocalDevicePreferences(file), autoDownloadUpdates: false });
  const first = scenario();
  const restart = scenario();
  for (const check of [first, restart]) {
    expect(await check.updater.check()).toMatchObject({ status: "manual", reason: "preference", canRestartToUpdate: false });
    expect(check.fetch.mock.calls.map(c => c[0])).toEqual([r2Latest, RELEASES_LATEST_URL]);
    expect(check.run).not.toHaveBeenCalled();
    expect(existsSync(check.stage)).toBe(false);
  }
  writeLocalDevicePreferences(file, { ...readLocalDevicePreferences(file), autoDownloadUpdates: true });
  expect(await restart.updater.check()).toMatchObject({ status: "ready", canRestartToUpdate: true });
  expect(restart.fetch.mock.calls.map(c => c[0])).toContain(mac.browser_download_url);
});

it("refuses automatic downloads on malformed preference JSON and invokes checked() when opted out mid-download", async () => {
  const file = path.join(userData, "device-preferences.json");
  await writeFile(file, '{"autoDownloadUpdates":');
  const corrupt = scenario();
  expect(await corrupt.updater.check()).toMatchObject({ status: "manual", reason: "preference", canRestartToUpdate: false });
  expect(corrupt.fetch.mock.calls.map(c => c[0])).toEqual([r2Latest, RELEASES_LATEST_URL]);

  await writeFile(file, '{"autoDownloadUpdates":true}');
  const checked = vi.fn();
  const fetch = vi.fn(async (url: string) => {
    if (url === r2Latest) return new Response(null, { status: 404 });
    if (url === RELEASES_LATEST_URL) return Response.json(release(mac));
    updater.stopAutomaticDownload();
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(dmg);
        controller.close();
      },
    }));
  });
  const updater = new DesktopUpdater({
    platform: "darwin", isPackaged: true, currentVersion: "2026.1129.0", execPath, userData, fetch,
  }, () => {}, checked);
  expect(await updater.check()).toMatchObject({ status: "manual", reason: "preference", canRestartToUpdate: false });
  expect(checked).toHaveBeenCalledTimes(1);
  expect(checked.mock.calls[0]?.[0]?.tag).toBe(tag);
});

it("checks autoDownloadUpdates before manifest fetches, cancels in-flight checksum verification on opt-out, keeps stage on transient manifest failures, and never reuses digestless same-size stages", async () => {
  const prefFile = path.join(userData, "device-preferences.json");
  const makeRun = () => vi.fn(async (file: string, args: string[]) => {
    const cmd = path.basename(file);
    let stdout = "", stderr = "";
    if (cmd === "hdiutil" && args[0] === "attach") {
      await mkdir(path.join(args.at(-2)!, bundle));
    } else if (cmd === "hdiutil" && args[0] === "detach") {
      await rm(path.join(args.at(-1)!, bundle), { recursive: true, force: true });
    } else if (cmd === "ditto") {
      const contents = path.join(args[1]!, "Contents");
      await mkdir(contents, { recursive: true });
      await writeFile(path.join(contents, "Info.plist"), "test");
    } else if (cmd === "plutil") {
      stdout = (args[1] === "CFBundleIdentifier" ? APP_ID : version) + "\n";
    } else if (cmd === "codesign" && args[0] === "-dv") {
      stderr = "Identifier=" + APP_ID + "\nTeamIdentifier=" + signer + "\nAuthority=Developer ID Application: Example (" + signer + ")";
    }
    return { stdout, stderr };
  });

  // 1. Checksums-manifest release: initial ready -> opt out skips checksum fetch -> transient 503 keeps stage & blocks apply -> recovery reuses without re-downloading DMG -> opt-out mid-manifest aborts cleanly.
  {
    let dmgDownloads = 0;
    let sumCalls = 0;
    let sumMode: "ok" | "503" | "hang" | "bad" = "ok";
    const checksumAsset = installer("SHA256SUMS.txt", Buffer.byteLength(sums));
    const manifestRelease = release(installer(name), checksumAsset);
    let updater!: DesktopUpdater;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === r2Latest) return new Response(null, { status: 404 });
      if (url === RELEASES_LATEST_URL) return Response.json(manifestRelease);
      if (url === checksumAsset.browser_download_url) {
        sumCalls++;
        if (sumMode === "503") return new Response("unavailable", { status: 503 });
        if (sumMode === "bad") return new Response("x".repeat(Buffer.byteLength(sums)));
        if (sumMode === "hang") {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
            setTimeout(() => updater.stopAutomaticDownload(), 10);
          });
        }
        return new Response(sums);
      }
      dmgDownloads++;
      return new Response(dmg);
    });
    updater = new DesktopUpdater({
      platform: "darwin", isPackaged: true, currentVersion: "2026.1129.0", execPath, userData, fetch, run: makeRun(),
    }, () => {}, () => {});
    const stage = path.join(userData, ".desktop-updates", tag);

    writeLocalDevicePreferences(prefFile, { ...readLocalDevicePreferences(prefFile), autoDownloadUpdates: true });
    expect(await updater.check()).toMatchObject({ status: "ready", tag, canRestartToUpdate: true });
    expect(dmgDownloads).toBe(1);
    expect(sumCalls).toBe(1);

    // Opted out: must NOT fetch checksum manifest or DMG.
    writeLocalDevicePreferences(prefFile, { ...readLocalDevicePreferences(prefFile), autoDownloadUpdates: false });
    expect(await updater.check()).toMatchObject({ status: "manual", reason: "preference", canRestartToUpdate: false });
    expect(sumCalls).toBe(1);
    expect(dmgDownloads).toBe(1);
    expect(existsSync(stage)).toBe(true);

    // Re-enabled, transient 503 on manifest: keep stage on disk, refuse apply, zero DMG re-download on recovery.
    writeLocalDevicePreferences(prefFile, { ...readLocalDevicePreferences(prefFile), autoDownloadUpdates: true });
    sumMode = "503";
    expect(await updater.check()).toMatchObject({ status: "manual", reason: "download", canRestartToUpdate: false });
    expect(existsSync(stage)).toBe(true);
    const install = vi.fn();
    await updater.apply(install);
    expect(install).not.toHaveBeenCalled();

    sumMode = "ok";
    expect(await updater.check()).toMatchObject({ status: "ready", tag, canRestartToUpdate: true });
    expect(dmgDownloads).toBe(1);

    // Abort mid-manifest fetch via stopAutomaticDownload() -> manual preference, stage preserved.
    sumMode = "hang";
    expect(await updater.check()).toMatchObject({ status: "manual", reason: "preference", canRestartToUpdate: false });
    expect(existsSync(stage)).toBe(true);

    // Manifest verification failure -> stage deleted, manual verification without download link.
    sumMode = "bad";
    const badState = await updater.check();
    expect(badState).toMatchObject({ status: "manual", reason: "verification", canRestartToUpdate: false });
    expect(badState.download).toBeUndefined();
    expect(existsSync(stage)).toBe(false);
  }

  // 2. Release with NO digest and NO checksum manifest: never reuse stage solely on matching size or dual null.
  for (const size of [dmg.length, null] as const) {
    let dmgDownloads = 0;
    const noDigestRelease = release({ name, size, browser_download_url: mac.browser_download_url });
    const fetch = vi.fn(async (url: string) => {
      if (url === r2Latest) return new Response(null, { status: 404 });
      if (url === RELEASES_LATEST_URL) return Response.json(noDigestRelease);
      dmgDownloads++;
      return new Response(dmg);
    });
    const updater = new DesktopUpdater({
      platform: "darwin", isPackaged: true, currentVersion: "2026.1129.0", execPath, userData, fetch, run: makeRun(),
    }, () => {}, () => {});
    expect(await updater.check()).toMatchObject({ status: "ready", tag, canRestartToUpdate: true });
    expect(await updater.check()).toMatchObject({ status: "ready", tag, canRestartToUpdate: true });
    expect(dmgDownloads).toBe(2);
  }
});
