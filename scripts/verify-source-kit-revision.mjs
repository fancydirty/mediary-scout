#!/usr/bin/env node
// The clipboard prompt is the distribution entry point. Compare the files it
// leads to against the pinned Git objects, even on a non-default branch.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const prompt = "apps/web/lib/source-setup-prompt.ts";
const guide = "docs/agent-setup.md";
const kit = "skills/mediary-sources/";
const pin = "SOURCE_KIT_REVISION";
const revUrl = /https:\/\/raw\.githubusercontent\.com\/fancydirty\/mediary-scout\/\$REV\/([^\s"'`)>#]+)/g;

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
}

function directoryFiles(cwd, directory, rev) {
  const paths = (...args) => git(cwd, ...args, "--", directory).toString().split("\0").filter(Boolean).sort();
  if (rev) return paths("ls-tree", "-r", "-z", "--name-only", rev);
  const tracked = paths("ls-files", "-z", "--cached");
  const untracked = paths("ls-files", "-z", "--others", "--exclude-standard");
  return [...new Set([...tracked, ...untracked.filter(path => !path.includes("/."))])].sort();
}

// Read bytes in one process per revision. The batch header gives a byte length,
// so file contents may include newlines, binary data, or non-ASCII filenames.
function readFiles(cwd, revision, paths) {
  if (!revision) return new Map(paths.map(path => [path, readFileSync(resolve(cwd, path))]));
  const input = paths.map(path => revision + ":" + path + "\0").join("");
  const output = execFileSync("git", ["cat-file", "--batch", "-z"], {
    cwd, input, maxBuffer: 16 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
  });
  const files = new Map();
  let offset = 0;
  for (const path of paths) {
    const end = output.indexOf(10, offset);
    const header = output.toString("utf8", offset, end);
    offset = end + 1;
    if (header.endsWith(" missing")) continue;
    const match = /^[a-f0-9]+ blob (\d+)$/.exec(header);
    if (!match) throw Error("Invalid Git object for " + path);
    const size = Number(match[1]);
    if (output[offset + size] !== 10) throw Error("Incomplete Git object for " + path);
    files.set(path, output.subarray(offset, offset + size));
    offset += size + 1;
  }
  return files;
}

export function listWorktreeSkillFiles(cwd = root) {
  return directoryFiles(cwd, kit, null);
}

/** @param {string} markdown */
export function parseManifest(markdown) {
  const block = markdown.match(/```text\r?\n([\s\S]*?)\r?\n```/);
  return block ? block[1].split(/\r?\n/).map(line => line.trim()).filter(Boolean).sort() : null;
}

function literal(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node))) node = node.expression;
  return node && ts.isStringLiteralLike(node) ? node.text : null;
}

export function extractPinnedRevision(source) {
  const file = ts.createSourceFile(prompt, source, ts.ScriptTarget.Latest);
  if (file.parseDiagnostics.length) throw Error("Invalid TypeScript in " + prompt);
  const bindings = new Map();
  const exports = [];
  for (const stmt of file.statements) {
    if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) {
        if (!spec.isTypeOnly && spec.name.text === pin) {
          if (stmt.moduleSpecifier) throw Error("External revision export in " + prompt);
          exports.push((spec.propertyName ?? spec.name).text);
        }
      }
    }
    const exported = stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isVariableStatement(stmt)) {
      const constant = stmt.declarationList.flags & ts.NodeFlags.Const;
      const ambient = stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword);
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        bindings.set(name, constant && !ambient && !bindings.has(name) ? literal(decl.initializer) : null);
        if (exported && name === pin) exports.push(name);
      }
    } else if (stmt.name && (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt))) {
      bindings.set(stmt.name.text, null);
      if (exported && stmt.name.text === pin) exports.push(pin);
    }
  }
  const value = bindings.get(exports[0]);
  if (exports.length !== 1 || !/^[a-f0-9]{40}$/.test(value)) throw Error("Expected one constant " + pin + " in " + prompt);
  return value;
}

/** @param {{ repoRoot?: string, snapshot?: string | null }} [options] */
export function verifySourceKitRevision({ repoRoot = root, snapshot = null } = {}) {
  if (snapshot === "") throw Error("Missing commit for --snapshot");
  const target = snapshot && git(repoRoot, "rev-parse", "--verify", "--end-of-options", snapshot + "^{commit}").toString().trim();
  const files = directoryFiles(repoRoot, kit, target);
  const current = readFiles(repoRoot, target, [prompt, guide, ...files]);
  const pinnedRev = extractPinnedRevision(current.get(prompt).toString());
  try {
    if (git(repoRoot, "cat-file", "-t", pinnedRev).toString().trim() !== "commit") throw Error("not a commit");
  } catch {
    throw Error(pin + " " + pinnedRev + " is missing from local Git objects. Check the checkout depth.");
  }

  const manifest = parseManifest(current.get(guide).toString());
  if (!manifest) throw Error("Missing download manifest in " + guide);
  const listed = manifest.map(path => kit + path);
  const pinned = directoryFiles(repoRoot, kit, pinnedRev);
  const failures = [];
  if (new Set(listed).size !== listed.length) failures.push("Duplicate paths in " + guide);
  for (const file of new Set([...listed, ...files, ...pinned])) {
    if (!listed.includes(file)) failures.push("Unlisted file: " + file);
    if (!files.includes(file)) failures.push("Missing file: " + file);
    if (!pinned.includes(file)) failures.push("Missing at pinned revision: " + file);
  }

  const extra = new Set();
  for (const path of [guide, ...files]) {
    for (const match of current.get(path).toString().matchAll(revUrl)) {
      const ref = match[1].replace(/[.,;:]$/, "");
      if (ref.endsWith("/")) continue;
      if (ref === "docs/source-protocols/$KIND.md") {
        const folder = "docs/source-protocols/";
        const refs = [...directoryFiles(repoRoot, folder, target), ...directoryFiles(repoRoot, folder, pinnedRev)];
        if (!refs.length) failures.push("Missing protocol guides: " + folder);
        for (const file of refs) extra.add(file);
        continue;
      }
      if (ref.startsWith("/") || ref.includes("\\") || ref.split("/").includes("..")) throw Error("Invalid $REV path");
      if (!ref.startsWith(kit)) extra.add(ref);
    }
  }
  const extraRevDocs = [...extra].sort();
  const filesCompared = [guide, ...files, ...extraRevDocs];
  const expected = readFiles(repoRoot, pinnedRev, filesCompared);
  const extras = readFiles(repoRoot, target, extraRevDocs);
  for (const path of filesCompared) {
    const bytes = current.get(path) ?? extras.get(path);
    if (!bytes || !expected.get(path)?.equals(bytes)) failures.push("content drift vs " + pinnedRev.slice(0, 8) + ": " + path);
  }
  return { pinnedRev, filesCompared, extraRevDocs, failures };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: { snapshot: { type: "string" } } });
    const result = verifySourceKitRevision({ snapshot: values.snapshot ?? null });
    if (result.failures.length) {
      throw Error(result.failures.join("\n") + "\nCommit the kit first, then pin " + pin + " to that commit.");
    }
    console.log("OK:", result.filesCompared.length, "files match", pin, result.pinnedRev);
  } catch (error) {
    console.error("verify-source-kit-revision:", error.message);
    process.exitCode = 1;
  }
}
