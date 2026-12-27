import { describe, expect, it } from "vitest";
import {
  legacyMediaLibraryFolderName,
  matchesMediaLibraryFolderName,
  mediaLibraryFolderName,
  sanitizeCloudFolderTitle,
  tmdbIdFromMediaLibraryFolderName,
} from "./media-library-folder.js";

describe("mediaLibraryFolderName (R6.09 Quark/UC 14012 asterisk boundary)", () => {
  it("converts ASCII asterisk to fullwidth ＊ without altering suffix or metadata semantics", () => {
    expect(
      mediaLibraryFolderName({ title: "雷霆特攻队*", year: 2025, tmdbId: 986056 }),
    ).toBe("雷霆特攻队＊ (2025) {tmdb-986056}");
    expect(tmdbIdFromMediaLibraryFolderName("雷霆特攻队＊ (2025) {tmdb-986056}")).toBe(986056);
    expect(
      matchesMediaLibraryFolderName("雷霆特攻队＊ (2025) {tmdb-986056}", {
        title: "雷霆特攻队*",
        year: 2025,
        tmdbId: 986056,
      }),
    ).toBe(true);
  });

  it("handles illegal characters, control characters, empty names, already-fullwidth, idempotence, and same-name different-year", () => {
    expect(sanitizeCloudFolderTitle("a/b\\c*d?e:f\"g<h>i|j")).toBe("a／b＼c＊d？e：f＂g＜h＞i｜j");
    expect(sanitizeCloudFolderTitle("雷霆\x00\x1f特攻队*\x7f")).toBe("雷霆特攻队＊");
    expect(sanitizeCloudFolderTitle("   \x00\n  ")).toBe("未命名作品");
    const once = sanitizeCloudFolderTitle("雷霆特攻队＊");
    expect(once).toBe("雷霆特攻队＊");
    expect(sanitizeCloudFolderTitle(once)).toBe(once);

    // Same name, different year stays distinct; legacy reuse works.
    expect(legacyMediaLibraryFolderName({ title: "雷霆特攻队*", year: 2025 })).toBe("雷霆特攻队＊ (2025)");
    expect(
      matchesMediaLibraryFolderName("雷霆特攻队＊ (2024) {tmdb-986056}", {
        title: "雷霆特攻队*",
        year: 2025,
        tmdbId: 986056,
      }),
    ).toBe(false);
    expect(
      matchesMediaLibraryFolderName("雷霆特攻队＊ (2025) {tmdb-111111}", {
        title: "雷霆特攻队*",
        year: 2025,
        tmdbId: 986056,
      }),
    ).toBe(false);
  });
});
