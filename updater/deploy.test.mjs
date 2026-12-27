import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const DEPLOY_SOURCE = fileURLToPath(new URL("../scripts/deploy.sh", import.meta.url));
const tempDirs = [];

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function createRepoFixture() {
  const root = mkdtempSync(join(tmpdir(), "deploy-sh-test-"));
  tempDirs.push(root);
  const remote = join(root, "remote.git");
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const log = join(root, "docker.log");
  mkdirSync(remote);
  mkdirSync(repo);
  mkdirSync(bin);
  writeFileSync(log, "");

  const git = (cwd, ...args) => {
    const res = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  git(remote, "init", "--bare", "-b", "main");
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  mkdirSync(join(repo, "scripts"));
  const scriptPath = join(repo, "scripts", "deploy.sh");
  writeFileSync(scriptPath, readFileSync(DEPLOY_SOURCE));
  chmodSync(scriptPath, 0o755);
  writeFileSync(join(repo, "README.md"), "main-v1\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "main v1");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-u", "origin", "main");

  git(repo, "checkout", "-b", "feat/mediary-2");
  writeFileSync(join(repo, "README.md"), "v2-commit\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-m", "v2 commit");
  const v2Sha = git(repo, "rev-parse", "HEAD");
  git(repo, "push", "-u", "origin", "feat/mediary-2");

  // Fake flock (always free) and docker (records calls and answers BUILD_COMMIT / health).
  const writeExe = (name, body) => {
    const p = join(bin, name);
    writeFileSync(p, body);
    chmodSync(p, 0o755);
  };
  writeExe("flock", "#!/bin/sh\nexit 0\n");
  writeExe("docker", `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_LOG"
case "$*" in
  *BUILD_COMMIT*)
    if [ -n "\${FAKE_RUNNING_COMMIT:-}" ]; then printf '%s\\n' "$FAKE_RUNNING_COMMIT"; else printf '%s\\n' "\${GIT_SHA:-}"; fi
    ;;
  *'node -e'*)
    exit 0
    ;;
esac
exit 0
`);

  const runDeploy = (extraEnv = {}) => spawnSync("sh", [scriptPath], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      MEDIARY_DEPLOY_BRANCH: "",
      FAKE_RUNNING_COMMIT: "",
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      DOCKER_LOG: log,
      ...extraEnv,
    },
  });

  return { root, repo, log, git, runDeploy, v2Sha };
}

describe("scripts/deploy.sh", () => {
  it("refuses detached HEAD without MEDIARY_DEPLOY_BRANCH instead of silently checking out main", () => {
    const { repo, log, git, runDeploy, v2Sha } = createRepoFixture();
    git(repo, "checkout", "--detach", v2Sha);
    const res = runDeploy();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("detached HEAD");
    expect(res.stderr).toContain("拒绝自动切换到 main");
    // Still detached at v2Sha — never moved to main!
    expect(git(repo, "rev-parse", "HEAD")).toBe(v2Sha);
    expect(spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: repo }).status).not.toBe(0);
    expect(readFileSync(log, "utf8")).toBe("");
  });

  it("allows detached HEAD only when MEDIARY_DEPLOY_BRANCH names an existing local branch and verifies BUILD_COMMIT", () => {
    const { repo, log, git, runDeploy, v2Sha } = createRepoFixture();
    git(repo, "checkout", "--detach", v2Sha);
    const res = runDeploy({ MEDIARY_DEPLOY_BRANCH: "feat/mediary-2" });
    expect(res.status).toBe(0);
    expect(git(repo, "symbolic-ref", "--short", "HEAD")).toBe("feat/mediary-2");
    expect(res.stdout).toContain("OK: container serves the freshly built commit");
    expect(readFileSync(log, "utf8")).toContain("compose build web updater");
    expect(readFileSync(log, "utf8")).toContain("BUILD_COMMIT");
  });

  it("rejects flag-like, missing, or mismatched MEDIARY_DEPLOY_BRANCH values", () => {
    const { repo, log, git, runDeploy, v2Sha } = createRepoFixture();
    git(repo, "checkout", "--detach", v2Sha);
    expect(runDeploy({ MEDIARY_DEPLOY_BRANCH: "-evil" }).status).toBe(1);
    expect(runDeploy({ MEDIARY_DEPLOY_BRANCH: "does-not-exist" }).status).toBe(1);
    git(repo, "checkout", "feat/mediary-2");
    expect(runDeploy({ MEDIARY_DEPLOY_BRANCH: "main" }).status).toBe(1);
    expect(readFileSync(log, "utf8")).toBe("");
  });

  it("exits non-zero when running container BUILD_COMMIT does not match HEAD", () => {
    const { repo, git, runDeploy } = createRepoFixture();
    git(repo, "checkout", "feat/mediary-2");
    const res = runDeploy({ FAKE_RUNNING_COMMIT: "0".repeat(40) });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("running container commit != HEAD");
  });

  it("compares full refs/heads/<branch> even when a tag shares the branch name", () => {
    const { repo, log, git, runDeploy } = createRepoFixture();
    git(repo, "checkout", "feat/mediary-2");
    git(repo, "tag", "feat/mediary-2");
    expect(runDeploy({ MEDIARY_DEPLOY_BRANCH: "heads/feat/mediary-2" }).status).toBe(1);
    expect(readFileSync(log, "utf8")).toBe("");
    const ok = runDeploy({ MEDIARY_DEPLOY_BRANCH: "feat/mediary-2" });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("OK: container serves the freshly built commit");
  });

  it("ignores inherited host MEDIARY_DEPLOY_BRANCH and FAKE_RUNNING_COMMIT values", () => {
    const { repo, git, runDeploy, v2Sha } = createRepoFixture();
    const prevBranch = process.env.MEDIARY_DEPLOY_BRANCH;
    const prevCommit = process.env.FAKE_RUNNING_COMMIT;
    process.env.MEDIARY_DEPLOY_BRANCH = "feat/mediary-2";
    process.env.FAKE_RUNNING_COMMIT = "0".repeat(40);
    try {
      git(repo, "checkout", "--detach", v2Sha);
      expect(runDeploy().status).toBe(1);
      git(repo, "checkout", "feat/mediary-2");
      expect(runDeploy().status).toBe(0);
    } finally {
      if (prevBranch === undefined) delete process.env.MEDIARY_DEPLOY_BRANCH;
      else process.env.MEDIARY_DEPLOY_BRANCH = prevBranch;
      if (prevCommit === undefined) delete process.env.FAKE_RUNNING_COMMIT;
      else process.env.FAKE_RUNNING_COMMIT = prevCommit;
    }
  });
});
