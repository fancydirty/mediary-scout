import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import * as sync from "../src/sync/index.js";

export const retired = [
  "MediarySyncHttpClient", "deriveVaultKeys", "formatMasterSyncKey", "generateMasterSyncKey",
  "formatSyncPairingUri", "parseMasterSyncKey", "parseMasterSyncKeyOrUri", "parseSyncPairingUri",
  "parseCinemaLink", "cinemaServiceId", "LINK_REQUEST_PREFIX", "LINK_WINDOW_MS", "cinemaExecutors",
  "readCinemaPolicy", "CINEMA_KEY", "validateSyncServerUrl",
];
it.each(retired)("does not expose retired %s from the portable entry", name => {
  expect(sync).not.toHaveProperty(name);
});
it.each(["pair", "link", "rotate", "reveal", "enable", "role", "cinema", "unlink", "evict-device",
  "dismiss-notice", "drive-mode", "sync-now", "cancel-order"])("does not bundle the old /api/sync/%s route", action => {
  expect(existsSync("apps/web/app/api/sync/" + action + "/route.ts")).toBe(false);
});
it("retires browser invitations without removing current Sync device onboarding", () => {
  expect(existsSync("apps/web/app/api/auth/pair/route.ts")).toBe(false);
  expect(existsSync("apps/web/app/login/pairing.ts")).toBe(false);
  expect(existsSync("apps/web/app/api/sync/v2/route.ts")).toBe(true);
});
it("keeps no fallback in the runtime or Worker", () => {
  for (const path of ["apps/web/components/settings/phone-pairing.tsx", "apps/web/lib/sync/cinema-link.ts", "apps/web/app/api/sync/mutation.ts"]) {
    expect(existsSync(path)).toBe(false);
  }
  for (const path of ["apps/web/lib/sync/index.ts", "apps/web/lib/sync-types.ts", "packages/workflow/src/sync/client.ts",
    "packages/workflow/src/sync/key.ts", "workers/mediary-sync/src/handler.ts", "workers/mediary-sync/src/d1-store.ts"]) {
    expect(readFileSync(path, "utf8"), path).not.toMatch(/collectLink|offerLink|offerCinemaLink|\/v1\/links|MS1-|keyOrUri|maskedKey|serverUrl|defaultServerUrl|isCustomServerUrl|auth-token/);
  }
});
