#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, watch } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "acorn";
import { analyze } from "eslint-scope";
import { build } from "tsdown";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const MOBILE_ROOT = "/Volumes/ssd/projects/mediary-mobile";
const DEFAULT_OUT = join(MOBILE_ROOT, "vendor/mediary-core");
const MARKER = ".mediary-core-target";
const PUBLICATION = ".mediary-core-publication";
const LOCK = ".mediary-core-lock";
const LOCK_NAME = /^\.mediary-core-lock(?:-[a-f0-9-]{36})?$/;
const MANIFEST = "BUILD_INFO.json";
const GENERATOR = "@mediary/core-exporter";
const SCHEMA_VERSION = 1;
const CORE_PATHS = ["packages/workflow", "workers/mediary-sync/schema.sql", "workers/mediary-sync/src", "scripts/export-mobile-core.mjs"];
const SENTINEL = "__MEDIARY_CORE_TESTING_ONLY_DO_NOT_SHIP__";
const LIMIT = 600 * 1024;
const FILES = { sync: "sync/index.ts", "direct-play": "direct-play/index.ts", testing: "mobile-testing/index.ts" };
const banned = new Set(["Buffer", "process", "require", "__dirname", "__filename", "global"]);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const slash = path => path.split(sep).join("/");
const manifestShape = info => info?.generator === GENERATOR && info.schemaVersion === SCHEMA_VERSION &&
  info.files && typeof info.files === "object" && !Array.isArray(info.files);
const differences = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(name => a[name] !== b[name]);

/** Returns the relative imports (including re-exports) after verifying the AST. */
export function assertPortableJavaScript(code, file, { testing = false } = {}) {
  const fail = why => { throw new Error(`${file}: ${why}`); };
  if (!testing && code.includes(SENTINEL)) fail("testing sentinel in portable output");
  const ast = parse(code, { sourceType: "module", ecmaVersion: 2020, ranges: true });
  const imports = new Set();
  const member = node => node.computed ? node.property.value : node.property.name;
  const globals = new Set(["globalThis", "global", "window", "self"]);
  function globalName(node) {
    if (node.type === "Identifier") return node.name;
    if (node.type === "MemberExpression" && globals.has(node.object.name)) return member(node);
    return undefined;
  }
  const lookbehind = pattern => typeof pattern === "string" && (pattern.includes("(?<=") || pattern.includes("(?<!"));
  function checkImport(source) {
    if (source.type !== "Literal" || typeof source.value !== "string" || !/^\.\.?\//.test(source.value)) {
      fail(`external or nonliteral import (${source.raw ?? source.type})`);
    }
    if (!testing && source.value.endsWith("/testing.js")) fail("testing entry imported by portable output");
    imports.add(source.value);
  }
  function visit(node) {
    if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration", "ImportExpression"].includes(node.type) && node.source) {
      checkImport(node.source);
    }
    if (!testing) {
      if (node.type === "MetaProperty") fail("import.meta is unavailable on Hermes");
      const checkMember = (object, name) => {
        if (globalName(object) === "AbortSignal" && (name === "timeout" || name === "any")) fail(`AbortSignal.${name} is unavailable on Hermes`);
        if (globals.has(object.name) && banned.has(name)) fail(`non-portable global ${name}`);
      };
      if (node.type === "MemberExpression") checkMember(node.object, member(node));
      const pattern = node.type === "VariableDeclarator" ? node.id : node.type === "AssignmentExpression" ? node.left : undefined;
      const source = node.init ?? node.right;
      if (pattern?.type === "ObjectPattern" && source) {
        for (const property of pattern.properties) if (property.type === "Property") {
          checkMember(source, property.key.value ?? (property.computed ? undefined : property.key.name));
        }
      }
      if (lookbehind(node.regex?.pattern) || ((node.type === "CallExpression" || node.type === "NewExpression") &&
          globalName(node.callee) === "RegExp" && lookbehind(node.arguments[0]?.value))) fail("regex lookbehind is unavailable on Hermes");
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) visit(item);
      } else if (child?.type) visit(child);
    }
  }
  visit(ast);
  if (!testing) {
    const scope = analyze(ast, { sourceType: "module", ecmaVersion: 2020 });
    for (const { identifier } of scope.globalScope.through) if (banned.has(identifier.name)) fail(`free identifier ${identifier.name}`);
  }
  return imports;
}

async function stat(path) {
  return lstat(path).catch(error => { if (error.code === "ENOENT") return null; throw error; });
}

async function canonical(path) {
  if (await stat(path)) return realpath(path);
  const parent = dirname(path);
  return join(await canonical(parent), relative(parent, path));
}

const inTarget = (path, root) => path === root || path.startsWith(`${root}${sep}`);
async function targetDir(raw, check) {
  const requested = resolve(raw);
  const path = await canonical(requested);
  const marker = await stat(join(path, MARKER));
  if (marker && !marker.isFile()) throw new Error(`Invalid ${MARKER} in ${path}`);
  // Check both spellings: a symlink under the mobile vendor tree must not
  // grant permission to write into an unrelated directory outside that tree.
  if (!marker && !(inTarget(requested, DEFAULT_OUT) && inTarget(path, DEFAULT_OUT) && (await stat(MOBILE_ROOT))?.isDirectory())) {
    throw new Error(`Refusing unmarked mobile export target ${path} (missing ${MARKER})`);
  }
  if (check && !marker) throw new Error(`Mobile export has not been generated at ${path}`);
  return { requested, path, marker };
}

class ExportBusyError extends Error {
  constructor() { super("Mobile core export is locked by another publisher"); }
}

async function lockOwner(path) {
  const entry = await stat(path);
  if (!entry) return null;
  if (!entry.isFile()) throw new ExportBusyError();
  let owner;
  try { owner = JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    if (error instanceof SyntaxError) throw new ExportBusyError();
    throw error;
  }
  if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1 || typeof owner.token !== "string" || !/^[a-f0-9-]{36}$/.test(owner.token)) {
    throw new ExportBusyError();
  }
  return owner;
}

async function acquireLock(path) {
  const owner = { pid: process.pid, token: randomUUID() };
  for (;;) {
    try {
      await writeFile(path, json(owner), { flag: "wx" });
      return () => rm(path);
    } catch (error) { if (error.code !== "EEXIST") throw error; }
    const stale = await lockOwner(path);
    if (!stale) continue;
    try { process.kill(stale.pid, 0); }
    catch (error) {
      if (error.code !== "ESRCH") throw new ExportBusyError();
      // Serialize reclamation for this generation. A competing reaper can
      // never unlink the replacement beneath a new, live publisher.
      const releaseRecovery = await acquireLock(join(dirname(path), `${LOCK}-${stale.token}`));
      try {
        const current = await lockOwner(path);
        if (current?.token === stale.token && current.pid === stale.pid) await rm(path);
      } finally { await releaseRecovery(); }
      continue;
    }
    throw new ExportBusyError();
  }
}

async function inventory(directory, prefix = "", publishing = false) {
  const files = Object.create(null);
  for (const item of (await readdir(join(directory, prefix), { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const name = prefix + item.name;
    if (name === MARKER || LOCK_NAME.test(name) || (publishing && name === PUBLICATION)) continue;
    if (item.isDirectory()) Object.assign(files, await inventory(directory, `${name}/`));
    else if (item.isFile()) files[name] = sha(await readFile(join(directory, name)));
    else throw new Error(`Unexpected non-file in export ${name}`);
  }
  return files;
}

const RAW_SCHEMA = "\0mediary-sync-schema-raw:";
const withRawSchema = {
  name: "mobile-test-worker-schema",
  resolveId(source, importer) {
    const normalized = source.replaceAll("\\", "/");
    if (importer && normalized.endsWith("/mediary-sync/schema.sql?raw")) {
      return RAW_SCHEMA + resolve(dirname(importer), normalized.slice(0, -4));
    }
  },
  async load(id) {
    if (id.startsWith(RAW_SCHEMA)) return `export default ${JSON.stringify(await readFile(id.slice(RAW_SCHEMA.length), "utf8"))};`;
  },
};

async function bundle(directory) {
  await build({ cwd: ROOT, config: false, entry: Object.fromEntries(Object.entries(FILES).map(([name, path]) =>
    [name, join(ROOT, "packages/workflow/src", path)])),
    outDir: directory, platform: "neutral", format: "esm", target: "es2020", dts: true,
    logLevel: "error", report: false, clean: false, plugins: [withRawSchema],
  });
  const files = await inventory(directory);
  let portableBytes = 0;
  for (const file of Object.keys(files).filter(name => name.endsWith(".js"))) {
    const bytes = await readFile(join(directory, file));
    const testing = file === "testing.js";
    const code = bytes.toString("utf8");
    if (testing && !code.includes(SENTINEL)) throw new Error("Testing export lost its sentinel");
    for (const specifier of assertPortableJavaScript(code, file, { testing })) {
      const dep = slash(relative(directory, resolve(directory, dirname(file), specifier)));
      if (isAbsolute(dep) || !Object.hasOwn(files, dep) || !dep.endsWith(".js")) throw new Error(`${file}: invalid bundled dependency ${specifier}`);
    }
    if (!testing) portableBytes += bytes.byteLength;
  }
  if (!portableBytes || portableBytes >= LIMIT) throw new Error(`Mobile core size ${portableBytes} must be below ${LIMIT} bytes`);
  for (const entry of Object.keys(FILES)) {
    for (const ext of [".js", ".d.ts"]) if (!Object.hasOwn(files, `${entry}${ext}`)) throw new Error(`Missing ${entry}${ext}`);
  }
  await writeFile(join(directory, "package.json"), json({
    name: "@mediary/core", version: "0.0.0", private: true, type: "module", dependencies: {},
    exports: Object.fromEntries(Object.keys(FILES).map(name => [`./${name}`, { types: `./${name}.d.ts`, default: `./${name}.js` }])),
  }));
  await mkdir(join(directory, "fixtures"));
  await copyFile(join(ROOT, "packages/workflow/tests/fixtures/mobile-core-golden-vectors.json"), join(directory, "fixtures/golden-vectors.json"));
  await copyFile(join(ROOT, "packages/workflow/tests/fixtures/mobile-range-plan-vectors.json"), join(directory, "fixtures/range-plan-vectors.json"));
  const manifest = await inventory(directory);
  const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
  const commit = git("rev-parse", "HEAD");
  const dirty = git("status", "--porcelain", "--", ...CORE_PATHS) !== "";
  await writeFile(join(directory, MANIFEST), json({ generator: GENERATOR, schemaVersion: SCHEMA_VERSION, commit, dirty, portableBytes, files: manifest }));
  return { portableBytes, dirty };
}

async function publish(source, target, expected) {
  const checked = await targetDir(target.requested, false);
  const out = checked.path;
  if (out !== target.path || (target.marker && (target.marker.ino !== checked.marker?.ino || target.marker.dev !== checked.marker?.dev))) {
    throw new Error(`Mobile export target changed since authorization: ${target.requested}`);
  }
  const fixtures = join(out, "fixtures");
  const fixtureStat = await stat(fixtures);
  if (fixtureStat && !fixtureStat.isDirectory()) throw new Error(`Export fixtures directory is not a real directory: ${fixtures}`);
  const staging = join(out, PUBLICATION);
  const stagingStat = await stat(staging);
  if (stagingStat && !stagingStat.isDirectory()) throw new Error(`Invalid publication staging directory: ${staging}`);
  if (stagingStat) for (const file of await readdir(staging, { withFileTypes: true })) {
    if (!file.isFile() || (file.name !== "plan.json" && !/^[0-9a-f-]{36}\.tmp$/.test(file.name))) {
      throw new Error(`Unexpected file in mobile export staging: ${file.name}`);
    }
  }
  const planPath = join(staging, "plan.json");
  const planStat = await stat(planPath);
  if (planStat && !planStat.isFile()) throw new Error(`Invalid publication plan: ${planPath}`);
  const old = await stat(out) ? await inventory(out, "", true) : {};
  const previous = Object.hasOwn(old, MANIFEST) ? JSON.parse(await readFile(join(out, MANIFEST), "utf8")) : null;
  const ownsManifest = manifestShape(previous);
  const recovery = planStat ? JSON.parse(await readFile(planPath, "utf8")) : {};
  const previouslyOwned = name => (ownsManifest && previous.files[name] === old[name]) ||
    (Array.isArray(recovery.files?.[name]) && recovery.files[name].includes(old[name]));
  for (const name of Object.keys(expected)) {
    const destination = await stat(join(out, name));
    // First exports may only claim absent files. Later exports must never
    // overwrite an unowned or manually edited file even in a marked folder.
    const owned = name === MANIFEST ? ownsManifest : previouslyOwned(name);
    if (destination && (!destination.isFile() || !Object.hasOwn(old, name) || !owned)) {
      throw new Error(`Unexpected file in mobile export target: ${name}`);
    }
  }
  const obsolete = Object.keys(old).filter(name => !Object.hasOwn(expected, name));
  for (const name of obsolete) {
    if (!/^[\w.-]+\.(?:js|d\.ts)$/.test(name) || !previouslyOwned(name)) {
      throw new Error(`Unexpected file in mobile export target: ${name}`);
    }
  }
  await mkdir(fixtures, { recursive: true });
  await writeFile(join(out, MARKER), "Mediary portable core generated target\n", { flag: "wx" }).catch(error => { if (error.code !== "EEXIST") throw error; });
  target.marker = await lstat(join(out, MARKER));
  // The plan owns both sides of an interrupted replacement. Temps stay in
  // staging so a killed process can't leave unrecognized files beside entries.
  await mkdir(staging, { recursive: true });
  const planTemp = join(staging, `${randomUUID()}.tmp`);
  const plan = { files: Object.fromEntries([...new Set([...Object.keys(old), ...Object.keys(expected)])]
    .map(name => [name, [old[name], expected[name]].filter(Boolean)])) };
  await writeFile(planTemp, json(plan), { flag: "wx" });
  await rename(planTemp, planPath);
  async function assertUnchanged(name) {
    const path = join(out, name);
    const current = await stat(path);
    if (current ? !current.isFile() || !Object.hasOwn(old, name) || sha(await readFile(path)) !== old[name] : Object.hasOwn(old, name)) {
      throw new Error(`Mobile export target changed during publication: ${name}`);
    }
  }
  const entries = new Set(Object.keys(FILES).flatMap(name => [`${name}.js`, `${name}.d.ts`]));
  const others = Object.keys(expected).filter(name => !entries.has(name) && name !== MANIFEST);
  for (const name of [...others, ...entries, MANIFEST]) {
    if (old[name] === expected[name]) continue;
    const destination = join(out, name);
    const temporary = join(staging, `${randomUUID()}.tmp`);
    try {
      await copyFile(join(source, name), temporary, constants.COPYFILE_EXCL);
      await assertUnchanged(name);
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  for (const name of obsolete) {
    await assertUnchanged(name);
    await rm(join(out, name));
  }
  await rm(staging, { recursive: true });
}

async function run(target, check) {
  const out = target.path;
  // Keep staging on this repository's filesystem (works with an external SSD).
  const stagingRoot = join(ROOT, "node_modules/.cache");
  await mkdir(stagingRoot, { recursive: true });
  if (!check) await mkdir(out, { recursive: true });
  const release = await acquireLock(join(out, LOCK));
  let directory;
  try {
    directory = await mkdtemp(join(stagingRoot, "mediary-mobile-core-"));
    const { portableBytes, dirty } = await bundle(directory);
    const expected = await inventory(directory);
    if (check) {
      const actual = await inventory(out);
      const info = Object.hasOwn(actual, MANIFEST) ? JSON.parse(await readFile(join(out, MANIFEST), "utf8")) : null;
      delete expected[MANIFEST];
      delete actual[MANIFEST];
      const different = differences(expected, actual);
      if (!manifestShape(info) || info.portableBytes !== portableBytes || typeof info.dirty !== "boolean" ||
          (!dirty && info.dirty) || differences(info.files, actual).length) different.unshift(MANIFEST);
      if (different.length) throw new Error(`Mobile core export is out of date: ${different.join(", ")}`);
    } else await publish(directory, target, expected);
    console.log(`@mediary/core ${check ? "verified" : "exported"}: ${portableBytes} bytes, AST gate passed (${out})`);
  } finally {
    try { if (directory) await rm(directory, { recursive: true, force: true }); }
    finally { await release(); }
  }
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: "string", default: DEFAULT_OUT }, check: { type: "boolean" }, watch: { type: "boolean" } } });
  if (values.check && values.watch) throw new Error("--check and --watch are mutually exclusive");
  const out = await targetDir(values.out, values.check);
  if (!values.watch) return run(out, values.check);
  let dirty = true;
  let active = false;
  let pending;
  async function rebuild() {
    if (active) return;
    active = true;
    while (dirty) {
      dirty = false;
      try { await run(out, false); }
      catch (error) {
        if (error instanceof ExportBusyError) changed();
        else console.error(error);
      }
    }
    active = false;
  }
  const changed = () => {
    clearTimeout(pending);
    pending = setTimeout(() => { dirty = true; void rebuild(); }, 150);
  };
  for (const directory of ["packages/workflow/src", "packages/workflow/tests/fixtures", "workers/mediary-sync/src"]) {
    watch(join(ROOT, directory), { recursive: true }, changed);
  }
  watch(join(ROOT, "workers/mediary-sync"), (_, filename) => { if (!filename || filename === "schema.sql") changed(); });
  await rebuild();
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main().catch(error => { console.error(error); process.exitCode = 1; });
}
