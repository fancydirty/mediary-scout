#!/usr/bin/env node
// Verify that the distributed source setup guide, mediary-sources skill kit
// (including scripts, assets, references, and download manifest), and any
// on-demand $REV-pinned repo references match SOURCE_KIT_REVISION byte-for-byte
// using only local Git objects (no network, no credentials).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const rootUrl = new URL("../", import.meta.url);
const rootPath = fileURLToPath(rootUrl);

const PROMPT_FILE = "apps/web/lib/source-setup-prompt.ts";
const GUIDE_FILE = "docs/agent-setup.md";
const SKILL_PREFIX = "skills/mediary-sources/";
const RAW_REV_PREFIX = "https://raw.githubusercontent.com/fancydirty/mediary-scout/$REV/";

function git(args, { binary = false } = {}) {
  return execFileSync("git", args, {
    cwd: rootPath,
    encoding: binary ? "buffer" : "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function tryGit(args, opts) {
  try {
    return { ok: true, out: git(args, opts) };
  } catch (err) {
    return { ok: false, err };
  }
}

function parseManifest(markdown) {
  const match = markdown.match(/```text\r?\n([\s\S]*?)\r?\n```/);
  if (!match) return null;
  return match[1]
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

function listWorktreeSkillFiles() {
  const kitDir = new URL(SKILL_PREFIX, rootUrl);
  return readdirSync(kitDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(rootPath, entry.parentPath + sep + entry.name).split(sep).join("/"))
    .filter((rel) => !rel.split("/").some((part) => part.startsWith(".")))
    .sort();
}

function listCommitSkillFiles(commit) {
  const out = git(["ls-tree", "-r", "--name-only", commit, "--", "skills/mediary-sources"]).trim();
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .map((p) => p.trim())
    .filter((p) => p && !p.split("/").some((part) => part.startsWith(".")))
    .sort();
}

function discoverRevDocs(texts) {
  const found = new Set();
  const re = new RegExp(`${RAW_REV_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\s"'\`)>]+)`, "g");
  for (const text of texts) {
    for (const m of text.matchAll(re)) {
      const raw = m[1].split("#")[0].replace(/[.,;:]$/, "");
      if (!raw || raw.endsWith("/")) continue;
      if (raw.startsWith("/") || raw.split("/").includes("..")) {
        throw new Error(`Invalid $REV reference path: ${raw}`);
      }
      if (!raw.startsWith(SKILL_PREFIX)) found.add(raw);
    }
  }
  return [...found].sort();
}

function main(argv) {
  let snapshot = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--snapshot") {
      snapshot = argv[++i] ?? null;
      if (!snapshot) throw new Error("Missing commit argument for --snapshot");
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }

  if (!tryGit(["rev-parse", "--git-dir"]).ok) {
    throw new Error("Local Git repository (.git) is required to verify SOURCE_KIT_REVISION.");
  }

  const targetCommit = snapshot ?? "HEAD";
  if (!tryGit(["cat-file", "-e", `${targetCommit}^{commit}`]).ok) {
    throw new Error(`Target commit not found in local Git objects: ${targetCommit}`);
  }

  const readTargetBytes = (relPath) => {
    if (snapshot) {
      const res = tryGit(["cat-file", "blob", `${snapshot}:${relPath}`], { binary: true });
      return res.ok ? res.out : null;
    }
    const full = new URL(relPath, rootUrl);
    return existsSync(full) ? readFileSync(full) : null;
  };

  const promptBytes = readTargetBytes(PROMPT_FILE);
  if (!promptBytes) throw new Error(`Missing ${PROMPT_FILE}`);
  const revMatch = promptBytes.toString("utf8").match(/export const SOURCE_KIT_REVISION = "([a-f0-9]{40})";/);
  if (!revMatch) throw new Error(`Could not parse 40-char SOURCE_KIT_REVISION in ${PROMPT_FILE}`);
  const pinnedRev = revMatch[1];

  const revType = tryGit(["cat-file", "-t", pinnedRev]);
  if (!revType.ok || revType.out.trim() !== "commit") {
    throw new Error(
      `Pinned SOURCE_KIT_REVISION ${pinnedRev} is missing from local Git objects (ensure checkout has sufficient history).`,
    );
  }
  if (!tryGit(["merge-base", "--is-ancestor", pinnedRev, targetCommit]).ok) {
    throw new Error(`Pinned SOURCE_KIT_REVISION ${pinnedRev} is not an ancestor of ${targetCommit}.`);
  }

  const guideBytes = readTargetBytes(GUIDE_FILE);
  if (!guideBytes) throw new Error(`Missing ${GUIDE_FILE}`);
  const guideText = guideBytes.toString("utf8");
  const manifest = parseManifest(guideText);
  if (!manifest) throw new Error(`Could not parse download manifest block in ${GUIDE_FILE}`);

  const targetSkillFiles = snapshot ? listCommitSkillFiles(snapshot) : listWorktreeSkillFiles();
  const targetSkillRel = targetSkillFiles.map((p) => p.slice(SKILL_PREFIX.length));
  const failures = [];

  if (JSON.stringify(targetSkillRel) !== JSON.stringify(manifest)) {
    const inTargetOnly = targetSkillRel.filter((p) => !manifest.includes(p));
    const inManifestOnly = manifest.filter((p) => !targetSkillRel.includes(p));
    failures.push(
      `Download manifest in ${GUIDE_FILE} does not match ${SKILL_PREFIX} files` +
        (inTargetOnly.length ? ` (unlisted: ${inTargetOnly.join(", ")})` : "") +
        (inManifestOnly.length ? ` (missing on disk: ${inManifestOnly.join(", ")})` : ""),
    );
  }

  const pinnedSkillFiles = listCommitSkillFiles(pinnedRev);
  const addedInTarget = targetSkillFiles.filter((p) => !pinnedSkillFiles.includes(p));
  const removedInTarget = pinnedSkillFiles.filter((p) => !targetSkillFiles.includes(p));
  for (const p of addedInTarget) failures.push(`added since pinned revision: ${p}`);
  for (const p of removedInTarget) failures.push(`removed since pinned revision: ${p}`);

  const revScanTexts = [guideText];
  for (const p of targetSkillFiles) {
    if (p.endsWith(".md") || p.endsWith(".json") || p.endsWith(".mjs")) {
      const buf = readTargetBytes(p);
      if (buf) revScanTexts.push(buf.toString("utf8"));
    }
  }
  const extraRevDocs = discoverRevDocs(revScanTexts);

  const filesToCompare = [...new Set([GUIDE_FILE, ...targetSkillFiles, ...extraRevDocs])].sort();
  for (const relPath of filesToCompare) {
    const targetBytes = readTargetBytes(relPath);
    if (!targetBytes) {
      failures.push(`missing in ${snapshot ?? "working tree"}: ${relPath}`);
      continue;
    }
    const pinnedRes = tryGit(["cat-file", "blob", `${pinnedRev}:${relPath}`], { binary: true });
    if (!pinnedRes.ok) {
      if (!addedInTarget.includes(relPath)) failures.push(`missing at pinned revision ${pinnedRev.slice(0, 8)}: ${relPath}`);
      continue;
    }
    if (!targetBytes.equals(pinnedRes.out)) {
      failures.push(`content drift vs ${pinnedRev.slice(0, 8)}: ${relPath}`);
    }
  }

  if (failures.length > 0) {
    console.error(`SOURCE_KIT_REVISION (${pinnedRev}) is out of sync with ${snapshot ?? "working tree"}:`);
    for (const line of failures) console.error(`  - ${line}`);
    console.error("Commit the updated guide/skill/reference files first, then pin SOURCE_KIT_REVISION to that commit.");
    process.exit(1);
  }

  console.log(
    `OK: ${filesToCompare.length} pinned files (${snapshot ?? "working tree"}) match SOURCE_KIT_REVISION ${pinnedRev.slice(0, 8)}` +
      (extraRevDocs.length ? ` (including $REV refs: ${extraRevDocs.join(", ")})` : "") +
      ".",
  );
}

try {
  main(process.argv.slice(2));
} catch (err) {
  console.error(`verify-source-kit-revision: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
