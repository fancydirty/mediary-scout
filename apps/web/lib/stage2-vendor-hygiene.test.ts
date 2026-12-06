import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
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
