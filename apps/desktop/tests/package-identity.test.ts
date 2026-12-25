import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_ID } from "../src/app-identity.js";

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");

describe("desktop app identity", () => {
  it("enforces the external Cinema assets at build time and after packaging", () => {
    const { verifyCinema } = createRequire(import.meta.url)("../scripts/verify-cinema.cjs");
    expect(() => verifyCinema()).not.toThrow();
    expect(() => verifyCinema(fileURLToPath(new URL("../resources/cinema/fonts",import.meta.url)))).toThrow(/mediary-osc\.lua/);
    expect(read("../electron-builder.yml")).toMatch(/from: resources\/cinema\s+to: cinema/);
    expect(read("../after-pack.js")).toContain('verifyCinema(path.join(resources, "cinema"))');
    expect(JSON.parse(read("../package.json")).scripts.build).toContain("verify-cinema.cjs");
  });
  it("keeps the package name that picks the user-data folder", () => {
    const pkg = JSON.parse(read("../package.json")) as { name?: unknown; productName?: unknown };
    // Electron's userData = <appData>/<productName ?? name>. Installed apps keep their database
    // in ".../@media-track/desktop"; renaming the package, or adding a productName, would start
    // a new version on an empty folder and the user would see all their data gone.
    expect(pkg.name).toBe("@media-track/desktop");
    expect(pkg.productName).toBeUndefined();
  });

  it("keeps the appId and product name that make a new version replace the old one", () => {
    const builder = read("../electron-builder.yml");
    expect(APP_ID).toBe("sbs.dirtyfancy.mediary-scout");
    expect(builder).toMatch(/^appId: sbs\.dirtyfancy\.mediary-scout$/m);
    expect(builder).toMatch(/^productName: Mediary Scout$/m);
  });
});
