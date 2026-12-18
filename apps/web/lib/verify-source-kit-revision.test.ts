import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { extractPinnedRevision, verifySourceKitRevision } from "../../../scripts/verify-source-kit-revision.mjs";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tempDirs: string[] = [];

function createFixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), "mediary-verify-kit-"));
  tempDirs.push(dir);

  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
      { cwd: dir, encoding: "utf8" },
    ).trim();

  git("init", "--quiet", "-b", "fixture");
  for (const rel of ["docs/agent-setup.md", "docs/sources.md", "docs/agent-api.md", "apps/web/lib/source-setup-prompt.ts"]) {
    const dest = resolve(dir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(resolve(repoRoot, rel), dest);
  }
  cpSync(resolve(repoRoot, "skills/mediary-sources"), resolve(dir, "skills/mediary-sources"), { recursive: true });
  cpSync(resolve(repoRoot, "docs/source-protocols"), resolve(dir, "docs/source-protocols"), { recursive: true });

  const promptPath = resolve(dir, "apps/web/lib/source-setup-prompt.ts");
  const guidePath = resolve(dir, "docs/agent-setup.md");

  const commitAll = (message: string) => {
    git("add", "-f", "--", "apps", "skills", "docs");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };

  const setPin = (sha: string) => {
    const updated = readFileSync(promptPath, "utf8").replace(
      /export const SOURCE_KIT_REVISION = "[0-9a-f]{40}";/,
      `export const SOURCE_KIT_REVISION = "${sha}";`,
    );
    writeFileSync(promptPath, updated, "utf8");
    return updated;
  };

  const base = commitAll("first kit");
  const normalPrompt = setPin(base);
  commitAll("pin base");

  return { dir, git, promptPath, guidePath, commitAll, setPin, base, normalPrompt };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("extractPinnedRevision (TypeScript AST)", () => {
  const good = "a".repeat(40);
  const bad = "0".repeat(40);

  it("extracts the real exported string literal and ignores comments or strings", () => {
    expect(
      extractPinnedRevision(`
        // export const SOURCE_KIT_REVISION = "${good}";
        /* export const SOURCE_KIT_REVISION = "${good}"; */
        const decoy = 'export const SOURCE_KIT_REVISION = "${good}";';
        export const SOURCE_KIT_REVISION = "${bad}";
      `),
    ).toBe(bad);

    expect(extractPinnedRevision(`export const SOURCE_KIT_REVISION: string = '${good}' as const;`)).toBe(good);
    expect(extractPinnedRevision(`const REV = \`${good}\`; export { REV as SOURCE_KIT_REVISION };`)).toBe(good);
  });

  it("rejects non-const, non-literal, unexported, duplicate, re-exported, or malformed declarations", () => {
    const invalidCases = [
      `const SOURCE_KIT_REVISION = "${good}";`,
      `export let SOURCE_KIT_REVISION = "${good}";`,
      `const half = "${"a".repeat(20)}"; export const SOURCE_KIT_REVISION = half + half;`,
      `export const SOURCE_KIT_REVISION = "${good}"; export const SOURCE_KIT_REVISION = "${bad}";`,
      `export { SOURCE_KIT_REVISION } from "./other";`,
      `export declare const SOURCE_KIT_REVISION: "${good}";`,
      `export const SOURCE_KIT_REVISION = "${good}"; /* unclosed comment`,
      `export const SOURCE_KIT_REVISION = "main";`,
    ];
    for (const source of invalidCases) {
      expect(() => extractPinnedRevision(source), source).toThrow();
    }
  });
});

describe("verifySourceKitRevision", () => {
  it("pins each on-demand protocol independently of the initial download", () => {
    const { dir, commitAll } = createFixtureRepo();
    const before = verifySourceKitRevision({ repoRoot: dir });
    expect(before.extraRevDocs).toEqual(["docs/source-protocols/pansou.md", "docs/source-protocols/prowlarr.md"]);
    const path = "docs/source-protocols/prowlarr.md";
    writeFileSync(resolve(dir, path), "drift");
    commitAll("modified reference");
    for (const snapshot of [null, "HEAD"]) {
      const result = verifySourceKitRevision({ repoRoot: dir, snapshot });
      expect(result.failures).toContainEqual(expect.stringContaining(path));
    }
  });

  it("verifies baseline, blocks comment spoofing, catches tracked dotfiles, supports non-ASCII names, and allows rebased identical commits", () => {
    const { dir, git, promptPath, guidePath, commitAll, setPin, base, normalPrompt } = createFixtureRepo();

    // Baseline passes for both working tree and --snapshot HEAD.
    expect(verifySourceKitRevision({ repoRoot: dir }).failures).toEqual([]);
    expect(verifySourceKitRevision({ repoRoot: dir, snapshot: "HEAD" }).failures).toEqual([]);

    // Comment spoofing cannot bypass a bad/missing exported revision.
    writeFileSync(promptPath, `// export const SOURCE_KIT_REVISION = "${base}";\n${normalPrompt.replace(base, "0".repeat(40))}`, "utf8");
    expect(() => verifySourceKitRevision({ repoRoot: dir })).toThrow(/missing from local Git objects/);
    writeFileSync(promptPath, normalPrompt, "utf8");

    // Untracked OS junk dotfile is ignored, while Git-tracked dotfiles are detected.
    writeFileSync(resolve(dir, "skills/mediary-sources/.DS_Store"), "junk", "utf8");
    expect(verifySourceKitRevision({ repoRoot: dir }).failures).toEqual([]);
    rmSync(resolve(dir, "skills/mediary-sources/.DS_Store"));

    const hidden = resolve(dir, "skills/mediary-sources/scripts/.other.mjs");
    writeFileSync(hidden, "export const c = 1;\n", "utf8");
    git("add", "-f", "--", "skills/mediary-sources/scripts/.other.mjs");
    const hiddenRes = verifySourceKitRevision({ repoRoot: dir });
    expect(hiddenRes.failures.some((f) => f.includes(".other.mjs"))).toBe(true);
    git("rm", "-qf", "skills/mediary-sources/scripts/.other.mjs");

    // Non-ASCII filenames work cleanly across working tree and --snapshot HEAD (Git -z NUL paths).
    const unicodeRel = "skills/mediary-sources/references/说明.md";
    writeFileSync(resolve(dir, unicodeRel), "example\n", "utf8");
    writeFileSync(
      guidePath,
      readFileSync(guidePath, "utf8").replace("references/research.md\n", "references/research.md\nreferences/说明.md\n"),
      "utf8",
    );
    const newer = commitAll("nonascii names");
    setPin(newer);
    commitAll("pin nonascii");
    expect(verifySourceKitRevision({ repoRoot: dir }).failures).toEqual([]);
    expect(verifySourceKitRevision({ repoRoot: dir, snapshot: "HEAD" }).failures).toEqual([]);

    // Independent (non-ancestor) commit with identical tree passes (e.g. after squash/rebase).
    const treeSha = git("rev-parse", `${newer}^{tree}`);
    const forkCommit = git("commit-tree", treeSha, "-m", "independent identical kit");
    setPin(forkCommit);
    commitAll("pin independent commit");
    expect(verifySourceKitRevision({ repoRoot: dir }).failures).toEqual([]);
    expect(verifySourceKitRevision({ repoRoot: dir, snapshot: "HEAD" }).failures).toEqual([]);

    // Tree object (non-commit) is rejected even though the SHA exists locally.
    setPin(treeSha);
    expect(() => verifySourceKitRevision({ repoRoot: dir })).toThrow(/missing from local Git objects/);

    // Restoring pin and mutating 1 byte in working tree fails working-tree check while --snapshot HEAD still passes.
    setPin(forkCommit);
    writeFileSync(resolve(dir, unicodeRel), "drifted\n", "utf8");
    const driftRes = verifySourceKitRevision({ repoRoot: dir });
    expect(driftRes.failures.some((f) => f.includes("content drift") && f.includes("说明.md"))).toBe(true);
    expect(verifySourceKitRevision({ repoRoot: dir, snapshot: "HEAD" }).failures).toEqual([]);

    // Committing drifted content without re-pinning fails --snapshot HEAD too.
    commitAll("drifted without repin");
    const headDrift = verifySourceKitRevision({ repoRoot: dir, snapshot: "HEAD" });
    expect(headDrift.failures.some((f) => f.includes("content drift") && f.includes("说明.md"))).toBe(true);
  });
});
