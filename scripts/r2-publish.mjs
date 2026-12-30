import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

// Each release repository must work from an independent checkout.
export const origin = "https://updates.mediaryscout.app";
const bucket = "mediary-releases";
const immutable = "public, max-age=31536000, immutable";
const MAX_URL_LENGTH = 440;
const types = {
  ".dmg": "application/x-apple-diskimage",
  ".exe": "application/vnd.microsoft.portable-executable",
  ".apk": "application/vnd.android.package-archive",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

export function releaseArgs(names) {
  const options = Object.fromEntries(["out", "tag", "transport", ...names].map(name => [name, { type: "string" }]));
  const { values } = parseArgs({ options: { ...options, "dry-run": { type: "boolean" }, upload: { type: "boolean" } } });
  if (!values.out || !!values["dry-run"] === !!values.upload) throw new Error("Specify --out DIR and exactly one of --dry-run or --upload");
  if (values.upload && values.previous) throw new Error("--previous is for offline tests only");
  return values;
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function decodeManifest(bytes) {
  if (bytes.length >= 16 * 1024) throw new Error("Manifest must be smaller than 16 KiB");
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid manifest");
  return data;
}

export function r2Transport(mode, env = process.env, run = spawnSync) {
  const account = env.R2_ACCOUNT_ID || env.CLOUDFLARE_ACCOUNT_ID;
  if (!/^[a-f0-9]{32}$/i.test(account ?? "")) throw new Error("Invalid R2_ACCOUNT_ID");
  const aws = (mode ?? (env.R2_ACCESS_KEY_ID ? "s3" : "wrangler")) === "s3";
  if (mode && !["s3", "wrangler"].includes(mode)) throw new Error("Unknown R2 transport");
  if (aws && (!env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY)) {
    throw new Error("Missing R2 credentials");
  }
  const credentials = aws
    ? {
        AWS_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
        AWS_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
        AWS_DEFAULT_REGION: "auto",
        AWS_PAGER: "",
        AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
        AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
      }
    : {
        CLOUDFLARE_ACCOUNT_ID: account,
        WRANGLER_HIDE_BANNER: "true",
      };
  const endpoint = ["--endpoint-url", "https://" + account + ".r2.cloudflarestorage.com"];
  const execute = args => run(aws ? "aws" : "wrangler", aws ? [...args, ...endpoint] : args,
    { env: { ...env, ...credentials }, maxBuffer: 64 * 1024, timeout: 20 * 60_000 });
  function read(key, file) {
    const path = bucket + "/" + key;
    const args = aws
      ? ["s3", "cp", "s3://" + path, file, "--only-show-errors"]
      : ["r2", "object", "get", path, "--remote", "--file", file];
    const result = execute(args);
    if (result.status === 0) return true;
    if (!result.error && /The specified key does not exist|NoSuchKey|\(404\).*HeadObject/i.test(String(result.stderr))) return null;
    throw new Error("Cannot read R2 object " + key);
  }
  return {
    current(key) {
      const temp = mkdtempSync(join(tmpdir(), "mediary-manifest-"));
      try {
        const file = join(temp, "manifest.json");
        if (read(key, file) === null) return null;
        return decodeManifest(readFileSync(file));
      } finally { rmSync(temp, { recursive: true, force: true }); }
    },
    async put(object, file) {
      const { key, contentType, contentDisposition, cacheControl } = object;
      const archive = cacheControl === immutable;
      // Check existing bytes directly at the bucket, never through a cached public 404.
      // A retry may resume an identical partial release, never replace an archive.
      if (archive) {
        const temp = await mkdtemp(join(tmpdir(), "mediary-archive-"));
        try {
          const existing = join(temp, "asset");
          if (read(key, existing) !== null) {
            if (await sha256(existing) !== object.sha256) throw new Error("Immutable archive conflict: " + key);
            return;
          }
        } finally { await rm(temp, { recursive: true, force: true }); }
      }
      const headers = ["--content-type", contentType, "--cache-control", cacheControl];
      if (contentDisposition) headers.push("--content-disposition", contentDisposition);
      const path = bucket + "/" + key;
      let command;
      if (!aws) {
        command = ["r2", "object", "put", path, "--remote", "--file", file];
      } else if (archive) {
        command = ["s3api", "put-object", "--bucket", bucket, "--key", key, "--body", file, "--if-none-match", "*"];
      } else {
        command = ["s3", "cp", file, "s3://" + path, "--only-show-errors"];
      }
      const result = execute([...command, ...headers]);
      if (result.error || result.status !== 0) throw new Error("Failed to upload R2 object " + key);
    },
  };
}

export async function publish(args, tag, installers, latest, manifests) {
  if (typeof tag !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(tag) || tag.includes("..")) {
    throw new Error("Invalid archive tag");
  }
  const out = resolve(args.out);
  await mkdir(out, { recursive: true });
  if (!(await lstat(out)).isDirectory() || (await readdir(out)).length) throw new Error("Use an empty output directory");
  const objects = [];
  const archiveDir = "releases/" + tag + "/";
  async function stage(key, content, cacheControl) {
    const file = join(out, key);
    await mkdir(dirname(file), { recursive: true });
    if (typeof content === "string") await writeFile(file, content, { flag: "wx" });
    else await copyFile(content.file, file, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    const size = (await lstat(file)).size;
    const digest = await sha256(file);
    const asset = { key, contentType: types[extname(key)], cacheControl, size, sha256: digest };
    if (!key.endsWith(".json")) asset.contentDisposition = 'attachment; filename="' + basename(key) + '"';
    objects.push(asset);
    return asset;
  }
  const assets = [];
  for (const { file, key, max } of installers) {
    const name = basename(file);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,175}\.(dmg|exe|apk)$/.test(name) ||
        name.includes("..") || extname(name) !== extname(key)) throw new Error("Invalid installer filename");
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size < 1 || stat.size > max) throw new Error("Invalid installer size");
    const { size, sha256 } = await stage(archiveDir + name, { file }, immutable);
    if (size !== stat.size || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Invalid staged installer");
    const url = origin + "/" + archiveDir + encodeURIComponent(name);
    if (url.length > MAX_URL_LENGTH) throw new Error("Installer URL exceeds " + MAX_URL_LENGTH + " characters");
    assets.push({ name, url, size, sha256 });
  }
  await stage(archiveDir + "SHA256SUMS.txt", assets.map(a => a.sha256 + "  " + a.name + "\n").join(""), immutable);
  for (const [i, { archiveKeys = [] }] of installers.entries()) {
    for (const aliasKey of archiveKeys) {
      if (typeof aliasKey !== "string" || aliasKey.includes("..") || extname(aliasKey) !== extname(assets[i].name)) {
        throw new Error("Invalid archive alias key");
      }
      const aliasUrl = origin + "/" + aliasKey.split("/").map(encodeURIComponent).join("/");
      if (aliasUrl.length > MAX_URL_LENGTH) throw new Error("Installer URL exceeds " + MAX_URL_LENGTH + " characters");
      const copy = await stage(aliasKey, { file: join(out, archiveDir, assets[i].name) }, immutable);
      if (copy.sha256 !== assets[i].sha256) throw new Error("Immutable alias differs from archive");
    }
  }
  for (const [i, { key }] of installers.entries()) {
    const copy = await stage(key, { file: join(out, archiveDir, assets[i].name) }, "public, max-age=300, must-revalidate");
    if (copy.sha256 !== assets[i].sha256) throw new Error("Fixed installer differs from archive");
  }
  const remote = args.upload ? r2Transport(args.transport) : null;
  const previous = args.previous ? decodeManifest(await readFile(args.previous)) : remote?.current(latest);
  const docs = manifests(assets, previous);
  if (Object.keys(docs).at(-1) !== latest) throw new Error("Publish the primary manifest last");
  for (const [key, data] of Object.entries(docs)) {
    const text = JSON.stringify(data, null, 2) + "\n";
    decodeManifest(Buffer.from(text));
    await stage(key, text, "public, max-age=60, must-revalidate");
  }
  await writeFile(join(out, "upload-plan.json"), JSON.stringify({ bucket, origin, tag, objects }, null, 2) + "\n", { flag: "wx" });
  if (remote) for (const object of objects) await remote.put(object, join(out, object.key));
  console.log((remote ? "Published " : "Prepared ") + objects.length + " objects for " + bucket + " (" + tag + ")");
}
