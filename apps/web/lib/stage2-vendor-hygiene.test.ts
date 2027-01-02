import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const directories = ["packages/workflow/src", "apps/web/app", "apps/web/components", "apps/web/lib", "apps/desktop/src"];
const retired = /252035|idatariver|api-shoulei-ssl|geilijiasu|pansou-provider|haisou-provider|xunlei-subtitle-provider|fish2018\/pansou/gi;

function* sourceFiles(directory: string): Iterable<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (entry.isFile() && !/\.test\./.test(entry.name)) yield path;
  }
}

it("does not ship retired discovery identifiers in live sources or deployment defaults", () => {
  const paths = [join(root, "docker-compose.yml"), join(root, ".env.example")];
  for (const directory of directories) paths.push(...sourceFiles(join(root, directory)));
  const matches = paths.flatMap((path) => {
    const filename = relative(root, path);
    return Array.from(`${filename}\n${readFileSync(path, "utf8")}`.matchAll(retired), (match) => ({
      path: filename, identifier: match[0],
    }));
  });
  expect(matches).toEqual([]);
});

const vendor = /pansou|haisou|盘搜|海搜/i;

it("keeps driver names and legacy environment keys out of every page, component and filename", () => {
  const offenders: string[] = [];
  for (const dir of ["apps/web/app", "apps/web/components"]) {
    for (const file of sourceFiles(join(root, dir))) {
      const name = relative(root, file);
      if (vendor.test(name) || vendor.test(readFileSync(file, "utf8"))) offenders.push(name);
    }
  }
  expect(offenders).toEqual([]);
});

// Only module specifiers and the exact persisted input keys may contain a
// historical identifier. In particular, reject bare names in labels/errors.
function visibleIdentifiers(filename: string, text: string) {
  const file = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  function visit(node: ts.Node) {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) && vendor.test(node.text)) {
      const parent = node.parent;
      if (node.text === "./pansou.js" && (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent))) return;
      if (filename === "packages/workflow/src/runtime-policy.ts" && node.text === "pansou" &&
          ts.isVariableDeclaration(parent) && parent.name.getText(file) === "COMPAT_SEARCH_DRIVER") return;
      if (filename === "apps/web/lib/sync/primary-vault.ts" && ["pansou_base_url", "haisou_api_key"].includes(node.text) &&
          ts.isArrayLiteralExpression(parent) && parent.parent.parent.getText(file).startsWith("LEGACY_DISCOVERY_CONFIG_KEYS =")) return;
      lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return lines;
}

it("keeps runtime messages, manifests and template strings neutral while retaining exact legacy read keys", () => {
  const offenders: Record<string, number[]> = {};
  for (const dir of ["packages/workflow/src", "apps/web/lib"]) {
    for (const file of sourceFiles(join(root, dir))) {
      const name = relative(root, file).replaceAll("\\", "/"), text = readFileSync(file, "utf8");
      if (!vendor.test(text)) continue;
      const lines = /\.[cm]?[jt]sx?$/.test(name) ? visibleIdentifiers(name, text) : [1];
      if (lines.length) offenders[name] = lines;
    }
  }
  expect(offenders).toEqual({});
  expect(visibleIdentifiers("example.ts", 'const label = "PanSou";\nthrow Error(`HAISOU_API_KEY ${reason}`);')).toEqual([1, 2]);
});
