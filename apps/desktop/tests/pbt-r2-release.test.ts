import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parse } from "yaml";
import { CLIENT_INSTALLERS, UPDATES_ORIGIN } from "../src/release-distribution.js";
import { parseR2Release } from "../src/update-check.js";

const tag = "v2026.12.28", version = "2026.1228.0", commit = "b".repeat(40);
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "r2-desktop-")); });
afterEach(() => rmSync(dir, { force: true, recursive: true }));
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
function generate(out: string, flags: string[] = [], overrides: Record<string, string> = {}) {
  const args = { tag, commit, dmg: join(dir, "Mediary.Scout.dmg"), exe: join(dir, "Mediary.Setup.exe"),
    notes: join(dir, "notes.md"), out: join(dir, out), ...overrides };
  writeFileSync(args.dmg, "disk image");
  writeFileSync(args.exe, "installer");
  writeFileSync(args.notes, "- 修复 播放\n");
  return spawnSync(process.execPath, [resolve("scripts/publish-r2-release.mjs"), "--dry-run",
    ...Object.entries(args).flatMap(([key, val]) => ["--" + key, val]), ...flags], { encoding: "utf8" });
}
type ObjectMetadata = { key: string; contentType: string; contentDisposition?: string; cacheControl: string; size: number; sha256: string };

it("P5.7 produces a deterministic dry run whose exact bytes can be consumed by the silent updater", () => {
  for (const out of ["one", "two"]) {
    const result = generate(out);
    expect(result.status, result.stderr).toBe(0);
  }
  const read = (key: string) => readFileSync(join(dir, "one", key));
  expect(read("upload-plan.json")).toEqual(readFileSync(join(dir, "two/upload-plan.json")));
  const plan: { bucket: string; objects: ObjectMetadata[] } = JSON.parse(read("upload-plan.json").toString());
  expect(plan.bucket).toBe("mediary-releases");
  const prefix = "releases/" + tag + "/";
  expect(plan.objects.map(item => item.key)).toEqual([prefix + "Mediary.Scout.dmg", prefix + "Mediary.Setup.exe",
    prefix + "SHA256SUMS.txt", "desktop/Mediary-Scout-macOS-arm64.dmg", "desktop/Mediary-Scout-Windows-x64.exe", "desktop/latest.json"]);
  for (const item of plan.objects) {
    expect(item.sha256).toBe(sha(read(item.key)));
    expect(item.size).toBe(read(item.key).length);
    const json = item.key.endsWith(".json");
    expect(item.cacheControl).toBe(item.key.startsWith(prefix) ? "public, max-age=31536000, immutable" :
      json ? "public, max-age=60, must-revalidate" : "public, max-age=300, must-revalidate");
    expect(item.contentType).toBe(json ? "application/json; charset=utf-8" : item.key.endsWith(".dmg")
      ? "application/x-apple-diskimage" : item.key.endsWith(".exe") ? "application/vnd.microsoft.portable-executable" : "text/plain; charset=utf-8");
    expect(item.contentDisposition).toBe(json ? undefined : 'attachment; filename="' + item.key.split("/").at(-1) + '"');
  }
  const bytes = read("desktop/latest.json");
  expect(bytes.length).toBeLessThan(16 * 1024);
  const body = JSON.parse(bytes.toString());
  const expectedDownloads = {
    ...CLIENT_INSTALLERS,
    macos: UPDATES_ORIGIN + "/" + prefix + "Mediary.Scout.dmg",
    windows: UPDATES_ORIGIN + "/" + prefix + "Mediary.Setup.exe",
  };
  expect(body.downloads).toEqual(expectedDownloads);
  expect(parseR2Release(body)).toMatchObject({ tag, version, commit, date: "2026-12-28", notes: "- 修复 播放\n",
    dmgAsset: { name: "Mediary.Scout.dmg", sha256: sha("disk image"), size: 10, url: UPDATES_ORIGIN + "/" + prefix + "Mediary.Scout.dmg" },
    exeAsset: { name: "Mediary.Setup.exe", sha256: sha("installer"), size: 9, url: UPDATES_ORIGIN + "/" + prefix + "Mediary.Setup.exe" } });
  expect(read(prefix + "SHA256SUMS.txt").toString()).toEqual(sha("disk image") + "  Mediary.Scout.dmg\n" + sha("installer") + "  Mediary.Setup.exe\n");
});

it("P5.7 preserves valid existing mobile targets independently, never arbitrary pages or remote hosts", () => {
  const previous = join(dir, "previous.json");
  const android = UPDATES_ORIGIN + "/mobile/updated.apk";
  writeFileSync(previous, JSON.stringify({ downloads: { android, androidTv: "https://example.org/wrong.apk" } }));
  const result = generate("merged", ["--previous", previous]);
  expect(result.status, result.stderr).toBe(0);
  const verifiedPath = join(dir, "merged/desktop/latest.json");
  const { downloads } = JSON.parse(readFileSync(verifiedPath, "utf8"));
  const prefix = "releases/" + tag + "/";
  expect(downloads).toEqual({
    ...CLIENT_INSTALLERS,
    macos: UPDATES_ORIGIN + "/" + prefix + "Mediary.Scout.dmg",
    windows: UPDATES_ORIGIN + "/" + prefix + "Mediary.Setup.exe",
    android,
  });
  expect(generate("verified-ok", ["--previous", previous, "--verified-manifest", verifiedPath]).status).toBe(0);
  const drifted = generate("verified-drift", ["--verified-manifest", verifiedPath]);
  expect(drifted.status).toBe(1);
  expect(drifted.stderr).toMatch(/drifted from verified stage/);
});

it("P5.7 refuses to overwrite the same desktop version with a different commit", () => {
  const previous = join(dir, "previous-conflict.json");
  writeFileSync(previous, JSON.stringify({ version, commit: "a".repeat(40) }));
  const result = generate("conflict", ["--previous", previous]);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/different commit/);
});

it("P5.7 refuses invalid release inputs and ambiguous dry-run/upload flags", () => {
  for (const [index, overrides] of [{ tag: "v2026.02.29" }, { tag: "../release" }, { commit: "short" },
    { dmg: join(dir, "a..dmg") }, { exe: join(dir, "x.apk") }].entries()) {
    expect(generate("bad" + index, [], overrides).status).toBe(1);
  }
  expect(generate("badflags", ["--upload"]).status).toBe(1);
});

it("P5.7 cannot publish on tag push or bypass either desktop build", () => {
  const workflow = parse(readFileSync(".github/workflows/release-desktop.yml", "utf8"));
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
  const inputs = workflow.on.workflow_dispatch.inputs;
  expect(inputs.publish_github_release).toMatchObject({ type: "boolean", default: false });
  expect(inputs.publish_r2).toMatchObject({ type: "boolean", default: true });
  expect(inputs.dry_run).toMatchObject({ type: "boolean", default: false });
  expect(workflow.jobs.release.needs).toEqual(expect.arrayContaining(["build-macos", "build-windows"]));
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.jobs["public-release"].if).toBe("${{ inputs.publish_github_release && !inputs.dry_run && vars.MEDIARY_P6_PUBLIC_RELEASE_UNLOCKED == '1' }}");
  expect(workflow.jobs["public-release"].needs).toContain("release");
  expect(workflow.jobs.release["timeout-minutes"]).toBe(30);
  expect(workflow.jobs["public-release"]["timeout-minutes"]).toBe(30);
  const steps = Object.values<{ steps: { run?: string; uses?: string; if?: string }[] }>(workflow.jobs).flatMap(job => job.steps);
  const publish = steps.find(step => step.uses?.startsWith("softprops/action-gh-release"));
  expect(publish?.uses).toBe("softprops/action-gh-release@4b16ca36ffa01f3b44351ceb81325d21f48602d5");
  expect(publish?.if).toBe("${{ inputs.publish_github_release && !inputs.dry_run }}");
  const upload = steps.filter(step => step.run?.includes("scripts/publish-r2-release.mjs --upload"));
  expect(upload).toHaveLength(1);
  expect(upload[0]?.if).toBe("${{ inputs.publish_r2 && !inputs.dry_run }}");
  const dryRunIdx = workflow.jobs.release.steps.findIndex((step: { run?: string }) => step.run?.includes("scripts/publish-r2-release.mjs --dry-run"));
  const checkIdx = workflow.jobs.release.steps.findIndex((step: { run?: string }) => step.run?.includes("sha256sum --check SHA256SUMS.txt"));
  const uploadIdx = workflow.jobs.release.steps.findIndex((step: { run?: string }) => step.run?.includes("scripts/publish-r2-release.mjs --upload"));
  expect(dryRunIdx).toBeGreaterThanOrEqual(0);
  expect(checkIdx).toBeGreaterThan(dryRunIdx);
  expect(uploadIdx).toBeGreaterThan(checkIdx);
  // Exercise the same APK gate in a dry run, an R2-only publish, and a
  // public release. A GitHub-only condition would leave latest.json exposed.
  const apkIdx = workflow.jobs.release.steps.findIndex((step: { run?: string }) => step.run?.includes("APKSIGNER="));
  expect(apkIdx).toBeGreaterThan(checkIdx);
  expect(apkIdx).toBeLessThan(uploadIdx);
  const gate = workflow.jobs.release.steps[apkIdx];
  expect(gate.if).toBeUndefined();
  expect(gate["continue-on-error"]).toBeUndefined();
  expect(gate.run).toContain("set -euo pipefail");
  expect(gate.run).toContain("mobile/Mediary-Android-arm64.apk tv/Mediary-TV.apk");
  expect(gate.run).toContain("manifest.json");
  expect(gate.run).toContain("sha256sum --check SHA256SUMS.txt");
  expect(gate.run).toContain("verify --print-certs --verbose");
  expect(gate.run).toContain("Android Debug");
  expect(gate.env.EXPECTED_CERT_SHA256).toContain("MEDIARY_ANDROID_CERT_SHA256");
  expect(workflow.jobs.release.steps[dryRunIdx].if).toBeUndefined();
});
