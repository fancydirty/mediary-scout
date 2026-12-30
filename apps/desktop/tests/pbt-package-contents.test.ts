import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL("../", import.meta.url));
const builder = parse(readFileSync(path.join(desktop, "electron-builder.yml"), "utf8"));
const { FileMatcher } = require("app-builder-lib/out/fileMatcher");
const { resolveArch, trimStandalone } = require("../after-pack.js");

describe("desktop distribution contains the runtime only", () => {
  it("keeps the shell free of server dependencies and compiled tests", () => {
    const pkg = require("../package.json");
    expect(pkg.dependencies?.["better-sqlite3"]).toBeUndefined();
    const filter = new FileMatcher(desktop, "out", (p: string) => p, builder.files).createFilter();
    const accepts = (name: string) => filter(path.join(desktop, name), { isDirectory: () => false });
    for (const name of ["dist/main.js", "dist/preload.js", "package.json"]) expect(accepts(name)).toBe(true);
    for (const name of ["dist/mpv-player.test.js", "dist/lib.d.ts", "node_modules/better-sqlite3/deps/sqlite3/sqlite3.c"]) {
      expect(accepts(name)).toBe(false);
    }
  });

  for (const [platform, arch, other] of [["darwin", "arm64", "win32-x64"], ["win32", "x64", "darwin-arm64"]] as const) {
    it(`removes build inputs, keeps runtime paths and notices on ${platform}`, () => {
      const resources = mkdtempSync(path.join(tmpdir(), "mediary-pack-"));
      const put = (name: string) => {
        const file = path.join(resources, name);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, name);
      };
      try {
        const keep = ["bin/notices/LICENSE.GPL", "bin/mpv.app/Contents/.gitkeep", "bin/mpv.exe",
          "cinema/Geist-OFL.txt", "cinema/fonts/Geist-Regular.ttf", "app/apps/web/BUILD_COMMIT", "app/apps/web/server.js",
          "app/apps/web/.next/server/chunks/chunk.js", "app/apps/web/.next/server/app/api/test/route.js",
          "app/apps/web/.next/server/app-paths-manifest.json", "app/apps/web/.next/static/media/geist.woff2",
          "app/node_modules/better-sqlite3/build/Release/better_sqlite3.node", "app/node_modules/better-sqlite3/lib/index.js",
          "app/node_modules/effect/dist/http-api/HttpApiClient.js", "app/node_modules/codec/decoder.wasm",
          "app/node_modules/codec/LICENSE.md", "app/node_modules/codec/NOTICE", "app/node_modules/codec/package.json",
          `app/node_modules/@img/sharp-${platform}-${arch}/lib/sharp.node`,
          `app/node_modules/@img/sharp-libvips-${platform}-${arch}/lib/vips.${platform === "darwin" ? "dylib" : "dll"}`,
          "app/node_modules/some-js-pkg/deps/vendor.js"];
        const remove = ["app/apps/web/.next/server/app/page.js.nft.json", "app/apps/web/.next/static/chunk.js.map",
          "app/node_modules/better-sqlite3/deps/sqlite3/sqlite3.c", "app/node_modules/better-sqlite3/deps/download.sh",
          "app/node_modules/better-sqlite3/binding.gyp", "app/node_modules/native-addon/deps/vendor/helper.js",
          "app/node_modules/native-addon/binding.gyp", "app/node_modules/lib/src/native.hpp", "app/node_modules/lib/src/a.cpp",
          "app/node_modules/lib/index.d.ts", "app/node_modules/lib/index.d.mts", "app/node_modules/lib/README.md",
          "app/node_modules/lib/benchmark/run.js", "app/node_modules/lib/tests/data.json",
          "app/node_modules/effect/dist/http-api/internal/httpApiScalar.js",
          "app/node_modules/effect/dist/http-api/internal/httpApiSwagger.js",
          `app/node_modules/@img/sharp-${other}/lib/sharp.node`, "app/node_modules/lib/prebuilds/linux-x64/addon.node"];
        fc.assert(fc.property(fc.stringMatching(/^[a-f0-9]{16}$/), hash => {
          const hashed = "app/apps/web/.next/node_modules/better-sqlite3-" + hash;
          const runtime = [...keep, hashed + "/build/Release/better_sqlite3.node"];
          const junk = [...remove, hashed + "/deps/sqlite3/sqlite3.c"];
          [...runtime, ...junk].forEach(put);
          trimStandalone(path.join(resources, "app"), platform, arch);
          for (const name of runtime) expect(readFileSync(path.join(resources, name), "utf8")).toBe(name);
          for (const name of junk) expect(existsSync(path.join(resources, name)), name).toBe(false);
        }), { numRuns: 4 });
        put("outside/deps/sqlite3.c");
        symlinkSync(path.join(resources, "outside"), path.join(resources, "app/node_modules/linked"), "junction");
        trimStandalone(path.join(resources, "app"), platform, arch);
        expect(existsSync(path.join(resources, "outside/deps/sqlite3.c"))).toBe(true);
      } finally {
        rmSync(resources, { recursive: true, force: true });
      }
    });
  }

  it("maps electron-builder context.arch enum values instead of reading process.arch", () => {
    expect(resolveArch(0)).toBe("ia32");
    expect(resolveArch(1)).toBe("x64");
    expect(resolveArch(2)).toBe("armv7l");
    expect(resolveArch(3)).toBe("arm64");
    expect(resolveArch(4)).toBe("universal");
    expect(resolveArch("arm64")).toBe("arm64");
    expect(resolveArch(undefined)).toBe(process.arch);
  });
});
