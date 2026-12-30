import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { publish, r2Transport } from "../scripts/r2-publish.mjs";

const env = {
  R2_ACCOUNT_ID: "c".repeat(32),
  R2_ACCESS_KEY_ID: "test-access",
  R2_SECRET_ACCESS_KEY: "test-secret",
  CLOUDFLARE_API_TOKEN: "test-token",
};
const binary = {
  key: "tv/Mediary-TV.apk",
  contentType: "application/vnd.android.package-archive",
  contentDisposition: 'attachment; filename="Mediary-TV.apk"',
  cacheControl: "public, max-age=300, must-revalidate",
  sha256: createHash("sha256").update("test").digest("hex"),
};
const archive = {
  ...binary,
  key: "releases/tv-1.0.0/Mediary-TV.apk",
  cacheControl: "public, max-age=31536000, immutable",
};

for (const mode of ["s3", "wrangler"]) {
  test(mode + " uses only the release bucket and exact metadata, reads manifests from disk, detects immutable conflicts and fails on transport errors", async () => {
    const calls = [];
    let existing;
    let failure = false;
    const remote = r2Transport(mode, env, (cmd, args, options) => {
      assert.equal(cmd, mode === "s3" ? "aws" : "wrangler");
      assert.doesNotMatch(args.join(" "), /test-access|test-secret|test-token/);
      assert.ok(args.some(arg => arg.includes("mediary-releases")));
      assert.ok(!args.some(arg => arg.includes("mediary-sync")));
      assert.ok(!args.includes("--pipe") && !args.includes("-"));
      if (mode === "s3") {
        assert.equal(options.env.AWS_ACCESS_KEY_ID, env.R2_ACCESS_KEY_ID);
        assert.equal(options.env.AWS_SECRET_ACCESS_KEY, env.R2_SECRET_ACCESS_KEY);
        assert.equal(args[args.indexOf("--endpoint-url") + 1], "https://" + env.R2_ACCOUNT_ID + ".r2.cloudflarestorage.com");
      } else {
        assert.ok(args.includes("--remote"));
        assert.equal(options.env.WRANGLER_HIDE_BANNER, "true");
      }
      if (failure) return { status: 1, stderr: "AccessDenied" };
      if (args.includes("get") || args[2]?.startsWith("s3://")) {
        const file = mode === "s3" ? args[3] : args[args.indexOf("--file") + 1];
        assert.ok(file && file !== "-");
        if (existing === undefined) {
          return {
            status: 1,
            stderr: mode === "s3"
              ? "An error occurred (404) when calling the HeadObject operation"
              : "The specified key does not exist.",
          };
        }
        writeFileSync(file, existing);
        return { status: 0, stdout: Buffer.from("noisy banner that must be ignored") };
      }
      calls.push(args);
      return { status: 0 };
    });
    assert.equal(remote.current("desktop/latest.json"), null);
    await remote.put(archive, "/release/file.apk");
    if (mode === "s3") assert.ok(calls[0].includes("--if-none-match") && calls[0].includes("*"));
    existing = "test";
    await remote.put(archive, "/release/file.apk");
    assert.equal(calls.length, 1);
    existing = "conflict";
    await assert.rejects(remote.put(archive, "/release/file.apk"), /Immutable archive conflict/);
    await remote.put(binary, "/release/file.apk");
    assert.equal(calls.length, 2);
    for (const [index, entry] of [archive, binary].entries()) {
      const args = calls[index];
      for (const [flag, expected] of [
        ["--content-type", entry.contentType],
        ["--content-disposition", entry.contentDisposition],
        ["--cache-control", entry.cacheControl],
      ]) assert.equal(args[args.indexOf(flag) + 1], expected);
    }
    existing = JSON.stringify({ downloads: { android: "link" } });
    assert.deepEqual(remote.current("desktop/latest.json"), JSON.parse(existing));
    existing = "x".repeat(16 * 1024);
    assert.throws(() => remote.current("desktop/latest.json"), /16 KiB/);
    failure = true;
    assert.throws(() => remote.current("desktop/latest.json"), /Cannot read/);
    await assert.rejects(remote.put(binary, "/release/file.apk"), /Failed to upload/);
  });
}

test("wrangler transport supports local OAuth without CLOUDFLARE_API_TOKEN and hides banners", async () => {
  const oauthEnv = { R2_ACCOUNT_ID: "d".repeat(32) };
  const remote = r2Transport("wrangler", oauthEnv, (cmd, args, options) => {
    assert.equal(cmd, "wrangler");
    assert.equal(options.env.WRANGLER_HIDE_BANNER, "true");
    assert.equal(options.env.CLOUDFLARE_ACCOUNT_ID, oauthEnv.R2_ACCOUNT_ID);
    assert.ok(args.includes("--remote"));
    assert.ok(!args.includes("--pipe"));
    return { status: 1, stderr: "The specified key does not exist." };
  });
  assert.equal(remote.current("tv/manifest.json"), null);
});

test("R2 authentication rejects invalid account IDs and missing S3 keys", () => {
  assert.throws(() => r2Transport("s3", { ...env, R2_ACCOUNT_ID: "example.org/" }));
  assert.throws(() => r2Transport("s3", { ...env, R2_ACCESS_KEY_ID: "" }));
  assert.throws(() => r2Transport("s3", { ...env, R2_SECRET_ACCESS_KEY: "" }));
  assert.throws(() => r2Transport("unknown", env));
});

test("publish() rejects installer URLs exceeding 440 characters", async t => {
  const root = mkdtempSync(join(tmpdir(), "r2-pub-url-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const apk = join(root, "a ".repeat(80) + "a.apk");
  writeFileSync(apk, "fixture");
  const out = join(root, "out");
  await assert.rejects(
    publish({ out, "dry-run": true }, "t".repeat(80), [{ file: apk, key: "tv/Mediary-TV.apk", max: 1024 }],
      "tv/manifest.json", () => ({ "tv/manifest.json": { ok: true } })),
    /440/,
  );
});

function installFakeWrangler(root) {
  const binDir = join(root, "bin");
  const logFile = join(root, "calls.jsonl");
  const script = join(binDir, "wrangler");
  writeFileSync(script, [
    "#!/usr/bin/env node",
    'const { appendFileSync } = require("node:fs");',
    'const args = process.argv.slice(2);',
    'appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, banner: process.env.WRANGLER_HIDE_BANNER }) + "\\n");',
    'const target = args[3] || "";',
    'if (args[2] === "get") {',
    '  process.stderr.write("The specified key does not exist.");',
    '  process.exit(1);',
    '}',
    'if (process.env.FAKE_FAIL_KEY && target.endsWith("/" + process.env.FAKE_FAIL_KEY)) {',
    '  process.stderr.write("simulated failure");',
    '  process.exit(1);',
    '}',
    'process.exit(0);',
  ].join("\n"), "utf8");
  chmodSync(script, 0o755);
  return { binDir, logFile };
}

test("publish() uploads to mediary-releases with manifest last, and never writes manifest when an earlier upload fails", async t => {
  const root = mkdtempSync(join(tmpdir(), "r2-pub-order-"));
  const binDir = join(root, "bin");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(binDir, { recursive: true });
  const { logFile } = installFakeWrangler(root);
  const prevPath = process.env.PATH;
  const prevAccount = process.env.R2_ACCOUNT_ID;
  const prevLog = process.env.FAKE_LOG;
  const prevFail = process.env.FAKE_FAIL_KEY;
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevAccount === undefined) delete process.env.R2_ACCOUNT_ID; else process.env.R2_ACCOUNT_ID = prevAccount;
    if (prevLog === undefined) delete process.env.FAKE_LOG; else process.env.FAKE_LOG = prevLog;
    if (prevFail === undefined) delete process.env.FAKE_FAIL_KEY; else process.env.FAKE_FAIL_KEY = prevFail;
    rmSync(root, { recursive: true, force: true });
  });
  process.env.PATH = binDir + ":" + prevPath;
  process.env.R2_ACCOUNT_ID = "a".repeat(32);
  process.env.FAKE_LOG = logFile;

  const apk = join(root, "Mediary-Test.apk");
  writeFileSync(apk, "fixture apk bytes");
  const installers = [{
    file: apk,
    key: "mobile/Mediary-Android-arm64.apk",
    max: 1024 * 1024,
    archiveKeys: ["mobile/releases/android-1.0.0/Mediary-Test.apk"],
  }];
  const manifests = () => ({
    "mobile/android-direct.json": { channel: "android-direct" },
    "mobile/manifest.json": { latestVersion: "1.0.0" },
  });

  // Failure path: fail on fixed alias -> neither json manifest is ever put.
  process.env.FAKE_FAIL_KEY = "mobile/Mediary-Android-arm64.apk";
  await assert.rejects(
    publish({ out: join(root, "fail-out"), upload: true, transport: "wrangler" }, "android-1.0.0", installers, "mobile/manifest.json", manifests),
    /Failed to upload/,
  );
  const failPuts = readFileSync(logFile, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(entry => entry.args[2] === "put");
  assert.ok(failPuts.every(entry => !entry.args[3].endsWith(".json")));

  // Success path: exact bucket mediary-releases, exact object order, primary manifest last.
  delete process.env.FAKE_FAIL_KEY;
  writeFileSync(logFile, "");
  await publish({ out: join(root, "ok-out"), upload: true, transport: "wrangler" }, "android-1.0.0", installers, "mobile/manifest.json", manifests);
  const okEntries = readFileSync(logFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(okEntries.every(entry => entry.banner === "true"));
  const okPuts = okEntries.filter(entry => entry.args[2] === "put").map(entry => entry.args[3]);
  assert.deepEqual(okPuts, [
    "mediary-releases/releases/android-1.0.0/Mediary-Test.apk",
    "mediary-releases/releases/android-1.0.0/SHA256SUMS.txt",
    "mediary-releases/mobile/releases/android-1.0.0/Mediary-Test.apk",
    "mediary-releases/mobile/Mediary-Android-arm64.apk",
    "mediary-releases/mobile/android-direct.json",
    "mediary-releases/mobile/manifest.json",
  ]);
});
