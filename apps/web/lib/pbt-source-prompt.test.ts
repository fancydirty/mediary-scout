import { readFileSync } from "node:fs";
import { listWorktreeSkillFiles, parseManifest } from "../../../scripts/verify-source-kit-revision.mjs";
import { expect, it } from "vitest";
import fc from "fast-check";
import { isSourceSetupHost } from "./source-setup-host";
import { sourceSetupPrompt, SOURCE_KIT_REVISION } from "./source-setup-prompt";

it("offers one version-matched set of install files with no account data or fallback to the old release", () => {
  const root = new URL("../../../", import.meta.url);
  const page = readFileSync(new URL("docs/agent-setup.md", root), "utf8");
  const actual = listWorktreeSkillFiles().map(file => file.slice("skills/mediary-sources/".length));
  expect(parseManifest(page)).toEqual(actual);
  expect(parseManifest(page.replace(/\r?\n/g, "\r\n"))).toEqual(actual);
  expect(SOURCE_KIT_REVISION).toMatch(/^[a-f0-9]{40}$/);
  for (const repair of [false, true]) {
    const prompt = sourceSetupPrompt(repair);
    expect(prompt).toContain("/" + SOURCE_KIT_REVISION + "/docs/agent-setup.md ");
    expect(prompt).toContain("--desktop");
    expect(prompt).toMatch(/PikPak.*magnet/);
    expect(prompt).not.toMatch(/--ticket|127\.0|localhost|\.env|TOKEN|agent\.json|\/main\//);
  }
});

it("never copies an arbitrary host, URL fragment, session secret or page-provided command into the prompt", () => {
  const ticket = "T".repeat(43);
  const local = "http://192.168.3.8:3030";
  expect(sourceSetupPrompt(false, { origin: local, ticket })).toContain(local);
  expect(sourceSetupPrompt(true, { origin: local, ticket })).not.toContain("--desktop");
  for (const bad of [ticket.slice(1), ticket + "T", ticket + " --admin", ticket + "\n"]) {
    expect(() => sourceSetupPrompt(false, { origin: local, ticket: bad })).toThrow();
  }
  for (const origin of ["https://example.com", "http://user:password@127.0.0.1", "http://100.64.8.9", "http://[fd7a:115c:a1e0::2]", "http://169.254.169.254"]) {
    expect(() => sourceSetupPrompt(false, { origin, ticket })).toThrow();
  }
  fc.assert(fc.property(fc.string(), s => {
    expect(() => sourceSetupPrompt(false, { origin: local + "/?key=" + s, ticket })).toThrow();
    expect(() => sourceSetupPrompt(false, { origin: local, ticket: "!" + s })).toThrow();
    expect(isSourceSetupHost("localhost/" + s)).toBe(false);
  }));
});

it("asks for a coverage check and a measured repair without suggesting a service", () => {
  for (const target of [undefined, { origin: "http://127.0.0.1:3300", ticket: "A".repeat(43) }]) {
    const prompt = sourceSetupPrompt(true, target);
    for (const goal of ["电影", "剧集", "动画", "保留", "另接", "前后"]) expect(prompt).toContain(goal);
    expect(prompt).toContain("不要获取影片或改动网盘");
    expect(prompt).toContain("已有服务够用就停");
  }
});
