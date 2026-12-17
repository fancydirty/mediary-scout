import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sourceSetupPrompt } from "./source-setup-prompt";

const root = new URL("../../../", import.meta.url);
const rootPath = fileURLToPath(root);

function readRepoFile(relPath: string): string {
  return readFileSync(new URL(relPath, root), "utf8");
}

function listSkillFiles(): string[] {
  const kit = new URL("skills/mediary-sources/", root);
  return readdirSync(kit, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
    .map((entry) => relative(rootPath, entry.parentPath + sep + entry.name).split(sep).join("/"))
    .sort();
}

function listManifestFiles(agentSetupMd: string): string[] {
  const block = agentSetupMd.match(/```text\r?\n([\s\S]*?)\r?\n```/);
  expect(block, "docs/agent-setup.md must list distributed skill files").not.toBeNull();
  return block![1]!
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((rel) => `skills/mediary-sources/${rel}`)
    .sort();
}

// Historically leaked upstream names, wire fields, and retired domains/identifiers in this repo.
// Use ASCII alphanumeric lookarounds instead of \b so underscore-joined error codes and snapshot
// prefixes (e.g. PROWLARR_AUTH_FAILED, prowlarr_*) are also caught.
const HISTORICAL_UPSTREAMS: RegExp =
  /(?<![a-z0-9])(?:pansou|panSouAccount|tgReachable|prowlarr|haisou|assrt|subdl)(?![a-z0-9])|盘搜|海搜|射手网|fish2018|252035|idatariver|geilijiasu|api-shoulei-ssl/giu;

const SCRIPT_ONLY_LEAKS: RegExp =
  /(?<![a-z0-9])(?:pluginCount|channelCount)(?![a-z0-9])|fromCharCode|fromCodePoint|\batob\s*\(|Buffer\.from\([^)]*["'](?:base64|base64url|hex)["']\)/g;

const ALLOWED_SCRIPT_ROUTES = new Set([
  "/api/agent/discovery",
  "/api/agent/sources",
  "/api/agent/source-setup",
  "/api/agent/source-setup?challenge=",
  "/manifest.json",
  "/search",
  "/subtitles/search",
  "/subtitles/fetch",
]);

const ALLOWED_DISTRIBUTION_URLS: RegExp[] = [
  /^https:\/\/raw\.githubusercontent\.com\/fancydirty\/mediary-scout\/(?:\$REV|[a-f0-9]{40})\//,
  /^https?:\/\/(?:[a-z0-9-]+\.)*example\.invalid(?:\/|$)/i,
  /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/,
];

function findHistoricalMentions(source: string, content: string): Array<{ source: string; match: string }> {
  return Array.from(content.matchAll(HISTORICAL_UPSTREAMS), (m) => ({ source, match: m[0] }));
}

function findDisallowedUrls(source: string, content: string): Array<{ source: string; url: string }> {
  const urls = Array.from(content.matchAll(/https?:\/\/[^\s"'`)>]+/gi), (m) => m[0].replace(/[.,;:]$/, ""));
  return urls
    .filter((url) => !ALLOWED_DISTRIBUTION_URLS.some((pattern) => pattern.test(url)))
    .map((url) => ({ source, url }));
}

function splitBeforeHeading(content: string, heading: string): { before: string; after: string } | null {
  const idx = content.indexOf(heading);
  return idx < 0 ? null : { before: content.slice(0, idx), after: content.slice(idx) };
}

function extractJsonBlocks(content: string): unknown[] {
  return Array.from(content.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g), (m) => JSON.parse(m[1]!));
}

function runSkillCliHelp(scriptRelPath: string): string {
  const res = spawnSync(process.execPath, [fileURLToPath(new URL(scriptRelPath, root)), "--help"], {
    cwd: rootPath,
    encoding: "utf8",
  });
  expect(res.error).toBeUndefined();
  return `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
}

describe("source setup neutrality", () => {
  it("keeps prompts, CLI help output, and distributed guide/skill assets free of leaked upstreams and external URLs", () => {
    const prompts: Array<[string, string]> = [
      ["sourceSetupPrompt(false)", sourceSetupPrompt(false)],
      ["sourceSetupPrompt(true)", sourceSetupPrompt(true)],
      ["sourceSetupPrompt(false, pairing)", sourceSetupPrompt(false, { origin: "http://192.168.3.8:3030", ticket: "A".repeat(43) })],
      ["sourceSetupPrompt(true, pairing)", sourceSetupPrompt(true, { origin: "http://192.168.3.8:3030", ticket: "B".repeat(43) })],
    ];
    const cliHelp: Array<[string, string]> = [
      ["setup.mjs --help", runSkillCliHelp("skills/mediary-sources/scripts/setup.mjs")],
      ["discover.mjs --help", runSkillCliHelp("skills/mediary-sources/scripts/discover.mjs")],
    ];
    expect(cliHelp[0]![1]).toContain("setup.mjs");
    expect(cliHelp[1]![1]).toContain("discover.mjs");

    const skillFiles = listSkillFiles();
    const agentSetupMd = readRepoFile("docs/agent-setup.md");
    expect(skillFiles).toEqual(listManifestFiles(agentSetupMd));

    const distributionDocs = ["docs/agent-setup.md", ...skillFiles];
    const items: Array<[string, string]> = [
      ...prompts,
      ...cliHelp,
      ...distributionDocs.map((rel): [string, string] => [rel, readRepoFile(rel)]),
    ];

    expect(items.flatMap(([label, text]) => findHistoricalMentions(label, text))).toEqual([]);
    expect(
      [...cliHelp, ...distributionDocs.map((rel): [string, string] => [rel, readRepoFile(rel)])]
        .flatMap(([label, text]) => findDisallowedUrls(label, text)),
    ).toEqual([]);

    for (const rel of skillFiles.filter((f) => f.endsWith(".md"))) {
      const base = new URL(rel, root);
      for (const m of readRepoFile(rel).matchAll(/\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g)) {
        const target = m[1]!;
        if (!/^https?:\/\//i.test(target)) {
          expect(existsSync(new URL(target, base)), `${rel} has broken relative link: ${target}`).toBe(true);
        }
      }
    }
  });

  it("keeps distributed scripts limited to HTTP protocol, real drive channels, and Mediary endpoints with no hidden upstream hints", () => {
    const scripts = listSkillFiles().filter((rel) => rel.startsWith("skills/mediary-sources/scripts/"));
    expect(scripts).toContain("skills/mediary-sources/scripts/setup.mjs");

    for (const rel of scripts) {
      const content = readRepoFile(rel);
      expect(findHistoricalMentions(rel, content)).toEqual([]);
      expect(Array.from(content.matchAll(SCRIPT_ONLY_LEAKS), (m) => ({ source: rel, match: m[0] }))).toEqual([]);
      // Distributed scripts must not embed any literal HTTP(S) URLs (no external fetches, upstreams, or doc links).
      expect(Array.from(content.matchAll(/https?:\/\/[^\s"'`)>]+/gi), (m) => ({ source: rel, url: m[0] }))).toEqual([]);
      // Every literal HTTP route string in distributed scripts must be an authorized Mediary host or generic Connector v1 route.
      const routes = Array.from(content.matchAll(/"(\/[a-zA-Z0-9._?=-]+(?:\/[a-zA-Z0-9._?=-]+)*)"/g), (m) => m[1]!);
      const disallowedRoutes = routes.filter((route) => !ALLOWED_SCRIPT_ROUTES.has(route));
      expect(disallowedRoutes, `${rel} contains unexpected route literals`).toEqual([]);
    }

    // Optional native-protocol compatibility links must stay gated inside deploy.md's on-demand section only.
    const deploySections = splitBeforeHeading(readRepoFile("skills/mediary-sources/references/deploy.md"), "### 按需核对原生协议兼容");
    expect(deploySections).not.toBeNull();
    const compatDocLink = /https?:\/\/[^\s"'`)>]*docs\/(?:sources|agent-api)\.md/gi;
    const coldOnlyFiles: Array<[string, string]> = [
      ["docs/agent-setup.md", readRepoFile("docs/agent-setup.md")],
      ["skills/mediary-sources/references/deploy.md (before on-demand)", deploySections!.before],
      ...listSkillFiles()
        .filter((rel) => rel !== "skills/mediary-sources/references/deploy.md")
        .map((rel): [string, string] => [rel, readRepoFile(rel)]),
    ];
    expect(
      coldOnlyFiles.flatMap(([label, text]) => Array.from(text.matchAll(compatDocLink), (m) => ({ source: label, match: m[0] }))),
    ).toEqual([]);
  });

  it("keeps novice-facing docs neutral while preserving layered on-demand compatibility sections", () => {
    for (const doc of ["README.md", "README.en.md", "docs/deploy.md"]) {
      expect(findHistoricalMentions(doc, readRepoFile(doc))).toEqual([]);
    }

    const sources = splitBeforeHeading(readRepoFile("docs/sources.md"), "## 已支持的内置协议兼容");
    expect(sources).not.toBeNull();
    expect(findHistoricalMentions("docs/sources.md (onboarding)", sources!.before)).toEqual([]);
    for (const required of ['kind: "pansou"', "panSouAccount", "pluginCount", "prowlarr", "PUT /api/agent/config"]) {
      expect(sources!.after).toContain(required);
    }

    const agentApi = splitBeforeHeading(readRepoFile("docs/agent-api.md"), "### 内置原生协议参数");
    expect(agentApi).not.toBeNull();
    expect(findHistoricalMentions("docs/agent-api.md (generic)", agentApi!.before)).toEqual([]);
    for (const required of ['kind: "pansou"', "panSouAccount", "prowlarr"]) {
      expect(agentApi!.after).toContain(required);
    }
  });

  it("uses only generic protocol kinds in install JSON examples and keeps the bundled sample valid", () => {
    const deployDoc = readRepoFile("skills/mediary-sources/references/deploy.md");
    const agentApiBefore = splitBeforeHeading(readRepoFile("docs/agent-api.md"), "### 内置原生协议参数")!.before;

    const installExamples = [
      ...extractJsonBlocks(deployDoc).map((block) => ({ file: "skills/mediary-sources/references/deploy.md", block })),
      ...extractJsonBlocks(agentApiBefore).map((block) => ({ file: "docs/agent-api.md", block })),
      // Also verify CRLF fenced JSON parsing works identically.
      ...extractJsonBlocks(deployDoc.replace(/\r?\n/g, "\r\n")).map((block) => ({ file: "deploy.md (CRLF)", block })),
    ].filter(({ block }) => {
      if (!block || typeof block !== "object" || Array.isArray(block)) return false;
      const obj = block as Record<string, unknown>;
      return "baseUrl" in obj || obj.operation === "install";
    });

    expect(installExamples.length).toBeGreaterThanOrEqual(3);
    for (const { file, block } of installExamples) {
      expect(["connector", "http-json"], `${file} install example must use a generic kind`).toContain(
        (block as Record<string, unknown>).kind,
      );
    }

    const sample = JSON.parse(readRepoFile("skills/mediary-sources/assets/archive.mediary.json")) as Record<string, unknown>;
    expect(sample.protocol).toBe("mediary-source");
    expect(sample.schemaVersion).toBe(1);
    expect(findDisallowedUrls("assets/archive.mediary.json", JSON.stringify(sample))).toEqual([]);
  });
});
