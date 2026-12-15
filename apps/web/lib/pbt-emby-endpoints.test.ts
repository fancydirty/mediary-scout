import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  chooseManualEmbyMode,
  classifyEmbyHostScope,
  composeEmbyEndpoints,
  describeEmbyDriveScope,
  detectCurrentAccessMode,
  INITIAL_EMBY_SELECTION_STATE,
  normalizeEmbyOrigin,
  parseEmbyEndpoint,
  reconcileEmbySelection,
  resolveActiveEmbyMode,
  resolveEmbyEndpoints,
  type EmbyEndpointMode,
  type VirtualEmbyEndpoints,
} from "./emby-endpoints";

const arbPort = fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined });
const arbLanProto = fc.constantFrom("http", "https");

const arbLanIpv4 = fc.oneof(
  fc.tuple(fc.constant(10), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 1, max: 254 })),
  fc.tuple(fc.constant(172), fc.integer({ min: 16, max: 31 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 1, max: 254 })),
  fc.tuple(fc.constant(192), fc.constant(168), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 1, max: 254 })),
  fc.tuple(fc.constant(127), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 1, max: 254 })),
  fc
    .tuple(fc.constant(100), fc.integer({ min: 64, max: 127 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 1, max: 254 }))
    .filter(([, b, c, d]) => !(b === 100 && c === 100 && d === 200)),
).map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

const arbLanIpv6 = fc
  .tuple(
    fc.oneof(
      fc.integer({ min: 0xfc00, max: 0xfdff }),
      fc.integer({ min: 0xfe80, max: 0xfebf }),
    ),
    fc.integer({ min: 0, max: 0xffff }),
    fc.integer({ min: 0, max: 0xffff }),
    fc.integer({ min: 1, max: 0xffff }),
  )
  .filter(([h0, h1, , h7]) => !(h0 === 0xfd00 && h1 === 0x0ec2 && h7 === 0x0254))
  .map(([h0, h1, h2, h7]) => `[${h0.toString(16)}:${h1.toString(16)}:${h2.toString(16)}::${h7.toString(16)}]`);

const arbHostnameLabel = fc
  .tuple(
    fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz".split("")),
    fc.string({
      unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789-".split("")),
      minLength: 0,
      maxLength: 10,
    }),
    fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
  )
  .map(([start, mid, end]) => (mid.length === 0 ? `${start}${end}` : `${start}${mid}${end}`));

const arbLanHostname = fc
  .oneof(
    arbHostnameLabel.filter((h) => h !== "metadata"),
    fc
      .tuple(
        arbHostnameLabel,
        fc.constantFrom(".local", ".lan", ".home.arpa", ".localdomain", ".internal", ".home", ".localhost"),
      )
      .map(([name, suffix]) => `${name}${suffix}`),
  )
  .filter((h) => h !== "host.docker.internal" && h !== "gateway.docker.internal");

const arbLanHost = fc.oneof(arbLanIpv4, arbLanIpv6, fc.constant("[::1]"), arbLanHostname);

const arbPublicDomain = fc
  .tuple(
    arbHostnameLabel,
    arbHostnameLabel,
    fc.constantFrom("com", "app", "net", "org", "cn", "io", "sbs"),
  )
  .map(([sub, second, tld]) => `${sub}.${second}.${tld}`)
  .filter((d) => !d.endsWith(".localtest.me") && !d.endsWith(".ts.net"));

const arbPublicIpv4 = fc
  .tuple(
    fc.integer({ min: 1, max: 223 }).filter((a) => a !== 10 && a !== 127),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 1, max: 254 }),
  )
  .filter(([a, b]) => {
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    return true;
  })
  .map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

const arbPublicIpv6 = fc
  .tuple(
    fc.integer({ min: 0x2000, max: 0x3fff }),
    fc.integer({ min: 0, max: 0xffff }),
    fc.integer({ min: 0, max: 0xffff }),
    fc.integer({ min: 1, max: 0xffff }),
  )
  .filter(([h0, h1]) => !(h0 === 0x2001 && h1 === 0x0002))
  .map(([h0, h1, h2, h7]) => `[${h0.toString(16)}:${h1.toString(16)}:${h2.toString(16)}::${h7.toString(16)}]`);

const arbPublicHost = fc.oneof(arbPublicDomain, arbPublicIpv4, arbPublicIpv6);

const arbValidLanOrigin = fc
  .tuple(arbLanProto, arbLanHost, arbPort, fc.boolean())
  .map(([proto, host, port, trailingSlash]) => `${proto}://${host}${port ? `:${port}` : ""}${trailingSlash ? "/" : ""}`);

const arbValidPublicOrigin = fc
  .tuple(arbPublicHost, arbPort, fc.boolean())
  .map(([host, port, trailingSlash]) => `https://${host}${port ? `:${port}` : ""}${trailingSlash ? "/" : ""}`);

describe("emby-endpoints property-based invariants", () => {
  it("LAN and Public origin classification are strictly disjoint across arbitrary inputs", () => {
    fc.assert(
      fc.property(
        fc.oneof(arbValidLanOrigin, arbValidPublicOrigin, fc.webUrl(), fc.string()),
        (candidate) => {
          const asLan = normalizeEmbyOrigin(candidate, "lan");
          const asPublic = normalizeEmbyOrigin(candidate, "public");
          expect(asLan !== null && asPublic !== null).toBe(false);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("valid LAN and Public origins round-trip losslessly through split-field protocol/host/port", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          arbValidLanOrigin.map((raw) => ({ raw, mode: "lan" as const })),
          arbValidPublicOrigin.map((raw) => ({ raw, mode: "public" as const })),
        ),
        ({ raw, mode }) => {
          const parsed = parseEmbyEndpoint(raw, mode);
          expect(parsed).not.toBeNull();
          const ep = parsed!;

          // Base origin is canonical, idempotent, and free of trailing slashes/paths/queries/credentials
          expect(ep.origin.endsWith("/")).toBe(false);
          expect(normalizeEmbyOrigin(ep.origin, mode)).toBe(ep.origin);

          if (mode === "public") {
            expect(ep.protocol).toBe("HTTPS");
          } else {
            expect(["HTTP", "HTTPS"]).toContain(ep.protocol);
          }

          const portNum = Number(ep.port);
          expect(Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535).toBe(true);

          // Split-field reconstruction (`${proto}://${host}:${port}`) reproduces the exact origin (including IPv6 brackets)
          const rebuilt = new URL(`${ep.protocol.toLowerCase()}://${ep.host}:${ep.port}`);
          expect(rebuilt.origin).toBe(ep.origin);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("rejects all unsafe protocols, embedded credentials, paths, queries, fragments, and bad ports", () => {
    const arbCorruption = fc.oneof(
      fc.constantFrom("javascript:", "data:", "file://", "ftp://", "ws://", "wss://", "gopher://").map(
        (scheme) => (host: string) => `${scheme}${host}`,
      ),
      fc.constantFrom("user:pass@", "admin@", ":secret@", "@").map(
        (cred) => (host: string) => `https://${cred}${host}`,
      ),
      fc.constantFrom("/emby", "/emby/", "/path", "//", "/.", "/..", "/%2e").map(
        (path) => (host: string) => `https://${host}${path}`,
      ),
      fc.constantFrom("?", "?api_key=1", "#", "#section").map(
        (suffix) => (host: string) => `https://${host}${suffix}`,
      ),
      fc.constantFrom(":0", ":0080", ":65536", ":99999", ":").map(
        (badPort) => (host: string) => `https://${host}${badPort}`,
      ),
    );

    fc.assert(
      fc.property(fc.oneof(arbLanHost, arbPublicHost), arbCorruption, (host, corrupt) => {
        const corrupted = corrupt(host);
        expect(normalizeEmbyOrigin(corrupted)).toBeNull();
        expect(normalizeEmbyOrigin(corrupted, "lan")).toBeNull();
        expect(normalizeEmbyOrigin(corrupted, "public")).toBeNull();
        expect(parseEmbyEndpoint(corrupted)).toBeNull();
      }),
      { numRuns: 150 },
    );
  });

  it("never accepts plain HTTP for public origins and never mislabels public origins as LAN", () => {
    fc.assert(
      fc.property(arbPublicHost, arbPort, (host, port) => {
        const portPart = port ? `:${port}` : "";
        const plainHttpPublic = `http://${host}${portPart}`;
        const httpsPublic = `https://${host}${portPart}`;

        // Plain HTTP on a public host is rejected everywhere
        expect(normalizeEmbyOrigin(plainHttpPublic)).toBeNull();
        expect(normalizeEmbyOrigin(plainHttpPublic, "public")).toBeNull();
        expect(normalizeEmbyOrigin(plainHttpPublic, "lan")).toBeNull();

        // HTTPS on a public host is accepted ONLY as public, never as LAN
        expect(normalizeEmbyOrigin(httpsPublic, "lan")).toBeNull();
        expect(normalizeEmbyOrigin(httpsPublic, "public")).not.toBeNull();

        // Even if passed inside endpoints.lan or fallbackOrigin with isRemote=false, it is never labeled LAN
        const resolvedFromBadProp = resolveEmbyEndpoints({
          endpoints: { lan: httpsPublic, public: null },
          isRemote: false,
        });
        expect(resolvedFromBadProp.lan).toBeNull();

        const resolvedLegacyVisit = resolveEmbyEndpoints({
          fallbackOrigin: httpsPublic,
          isRemote: false,
        });
        expect(resolvedLegacyVisit.lan).toBeNull();
        expect(resolvedLegacyVisit.public).toBe(normalizeEmbyOrigin(httpsPublic, "public"));
      }),
      { numRuns: 120 },
    );
  });

  it("blocks unspecified, multicast, Fake-IP, cloud metadata, and Docker internal hosts", () => {
    const blockedHosts = [
      "0.0.0.0",
      "0.1.2.3",
      "169.254.169.254",
      "169.254.170.2",
      "100.100.100.200",
      "198.18.0.1",
      "198.19.255.254",
      "224.0.0.1",
      "255.255.255.255",
      "[::]",
      "[0:0:0:0:0:0:0:0]",
      "[ff02::1]",
      "[fd00:ec2::254]",
      "[::ffff:169.254.169.254]",
      "[::ffff:0.0.0.0]",
      "host.docker.internal",
      "gateway.docker.internal",
      "app.docker.internal",
      "metadata.google.internal",
      "metadata.goog",
      "metadata",
      "instance-data",
      "127.0.0.1.nip.io",
      "192.168.1.1.sslip.io",
      "localtest.me",
    ];
    for (const host of blockedHosts) {
      expect(classifyEmbyHostScope(host)).toBeNull();
      expect(normalizeEmbyOrigin(`http://${host}:3300`)).toBeNull();
      expect(normalizeEmbyOrigin(`https://${host}`)).toBeNull();
    }
  });

  it("composeEmbyEndpoints never invents a LAN endpoint from a remote request fallback", () => {
    fc.assert(
      fc.property(
        fc.option(arbValidLanOrigin, { nil: null }),
        fc.option(arbValidPublicOrigin, { nil: null }),
        fc.oneof(arbValidLanOrigin, arbValidPublicOrigin, fc.constant("http://localhost:3300")),
        fc.boolean(),
        (configuredLan, configuredPublic, requestOrigin, isRemote) => {
          const composed = composeEmbyEndpoints({
            lan: configuredLan,
            public: configuredPublic,
            requestOrigin,
            isRemote,
          });
          if (isRemote && configuredLan === null) {
            expect(composed.lan).toBeNull();
          }
          if (!isRemote && configuredPublic === null) {
            expect(composed.public).toBeNull();
          }
          if (composed.lan !== null) {
            expect(classifyEmbyHostScope(new URL(composed.lan).hostname)).toBe("lan");
          }
          if (composed.public !== null) {
            expect(classifyEmbyHostScope(new URL(composed.public).hostname)).toBe("public");
            expect(new URL(composed.public).protocol).toBe("https:");
          }
        },
      ),
      { numRuns: 120 },
    );
  });

  it("selection state machine prefers matching available endpoint, updates via props, and recovers when active address disappears", () => {
    const arbEndpoints: fc.Arbitrary<VirtualEmbyEndpoints> = fc.record({
      lan: fc.option(arbValidLanOrigin, { nil: null }),
      public: fc.option(arbValidPublicOrigin, { nil: null }),
    });

    type Step =
      | { kind: "select"; mode: EmbyEndpointMode }
      | { kind: "props"; endpoints: VirtualEmbyEndpoints };

    const arbStep: fc.Arbitrary<Step> = fc.oneof(
      fc.constantFrom<EmbyEndpointMode>("lan", "public").map((mode) => ({ kind: "select" as const, mode })),
      arbEndpoints.map((endpoints) => ({ kind: "props" as const, endpoints })),
    );

    fc.assert(
      fc.property(
        arbEndpoints,
        fc.option(fc.oneof(arbValidLanOrigin, arbValidPublicOrigin), { nil: null }),
        fc.boolean(),
        fc.array(arbStep, { minLength: 1, maxLength: 12 }),
        (initialRaw, currentOrigin, isRemote, steps) => {
          let resolved = resolveEmbyEndpoints({
            endpoints: initialRaw,
            currentOrigin,
            isRemote,
          });
          let state = INITIAL_EMBY_SELECTION_STATE;

          const checkAutoSelectionInvariant = () => {
            const mode = resolveActiveEmbyMode(state, {
              endpoints: resolved,
              currentOrigin,
              isRemote,
            });
            if (resolved.lan !== null || resolved.public !== null) {
              expect(resolved[mode]).not.toBeNull();
            }
            if (resolved.lan !== null && resolved.public !== null) {
              expect(mode).toBe(
                detectCurrentAccessMode({ endpoints: resolved, currentOrigin, isRemote }),
              );
            }
            expect(describeEmbyDriveScope(mode).driveCount).toBe(mode === "lan" ? 6 : 4);
          };

          checkAutoSelectionInvariant();

          for (const step of steps) {
            if (step.kind === "select") {
              state = chooseManualEmbyMode(step.mode, resolved);
              const mode = resolveActiveEmbyMode(state, {
                endpoints: resolved,
                currentOrigin,
                isRemote,
              });
              expect(mode).toBe(step.mode);
              expect(describeEmbyDriveScope(mode).driveCount).toBe(mode === "lan" ? 6 : 4);
            } else {
              const prevManualMode = state.manualMode;
              const prevWasLive = state.manualOriginAtSelect !== null;
              resolved = resolveEmbyEndpoints({
                endpoints: step.endpoints,
                currentOrigin,
                isRemote,
              });
              state = reconcileEmbySelection(state, resolved);
              const mode = resolveActiveEmbyMode(state, {
                endpoints: resolved,
                currentOrigin,
                isRemote,
              });

              if (prevManualMode !== null && prevWasLive && resolved[prevManualMode] !== null) {
                // Address changed to a new non-null URL: keeps user's chosen tab & reflects new URL
                expect(mode).toBe(prevManualMode);
              } else if (prevManualMode === null || (prevWasLive && resolved[prevManualMode] === null)) {
                // Auto mode or previously live endpoint disappeared: must pick an available endpoint if any exists
                checkAutoSelectionInvariant();
              }
            }
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
