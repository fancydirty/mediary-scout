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
  selectPreferredEmbyMode,
  type EmbyEndpointMode,
  type VirtualEmbyEndpoints,
} from "./emby-endpoints";

const arbDnsLabel = fc
  .tuple(
    fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
    fc.string({
      unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789-".split("")),
      minLength: 0,
      maxLength: 12,
    }),
    fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
  )
  .map(([a, mid, z]) => (mid.length === 0 ? a : `${a}${mid}${z}`));

const arbTailscaleIpv4 = fc
  .tuple(
    fc.constant(100),
    fc.integer({ min: 64, max: 127 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  )
  .filter(([, b, c, d]) => {
    if (b === 64 && c === 0 && d === 0) return false;
    if (b === 127 && c === 255 && d === 255) return false;
    if (b === 100 && c === 100 && d === 200) return false;
    return true;
  })
  .map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

const arbTailscaleMagicDnsHost = fc
  .tuple(arbDnsLabel, arbDnsLabel)
  .map(([node, tailnet]) => `${node}.${tailnet}.ts.net`);

const arbValidTailscaleIpOrigin = fc
  .tuple(arbTailscaleIpv4, fc.boolean())
  .map(([ip, slash]) => `http://${ip}${slash ? "/" : ""}`);

const arbValidTailscaleDnsOrigin = fc
  .tuple(arbTailscaleMagicDnsHost, fc.boolean())
  .map(([host, slash]) => `https://${host}${slash ? "/" : ""}`);

const arbValidTailscaleOrigin = fc.oneof(
  arbValidTailscaleIpOrigin,
  arbValidTailscaleDnsOrigin,
);

const arbRfc1918LanOrigin = fc
  .tuple(
    fc.constantFrom("http", "https"),
    fc.oneof(
      fc.tuple(fc.constant(192), fc.constant(168), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 1, max: 254 })),
      fc.tuple(fc.constant(10), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 1, max: 254 })),
      fc.tuple(fc.constant(172), fc.integer({ min: 16, max: 31 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 1, max: 254 })),
    ).map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`),
    fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
  )
  .map(([proto, host, port]) => `${proto}://${host}${port ? `:${port}` : ""}`);

const arbPublicOrigin = fc
  .tuple(
    arbDnsLabel.filter((l) => l.length >= 2),
    arbDnsLabel.filter((l) => l.length >= 2 && l !== "ts"),
    fc.constantFrom("com", "net", "org", "app", "xyz"),
    fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
  )
  .map(([sub, domain, tld, port]) => `https://${sub}.${domain}.${tld}${port ? `:${port}` : ""}`);

describe("tailscale emby-endpoints property-based invariants (3.5.3)", () => {
  it("accepts only http://100.64.0.0/10 concrete IPs (port 80) and https://<host>.<tailnet>.ts.net (port 443) with lossless copy parsing", () => {
    fc.assert(
      fc.property(arbValidTailscaleOrigin, (raw) => {
        const normalized = normalizeEmbyOrigin(raw, "tailscale");
        expect(normalized).not.toBeNull();
        expect(normalizeEmbyOrigin(raw)).toBe(normalized);

        const parsed = parseEmbyEndpoint(raw, "tailscale");
        expect(parsed).not.toBeNull();
        const ep = parsed!;

        expect(ep.origin).toBe(normalized);
        expect(ep.origin.endsWith("/")).toBe(false);
        expect(normalizeEmbyOrigin(ep.origin, "tailscale")).toBe(ep.origin);

        if (ep.host.endsWith(".ts.net")) {
          expect(ep.protocol).toBe("HTTPS");
          expect(ep.port).toBe("443");
          expect(classifyEmbyHostScope(ep.host)).toBe("tailscale");
          expect(normalizeEmbyOrigin(raw, "lan")).toBeNull();
          expect(normalizeEmbyOrigin(raw, "public")).toBeNull();
        } else {
          expect(ep.protocol).toBe("HTTP");
          expect(ep.port).toBe("80");
          expect(normalizeEmbyOrigin(raw, "public")).toBeNull();
        }

        const rebuilt = new URL(`${ep.protocol.toLowerCase()}://${ep.host}:${ep.port}`);
        expect(rebuilt.origin).toBe(ep.origin);
      }),
      { numRuns: 200 },
    );
  });

  it("strictly rejects any explicit port, wrong scheme, path, query, fragment, credentials, metadata/reserved IPs, or malformed .ts.net in tailscale mode", () => {
    fc.assert(
      fc.property(
        arbTailscaleIpv4,
        arbTailscaleMagicDnsHost,
        fc.integer({ min: 1, max: 65535 }),
        (ip, dnsHost, port) => {
          // Ports (including :80 and :443!) are strictly rejected
          expect(normalizeEmbyOrigin(`http://${ip}:${port}`, "tailscale")).toBeNull();
          expect(normalizeEmbyOrigin(`https://${dnsHost}:${port}`, "tailscale")).toBeNull();
          expect(normalizeEmbyOrigin(`https://${dnsHost}:${port}`)).toBeNull();

          // Swapped schemes are strictly rejected
          expect(normalizeEmbyOrigin(`https://${ip}`, "tailscale")).toBeNull();
          expect(normalizeEmbyOrigin(`http://${dnsHost}`, "tailscale")).toBeNull();
          expect(normalizeEmbyOrigin(`http://${dnsHost}`)).toBeNull();

          // Paths, queries, fragments, and credentials are strictly rejected
          for (const suffix of ["/emby", "/path", "//", "/.", "/..", "?api_key=1", "#frag"]) {
            expect(normalizeEmbyOrigin(`http://${ip}${suffix}`, "tailscale")).toBeNull();
            expect(normalizeEmbyOrigin(`https://${dnsHost}${suffix}`, "tailscale")).toBeNull();
          }
          for (const cred of ["user:pass@", "admin@", "@"]) {
            expect(normalizeEmbyOrigin(`http://${cred}${ip}`, "tailscale")).toBeNull();
            expect(normalizeEmbyOrigin(`https://${cred}${dnsHost}`, "tailscale")).toBeNull();
          }
        },
      ),
      { numRuns: 150 },
    );

    const badTailscaleCandidates = [
      "http://100.100.100.200",
      "http://100.64.0.0",
      "http://100.127.255.255",
      "http://100.63.255.254",
      "http://100.128.0.1",
      "http://169.254.169.254",
      "http://169.254.170.2",
      "http://0.0.0.0",
      "http://192.168.10.10",
      "http://10.0.0.8",
      "http://172.16.0.8",
      "http://127.0.0.1",
      "http://100.64.1",
      "http://0144.0100.0.1",
      "http://[fd7a:115c:a1e0::1]",
      "http://[::ffff:100.88.1.2]",
      "https://ts.net",
      "https://mediary.ts.net",
      "https://login.ts.net",
      "https://sub.mediary.tail1234.ts.net",
      "https://a.b.ts.net.ts.net",
      "https://cinema.example.com",
      "http://nas.local",
      "http://metadata",
      "http://host.docker.internal",
    ];
    for (const bad of badTailscaleCandidates) {
      expect(normalizeEmbyOrigin(bad, "tailscale")).toBeNull();
      expect(parseEmbyEndpoint(bad, "tailscale")).toBeNull();
    }
    for (const badTsNet of ["ts.net", "mediary.ts.net", "sub.mediary.tail1234.ts.net"]) {
      expect(classifyEmbyHostScope(badTsNet)).toBeNull();
      expect(normalizeEmbyOrigin(`https://${badTsNet}`)).toBeNull();
      expect(normalizeEmbyOrigin(`https://${badTsNet}`, "public")).toBeNull();
      expect(normalizeEmbyOrigin(`https://${badTsNet}`, "lan")).toBeNull();
    }
  });

  it("never guesses tailscale from requestOrigin, prevents requestOrigin from leaking into lan/public when isTailnet is true, and preserves legacy shape when new fields are omitted", () => {
    fc.assert(
      fc.property(
        fc.option(arbRfc1918LanOrigin, { nil: null }),
        fc.option(arbValidTailscaleOrigin, { nil: null }),
        fc.option(arbPublicOrigin, { nil: null }),
        fc.oneof(arbRfc1918LanOrigin, arbValidTailscaleOrigin, arbPublicOrigin),
        fc.boolean(),
        fc.option(fc.boolean(), { nil: undefined }),
        (lanSlot, tailscaleSlot, publicSlot, requestOrigin, isRemote, isTailnet) => {
          // 1. Legacy call without tailscale / isTailnet preserves exact 2-key shape
          const legacy = composeEmbyEndpoints({
            lan: lanSlot,
            public: publicSlot,
            requestOrigin,
            isRemote,
          });
          expect("tailscale" in legacy).toBe(false);

          // 2. With tailscale / isTailnet: tailscale comes ONLY from tailscaleSlot, never guessed from requestOrigin
          const composed = composeEmbyEndpoints({
            lan: lanSlot,
            tailscale: tailscaleSlot,
            public: publicSlot,
            requestOrigin,
            isRemote,
            isTailnet,
          });
          expect(composed.tailscale).toBe(normalizeEmbyOrigin(tailscaleSlot, "tailscale"));

          // 3. When isTailnet is true, requestOrigin MUST NOT fall into lan or public
          if (isTailnet === true) {
            expect(composed.lan).toBe(normalizeEmbyOrigin(lanSlot, "lan"));
            expect(composed.public).toBe(normalizeEmbyOrigin(publicSlot, "public"));
          }

          // 4. Even without isTailnet=true, a known tailscale origin or .ts.net requestOrigin never leaks into lan or public
          if (composed.tailscale !== null && normalizeEmbyOrigin(requestOrigin) === composed.tailscale && lanSlot === null) {
            expect(composed.lan).toBeNull();
          }
          if (requestOrigin.includes(".ts.net")) {
            if (lanSlot === null) expect(composed.lan).toBeNull();
            if (publicSlot === null) expect(composed.public).toBeNull();
          }

          // 5. resolveEmbyEndpoints mirrors the same trust and shape rules
          const legacyResolved = resolveEmbyEndpoints({
            currentOrigin: requestOrigin,
            isRemote,
          });
          expect("tailscale" in legacyResolved).toBe(false);

          if (isTailnet === true) {
            const tailnetFallbackResolved = resolveEmbyEndpoints({
              currentOrigin: requestOrigin,
              fallbackOrigin: requestOrigin,
              isRemote,
              isTailnet: true,
            });
            expect(tailnetFallbackResolved).toEqual({
              lan: null,
              public: null,
              tailscale: null,
            });
          }

          // 6. Cross-slot poisoning: LAN/Public origins passed into tailscale slot or .ts.net passed into lan/public are rejected
          if (lanSlot !== null) {
            expect(normalizeEmbyOrigin(lanSlot, "tailscale")).toBeNull();
          }
          if (publicSlot !== null) {
            expect(normalizeEmbyOrigin(publicSlot, "tailscale")).toBeNull();
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("enforces 3-mode priority, manual selection, address rotation, and automatic disappearance recovery", () => {
    const arbEndpoints: fc.Arbitrary<VirtualEmbyEndpoints> = fc.record({
      lan: fc.option(arbRfc1918LanOrigin, { nil: null }),
      tailscale: fc.option(arbValidTailscaleOrigin, { nil: null }),
      public: fc.option(arbPublicOrigin, { nil: null }),
    });

    type AccessContextKind =
      | "lan"
      | "tailscale-slot"
      | "tailscale-flag"
      | "tailscale-magicdns-client"
      | "public";

    type Step =
      | { kind: "select"; mode: EmbyEndpointMode }
      | { kind: "props"; endpoints: VirtualEmbyEndpoints };

    const arbStep: fc.Arbitrary<Step> = fc.oneof(
      fc.constantFrom<EmbyEndpointMode>("lan", "tailscale", "public").map((mode) => ({
        kind: "select" as const,
        mode,
      })),
      arbEndpoints.map((endpoints) => ({ kind: "props" as const, endpoints })),
    );

    const expectedFallbackOrder = (preferred: EmbyEndpointMode): readonly EmbyEndpointMode[] =>
      preferred === "lan"
        ? ["lan", "tailscale", "public"]
        : preferred === "tailscale"
          ? ["tailscale", "public", "lan"]
          : ["public", "tailscale", "lan"];

    fc.assert(
      fc.property(
        arbEndpoints,
        fc.constantFrom<AccessContextKind>(
          "lan",
          "tailscale-slot",
          "tailscale-flag",
          "tailscale-magicdns-client",
          "public",
        ),
        arbRfc1918LanOrigin,
        arbValidTailscaleOrigin,
        arbValidTailscaleDnsOrigin,
        arbPublicOrigin,
        fc.array(arbStep, { minLength: 1, maxLength: 15 }),
        (initialRaw, accessKind, visitLan, visitTail, visitTailDns, visitPub, steps) => {
          let resolved = resolveEmbyEndpoints({ endpoints: initialRaw });
          let state = INITIAL_EMBY_SELECTION_STATE;

          const makeContext = (eps: VirtualEmbyEndpoints) => {
            if (accessKind === "lan") {
              return {
                endpoints: eps,
                currentOrigin: eps.lan ?? visitLan,
                isRemote: false,
                isTailnet: false,
              };
            }
            if (accessKind === "tailscale-slot") {
              return {
                endpoints: eps,
                currentOrigin: eps.tailscale ?? visitTail,
                isRemote: true,
                isTailnet: eps.tailscale === null,
              };
            }
            if (accessKind === "tailscale-flag") {
              return {
                endpoints: eps,
                currentOrigin: visitTail,
                isRemote: true,
                isTailnet: true,
              };
            }
            if (accessKind === "tailscale-magicdns-client") {
              return {
                endpoints: eps,
                currentOrigin: visitTailDns,
                isRemote: true,
              };
            }
            return {
              endpoints: eps,
              currentOrigin: eps.public ?? visitPub,
              isRemote: true,
              isTailnet: false,
            };
          };

          const checkAutoPriority = (eps: VirtualEmbyEndpoints) => {
            const ctx = makeContext(eps);
            const detected = detectCurrentAccessMode(ctx);
            const expectedAccess: EmbyEndpointMode =
              accessKind === "lan"
                ? "lan"
                : accessKind === "public"
                  ? "public"
                  : "tailscale";
            expect(detected).toBe(expectedAccess);

            const expectedOrder = expectedFallbackOrder(detected);
            const firstAvailable = expectedOrder.find((m) => (eps[m] ?? null) !== null) ?? detected;
            expect(selectPreferredEmbyMode(ctx)).toBe(firstAvailable);
            expect(resolveActiveEmbyMode(state, ctx)).toBe(firstAvailable);
          };

          checkAutoPriority(resolved);

          for (const step of steps) {
            if (step.kind === "select") {
              state = chooseManualEmbyMode(step.mode, resolved);
              expect(resolveActiveEmbyMode(state, makeContext(resolved))).toBe(step.mode);
            } else {
              const prevManual = state.manualMode;
              const prevWasLive = state.manualOriginAtSelect !== null;
              resolved = resolveEmbyEndpoints({ endpoints: step.endpoints });
              state = reconcileEmbySelection(state, resolved);
              const active = resolveActiveEmbyMode(state, makeContext(resolved));

              if (prevManual !== null && prevWasLive && (resolved[prevManual] ?? null) !== null) {
                expect(active).toBe(prevManual);
              } else if (prevManual === null || (prevWasLive && (resolved[prevManual] ?? null) === null)) {
                checkAutoPriority(resolved);
              }
            }
          }
        },
      ),
      { numRuns: 180 },
    );
  });

  it("describes drive scope accurately across lan, public, and tailscale (true=6, false=4, undefined=honest conditional without claiming guaranteed 6)", () => {
    fc.assert(
      fc.property(
        fc.option(fc.boolean(), { nil: undefined }),
        (tailnetMedia) => {
          const lan = describeEmbyDriveScope("lan", tailnetMedia);
          expect(lan.mode).toBe("lan");
          expect(lan.driveCount).toBe(6);

          const pub = describeEmbyDriveScope("public", tailnetMedia);
          expect(pub.mode).toBe("public");
          expect(pub.driveCount).toBe(4);

          const ts = describeEmbyDriveScope("tailscale", tailnetMedia);
          expect(ts.mode).toBe("tailscale");
          if (tailnetMedia === true) {
            expect(ts.driveCount).toBe(6);
            expect(ts.addressHint).toContain("6");
          } else if (tailnetMedia === false) {
            expect(ts.driveCount).toBe(4);
            expect(ts.addressHint).toContain("4");
            expect(ts.addressHint).not.toContain("全部 6 类网盘");
          } else {
            expect(ts.driveCount).toBe(4);
            expect(ts.addressHint).not.toContain("全部 6 类网盘");
            expect(ts.addressHint).toMatch(/设备直连/);
            expect(ts.addressHint).toMatch(/私人中继|自建中继/);
          }
        },
      ),
      { numRuns: 30 },
    );
  });
});
