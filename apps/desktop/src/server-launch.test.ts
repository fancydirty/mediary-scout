import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildServerEnv } from "./server-launch.js";

describe("buildServerEnv", () => {
  it("injects MEDIA_TRACK_APP_VERSION when appVersion is provided and omits it otherwise", () => {
    const sqlitePath = path.join("/tmp", "mediary", "mediary.db");
    const withoutVersion = buildServerEnv({
      port: 3400,
      sqlitePath,
      baseEnv: {},
      packaged: true,
    });
    expect(withoutVersion.MEDIA_TRACK_DESKTOP).toBe("1");
    expect(withoutVersion).not.toHaveProperty("MEDIA_TRACK_APP_VERSION");

    const withVersion = buildServerEnv({
      port: 3400,
      sqlitePath,
      baseEnv: { MEDIA_TRACK_APP_VERSION: "stale-env-version" },
      packaged: true,
      appVersion: "2026.1228.0",
    });
    expect(withVersion.MEDIA_TRACK_APP_VERSION).toBe("2026.1228.0");
  });
});
