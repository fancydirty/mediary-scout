import { readFileSync, readdirSync } from "node:fs";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import fc from "fast-check";
import { isSourceSetupHost } from "./source-setup-host";
import { sourceSetupPrompt, SOURCE_KIT_REVISION } from "./source-setup-prompt";

function parseSetupManifest(markdown: string): string[] {
  const match = markdown.match(/```text\r?\n([\s\S]*?)\r?\n```/);
  if (!match) throw new Error("Missing download manifest block in docs/agent-setup.md");
  return match[1]!.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean).sort();
}

it("offers one version-matched set of install files with no account data or fallback to the old release", () => {
  const root = new URL("../../../", import.meta.url);
  const page = readFileSync(new URL("docs/agent-setup.md", root), "utf8");
  const kit = new URL("skills/mediary-sources/", root);
  const listed = parseSetupManifest(page);
  const actual = readdirSync(kit, { recursive: true, withFileTypes: true }).filter(s => s.isFile() && !s.name.startsWith("."))
    .map(s => relative(fileURLToPath(kit), s.parentPath + sep + s.name).split(sep).join("/")).sort();
  expect(actual).toEqual(listed);
  expect(parseSetupManifest(page.replace(/\r?\n/g, "\r\n"))).toEqual(actual);
  expect(SOURCE_KIT_REVISION).toMatch(/^[a-f0-9]{40}$/);
  for (const repair of [false, true]) {
    const prompt = sourceSetupPrompt(repair);
    expect(prompt).toContain("/" + SOURCE_KIT_REVISION + "/docs/agent-setup.md ");
    expect(prompt).toContain("--desktop");
    expect(prompt).not.toMatch(/--ticket|127\.0|localhost|\.env|TOKEN|agent\.json|\/main\//);
  }
});

it("never copies an arbitrary host, URL fragment, session secret or page-provided command into the prompt", () => {
  const ticket = "T".repeat(43);
  const local = "http://192.168.3.8:3030";
  expect(sourceSetupPrompt(false, { origin: local, ticket })).toContain(local);
  expect(sourceSetupPrompt(true, { origin: local, ticket })).not.toContain("--desktop");
  for (const origin of ["https://example.com", "http://user:password@127.0.0.1", "http://100.64.8.9", "http://[fd7a:115c:a1e0::2]", "http://169.254.169.254"]) {
    expect(() => sourceSetupPrompt(false, { origin, ticket })).toThrow();
  }
  fc.assert(fc.property(fc.string(), s => {
    expect(() => sourceSetupPrompt(false, { origin: local + "/?key=" + s, ticket })).toThrow();
    expect(() => sourceSetupPrompt(false, { origin: local, ticket: "!" + s })).toThrow();
    expect(isSourceSetupHost("localhost/" + s)).toBe(false);
  }));
});
