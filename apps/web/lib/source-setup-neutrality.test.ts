import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { listWorktreeSkillFiles, parseManifest } from "../../../scripts/verify-source-kit-revision.mjs";
import { SOURCE_KIT_REVISION, sourceSetupPrompt } from "./source-setup-prompt";

const root = new URL("../../../", import.meta.url);
const rootPath = fileURLToPath(root);

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(rootPath, relPath), "utf8");
}

function listManifestFiles(agentSetupMd: string): string[] {
  const manifest = parseManifest(agentSetupMd);
  expect(manifest, "docs/agent-setup.md must list distributed skill files").not.toBeNull();
  return manifest!.map((rel) => `skills/mediary-sources/${rel}`).sort();
}

// Historically leaked upstream names, wire fields, and retired domains/identifiers in this repo.
// Use ASCII alphanumeric lookarounds instead of \b so underscore-joined error codes and snapshot
// prefixes (e.g. PROWLARR_AUTH_FAILED, prowlarr_*) are also caught.
const HISTORICAL_UPSTREAMS: RegExp =
  /(?<![a-z0-9])(?:pansou|panSouAccount|tgReachable|prowlarr|cloudsaver|animegarden|bitmagnet|haisou|assrt|subdl)(?![a-z0-9])|盘搜|海搜|射手网|fish2018|252035|idatariver|geilijiasu|api-shoulei-ssl/giu;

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

const SCHEME_URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'`)>]+/gi;
const PROMPT_URL_RE = /(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s"'`)>]+/gi;

function extractUrls(content: string, pattern: RegExp = SCHEME_URL_RE): string[] {
  return Array.from(content.matchAll(pattern), (m) => m[0].replace(/[.,;:]$/, ""));
}

function findHistoricalMentions(source: string, content: string): Array<{ source: string; match: string }> {
  return Array.from(content.matchAll(HISTORICAL_UPSTREAMS), (m) => ({ source, match: m[0] }));
}

function findDisallowedUrls(source: string, content: string): Array<{ source: string; url: string }> {
  return extractUrls(content)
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
  const res = spawnSync(process.execPath, [resolve(rootPath, scriptRelPath), "--help"], {
    cwd: rootPath,
    encoding: "utf8",
  });
  expect(res.error).toBeUndefined();
  return `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
}

describe("source setup neutrality", () => {
  it("keeps prompts, CLI help output, and distributed guide/skill assets free of leaked upstreams and external URLs", () => {
    const pairingOrigin = "http://192.168.3.8:3030";
    const expectedGuideUrl = `https://raw.githubusercontent.com/fancydirty/mediary-scout/${SOURCE_KIT_REVISION}/docs/agent-setup.md`;
    const promptCases: Array<{ label: string; text: string; expectedUrls: string[] }> = [
      { label: "sourceSetupPrompt(false)", text: sourceSetupPrompt(false), expectedUrls: [expectedGuideUrl] },
      { label: "sourceSetupPrompt(true)", text: sourceSetupPrompt(true), expectedUrls: [expectedGuideUrl] },
      {
        label: "sourceSetupPrompt(false, pairing)",
        text: sourceSetupPrompt(false, { origin: pairingOrigin, ticket: "A".repeat(43) }),
        expectedUrls: [expectedGuideUrl, pairingOrigin],
      },
      {
        label: "sourceSetupPrompt(true, pairing)",
        text: sourceSetupPrompt(true, { origin: pairingOrigin, ticket: "B".repeat(43) }),
        expectedUrls: [expectedGuideUrl, pairingOrigin],
      },
    ];

    for (const { label, text, expectedUrls } of promptCases) {
      expect(extractUrls(text, PROMPT_URL_RE), `${label} must only emit the pinned guide and paired origin URLs`).toEqual(
        expectedUrls,
      );
    }

    // Prove the prompt URL extractor catches smuggled vendor URLs, protocol-relative URLs, and wrong revisions.
    expect(extractUrls(`${promptCases[0]!.text} https://vendor.example.com/setup`, PROMPT_URL_RE)).not.toEqual([
      expectedGuideUrl,
    ]);
    expect(extractUrls(`${promptCases[2]!.text} //mirror.example.org/kit`, PROMPT_URL_RE)).not.toEqual([
      expectedGuideUrl,
      pairingOrigin,
    ]);
    expect(
      extractUrls(promptCases[0]!.text.replace(SOURCE_KIT_REVISION, "main"), PROMPT_URL_RE),
    ).not.toEqual([expectedGuideUrl]);

    const cliHelp: Array<[string, string]> = [
      ["setup.mjs --help", runSkillCliHelp("skills/mediary-sources/scripts/setup.mjs")],
      ["discover.mjs --help", runSkillCliHelp("skills/mediary-sources/scripts/discover.mjs")],
    ];
    expect(cliHelp[0]![1]).toContain("setup.mjs");
    expect(cliHelp[1]![1]).toContain("discover.mjs");

    const skillFiles = listWorktreeSkillFiles(rootPath);
    const agentSetupMd = readRepoFile("docs/agent-setup.md");
    expect(skillFiles).toEqual(listManifestFiles(agentSetupMd));

    const distributionEntries: Array<[string, string]> = [
      ["docs/agent-setup.md", agentSetupMd],
      ...skillFiles.map((rel): [string, string] => [rel, readRepoFile(rel)]),
    ];
    const allTexts: Array<[string, string]> = [
      ...promptCases.map(({ label, text }): [string, string] => [label, text]),
      ...cliHelp,
      ...distributionEntries,
    ];

    expect(allTexts.flatMap(([label, text]) => findHistoricalMentions(label, text))).toEqual([]);
    expect([...cliHelp, ...distributionEntries].flatMap(([label, text]) => findDisallowedUrls(label, text))).toEqual([]);

    for (const [rel, content] of distributionEntries) {
      if (!rel.startsWith("skills/mediary-sources/") || !rel.endsWith(".md")) continue;
      const base = new URL(rel, root);
      for (const m of content.matchAll(/\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g)) {
        const target = m[1]!;
        if (!/^https?:\/\//i.test(target)) {
          expect(existsSync(new URL(target, base)), `${rel} has broken relative link: ${target}`).toBe(true);
        }
      }
    }
  });

  it("keeps distributed scripts limited to HTTP protocol, real drive channels, and Mediary endpoints with no hidden upstream hints", () => {
    const skillFiles = listWorktreeSkillFiles(rootPath);
    const scripts = skillFiles.filter((rel) => rel.startsWith("skills/mediary-sources/scripts/"));
    expect(scripts).toContain("skills/mediary-sources/scripts/setup.mjs");

    for (const rel of scripts) {
      const content = readRepoFile(rel);
      expect(findHistoricalMentions(rel, content)).toEqual([]);
      expect(Array.from(content.matchAll(SCRIPT_ONLY_LEAKS), (m) => ({ source: rel, match: m[0] }))).toEqual([]);
      // Distributed scripts must not embed any literal URLs (no external fetches, upstreams, or doc links).
      expect(extractUrls(content).map((url) => ({ source: rel, url }))).toEqual([]);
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
      ...skillFiles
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
    const agentApi = splitBeforeHeading(readRepoFile("docs/agent-api.md"), "### 内置原生协议参数");
    expect(agentApi).not.toBeNull();
    expect(findHistoricalMentions("docs/agent-api.md (generic)", agentApi!.before)).toEqual([]);
    for (const kind of ["pansou", "prowlarr"]) {
      expect(sources!.after).toContain("source-protocols/" + kind + ".md");
      expect(agentApi!.after).toContain("source-protocols/" + kind + ".md");
    }
  });

  it("does not disclose unrelated services while looking up a protocol already in the inventory", () => {
    const index = readRepoFile("skills/mediary-sources/references/deploy.md");
    expect(index).toContain("/$REV/docs/source-protocols/$KIND.md");
    for (const path of ["docs/agent-setup.md", ...listWorktreeSkillFiles(rootPath)]) {
      expect(readRepoFile(path), path).not.toMatch(/\bdocs\/(?:sources|agent-api)\.md/);
    }
    const pan = readRepoFile("docs/source-protocols/pansou.md");
    const magnetic = readRepoFile("docs/source-protocols/prowlarr.md");
    for (const required of ['kind: "pansou"', "panSouAccount", "pluginCount", "channelCount", "tgReachable"]) {
      expect(pan).toContain(required);
    }
    for (const required of ["prowlarr", "PUT /api/agent/config", "indexerIds=-2", "magnet"]) {
      expect(magnetic).toContain(required);
    }
    expect(pan).not.toMatch(/prowlarr|cloudsaver|indexerIds/i);
    expect(magnetic).not.toMatch(/pansou|panSouAccount|盘搜|pluginCount|tgReachable|cloudsaver/i);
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
