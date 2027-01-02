#!/usr/bin/env node
// --tag v2026.12.28 --commit <sha> --notes <file.md> --dmg <file> --exe <file> --out <empty-dir> --dry-run
// Replace --dry-run with --upload [--transport s3|wrangler] to publish.
import { readFile } from "node:fs/promises";
import { origin, publish, releaseArgs } from "./r2-publish.mjs";

const args = releaseArgs(["dmg", "exe", "notes", "commit", "previous", "verified-manifest"]);
const { tag, commit } = args;
const parts = /^v(20\d\d)\.(\d\d)\.(\d\d)(?:\.([2-9]|[1-9]\d+))?$/.exec(tag ?? "");
if (!parts || tag.length > 32 || !Number.isSafeInteger(Number(parts[4] ?? 0))) throw new Error("Invalid release tag");
const date = parts.slice(1, 4).join("-");
if (new Date(date + "T00:00:00Z").toISOString().slice(0, 10) !== date) throw new Error("Invalid release date");
const version = [parts[1], Number(parts[2] + parts[3]), parts[4] ?? "0"].join(".");
if (!/^[a-f0-9]{40}$/i.test(commit ?? "")) throw new Error("Invalid release commit");
if (!args.dmg || !args.exe) throw new Error("Expected --dmg and --exe");
const notes = await readFile(args.notes ?? "release-notes/" + tag + ".md", "utf8");
if (!/^[ \t]*[-*][ \t]+(?:新增|改进|修复)[ \t]+\S/m.test(notes)) throw new Error("Missing release notes");
const verifiedManifest = args["verified-manifest"]
  ? JSON.parse(await readFile(args["verified-manifest"], "utf8"))
  : null;

const macos = "desktop/Mediary-Scout-macOS-arm64.dmg";
const windows = "desktop/Mediary-Scout-Windows-x64.exe";
const latest = "desktop/latest.json";

function apkLink(url, dir, name) {
  if (typeof url === "string" && url.startsWith(origin + "/") && !url.includes("..") && !/\s/.test(url)) {
    const path = url.slice(origin.length + 1);
    const match = /^(mobile|tv|releases\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79})\/([a-zA-Z0-9](?:[a-zA-Z0-9_.-]|%20){0,175}\.apk)$/.exec(path);
    if (match && (match[1] === dir || (match[1].startsWith("releases/") &&
        /(?:^|[._ -])tv[._ -]/i.test(decodeURIComponent(match[2])) === (dir === "tv")))) return url;
  }
  return origin + "/" + dir + "/" + name;
}

await publish(args, tag, [
  { file: args.dmg, key: macos, max: 1024 ** 3 },
  { file: args.exe, key: windows, max: 1024 ** 3 },
], latest, ([dmgAsset, exeAsset], previous) => {
  if (previous?.version && previous.version.localeCompare(version, "en", { numeric: true }) > 0) {
    throw new Error("Refusing to downgrade the desktop release");
  }
  if (previous?.version === version && previous.commit && previous.commit.toLowerCase() !== commit.toLowerCase()) {
    throw new Error("Refusing to overwrite the same desktop version with a different commit");
  }
  const downloads = {
    macos: dmgAsset.url, windows: exeAsset.url,
    android: apkLink(previous?.downloads?.android, "mobile", "Mediary-Android-arm64.apk"),
    androidTv: apkLink(previous?.downloads?.androidTv, "tv", "Mediary-TV.apk"),
  };
  const doc = { tag, version, commit: commit.toLowerCase(), date, notes, dmgAsset, exeAsset, downloads };
  if (verifiedManifest && JSON.stringify(doc) !== JSON.stringify(verifiedManifest)) {
    throw new Error("Outgoing desktop manifest drifted from verified stage");
  }
  return { [latest]: doc };
});
