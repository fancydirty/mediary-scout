import { STORAGE_BRAND_LABELS } from "@media-track/workflow/storage-brand-labels";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as webSchema from "../../../apps/web/lib/diagnostics/pulse-schema";
import * as workerSchema from "./schema.js";

describe("client ↔ worker pulse schema parity", () => {
  it("locks every protocol constant, regex, and enum array between apps/web and workers/mediary-pulse", () => {
    expect(webSchema.PULSE_SCHEMA_VERSION).toBe(workerSchema.PULSE_SCHEMA_VERSION);
    expect(webSchema.PULSE_ENDPOINT_URL).toBe(workerSchema.PULSE_ENDPOINT_URL);
    expect(webSchema.PULSE_MAX_BODY_BYTES).toBe(4096);
    expect(workerSchema.PULSE_MAX_BODY_BYTES).toBe(4096);
    expect(webSchema.PULSE_PREVIEW_PLACEHOLDER_INSTALL_ID).toBe(
      workerSchema.PULSE_PREVIEW_PLACEHOLDER_INSTALL_ID,
    );
    expect(webSchema.PULSE_RETENTION_DAYS).toBe(90);
    expect(workerSchema.PULSE_RETENTION_DAYS).toBe(90);

    expect(webSchema.PULSE_PLATFORMS).toEqual(workerSchema.PULSE_PLATFORMS);
    expect(webSchema.PULSE_ARCHES).toEqual(workerSchema.PULSE_ARCHES);
    expect(webSchema.PULSE_DRIVE_PROVIDERS).toEqual(workerSchema.PULSE_DRIVE_PROVIDERS);
    expect(webSchema.PULSE_LIBRARY_BUCKETS).toEqual(workerSchema.PULSE_LIBRARY_BUCKETS);
    expect(webSchema.PULSE_SEASON_BUCKETS).toEqual(workerSchema.PULSE_SEASON_BUCKETS);
    expect(webSchema.PULSE_REMOTE_MODES).toEqual(workerSchema.PULSE_REMOTE_MODES);
    expect(webSchema.PULSE_SYNC_ROLES).toEqual(workerSchema.PULSE_SYNC_ROLES);
    expect(webSchema.PULSE_SUBSYSTEMS).toEqual(workerSchema.PULSE_SUBSYSTEMS);
    expect(webSchema.PULSE_ERROR_CODES).toEqual(workerSchema.PULSE_ERROR_CODES);

    expect(webSchema.UUID_V4_RE.source).toBe(workerSchema.UUID_V4_RE.source);
    expect(webSchema.UTC_DAY_RE.source).toBe(workerSchema.UTC_DAY_RE.source);
    expect(webSchema.APP_VERSION_RE.source).toBe(workerSchema.APP_VERSION_RE.source);
  });

  it("includes pikpak from Day 1 (7 drives sorted) and is a superset of STORAGE_BRAND_LABELS", () => {
    const expected7 = [
      "guangya",
      "pan115",
      "pan123",
      "pikpak",
      "quark",
      "tianyi",
      "uc",
    ];
    expect([...webSchema.PULSE_DRIVE_PROVIDERS]).toEqual(expected7);
    expect([...workerSchema.PULSE_DRIVE_PROVIDERS]).toEqual(expected7);

    const pulseSet = new Set<string>(webSchema.PULSE_DRIVE_PROVIDERS);
    for (const registeredBrand of Object.keys(STORAGE_BRAND_LABELS)) {
      expect(
        pulseSet.has(registeredBrand),
        `STORAGE_BRAND_LABELS brand "${registeredBrand}" missing from PULSE_DRIVE_PROVIDERS`,
      ).toBe(true);
    }
  });

  it("PBT: web and worker validatePulsePayload agree on every valid and arbitrary mutated payload", () => {
    const referenceNow = new Date("2027-01-02T12:00:00.000Z");

    const uuidV4Arb = fc
      .tuple(
        fc.stringMatching(/^[0-9a-f]{8}$/),
        fc.stringMatching(/^[0-9a-f]{4}$/),
        fc.stringMatching(/^[0-9a-f]{3}$/),
        fc.constantFrom("8", "9", "a", "b"),
        fc.stringMatching(/^[0-9a-f]{3}$/),
        fc.stringMatching(/^[0-9a-f]{12}$/),
      )
      .map(([a, b, c, variant, d, e]) => `${a}-${b}-4${c}-${variant}${d}-${e}`);

    const validPayloadArb = fc
      .record({
        schemaVersion: fc.constant(1 as const),
        installId: uuidV4Arb,
        day: fc.constantFrom("2027-01-01", "2027-01-02", "2027-01-03"),
        appVersion: fc.constantFrom(
          "v2027.01.02",
          "v2027.01.02.2",
          "2026.1228.0",
          "git-f4771368",
          "dev",
          "unknown",
        ),
        platform: fc.constantFrom(...workerSchema.PULSE_PLATFORMS),
        arch: fc.constantFrom(...workerSchema.PULSE_ARCHES),
        driveProviders: fc
          .uniqueArray(fc.constantFrom(...workerSchema.PULSE_DRIVE_PROVIDERS), { maxLength: 7 })
          .map((arr) => [...arr].sort()),
        hasSearchConnector: fc.boolean(),
        hasLlmConfigured: fc.boolean(),
        hasSubtitleKey: fc.boolean(),
        libraryTitlesBucket: fc.constantFrom(...workerSchema.PULSE_LIBRARY_BUCKETS),
        trackedSeasonsBucket: fc.constantFrom(...workerSchema.PULSE_SEASON_BUCKETS),
        virtualEmbyEnabled: fc.boolean(),
        remoteAccessMode: fc.constantFrom(...workerSchema.PULSE_REMOTE_MODES),
        lanAuthEnabled: fc.boolean(),
        syncRole: fc.constantFrom(...workerSchema.PULSE_SYNC_ROLES),
        playbackSucceeded24h: fc.boolean(),
        acquisitionSucceeded24h: fc.boolean(),
        errorPairs: fc
          .uniqueArray(
            fc.tuple(
              fc.constantFrom(...workerSchema.PULSE_SUBSYSTEMS),
              fc.constantFrom(...workerSchema.PULSE_ERROR_CODES),
            ),
            {
              maxLength: 10,
              selector: ([sub, code]) => `${sub}:${code}`,
            },
          )
          .chain((pairs) =>
            fc
              .array(fc.integer({ min: 1, max: 10000 }), {
                minLength: pairs.length,
                maxLength: pairs.length,
              })
              .map((counts) =>
                pairs
                  .map(([subsystem, code], idx) => ({
                    subsystem,
                    code,
                    count: counts[idx] ?? 1,
                  }))
                  .sort(
                    (a, b) =>
                      a.subsystem.localeCompare(b.subsystem) || a.code.localeCompare(b.code),
                  ),
              ),
          ),
      })
      .map((r) => ({
        schemaVersion: r.schemaVersion,
        installId: r.installId,
        day: r.day,
        appVersion: r.appVersion,
        platform: r.platform,
        arch: r.arch,
        funnel: {
          driveProviders: r.driveProviders,
          hasSearchConnector: r.hasSearchConnector,
          hasLlmConfigured: r.hasLlmConfigured,
          hasSubtitleKey: r.hasSubtitleKey,
          libraryTitlesBucket: r.libraryTitlesBucket,
          trackedSeasonsBucket: r.trackedSeasonsBucket,
          virtualEmbyEnabled: r.virtualEmbyEnabled,
          remoteAccessMode: r.remoteAccessMode,
          lanAuthEnabled: r.lanAuthEnabled,
          syncRole: r.syncRole,
          playbackSucceeded24h: r.playbackSucceeded24h,
          acquisitionSucceeded24h: r.acquisitionSucceeded24h,
        },
        errors: r.errorPairs,
      }));

    fc.assert(
      fc.property(validPayloadArb, (payload) => {
        const w1 = webSchema.validatePulsePayload(payload, { referenceNow });
        const w2 = workerSchema.validatePulsePayload(payload, { referenceNow });
        expect(w1.ok).toBe(true);
        expect(w2.ok).toBe(true);
        expect(w1).toEqual(w2);
        if (w1.ok && w2.ok) {
          expect(webSchema.canonicalizePulsePayload(w1.payload)).toBe(
            workerSchema.canonicalizePulsePayload(w2.payload),
          );
          expect(Buffer.byteLength(JSON.stringify(w1.payload), "utf8")).toBeLessThanOrEqual(
            workerSchema.PULSE_MAX_BODY_BYTES,
          );
        }
      }),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(fc.anything(), (arbitraryInput) => {
        const w1 = webSchema.validatePulsePayload(arbitraryInput, { referenceNow });
        const w2 = workerSchema.validatePulsePayload(arbitraryInput, { referenceNow });
        expect(w1).toEqual(w2);
      }),
      { numRuns: 100 },
    );
  });
});
