import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  HOST_REMOTE_ENDPOINTS_SETTING_KEY as key, hostEndpointOrigin, isPrimaryMobileSettingKey, parseHostEndpoints,
  preferHostEndpoint, readHostEndpoints, type HostEndpoint,
} from "../src/sync/index.js";

const slot = "a".repeat(43);
const host = { ownerSlot: slot, hostEpoch: 7 };
const ot = (id: string): HostEndpoint => ({ kind: "opentunnel", origin: "https://" + id + ".abcde1234567.opentunnel.xyz" });
const tunnel = ot("a".repeat(32));
const proxy: HostEndpoint = { kind: "proxy", origin: "https://cinema.example.org" };
const https: HostEndpoint = { kind: "tailscale", origin: "https://nas.home-123.ts.net" };
const tail: HostEndpoint = { kind: "tailscale", origin: "http://100.99.12.7" };
const lan: HostEndpoint = { kind: "lan", origin: "http://192.168.1.9:3300" };
const all = [tunnel, proxy, https, tail, lan];
const snapshot = { v: 1, hostSlot: slot, hostEpoch: 7, endpoints: all };
const row = (value: unknown = snapshot) => ({ remoteRev: 2, localHash: "hash", pushedHash: "hash", coll: "setting",
  envelope: { logicalKey: key, deviceId: slot, deleted: false, payload: { value: JSON.stringify(value) } } });

describe("P3 authenticated host endpoints", () => {
  it("admits only canonical Web roots for the correct entrance", () => {
    for (const { kind, origin } of all) {
      expect(hostEndpointOrigin(kind, origin)).toBe(origin);
      for (const k of ["lan", "tailscale", "opentunnel", "proxy"]) {
        if (k !== kind) expect(hostEndpointOrigin(k, origin)).toBeNull();
      }
    }
    for (const ip of ["10.4.1.10", "172.16.0.8", "172.31.254.11", "[fd12:3456::1]"]) {
      expect(hostEndpointOrigin("lan", "https://" + ip + ":8443")).toBe("https://" + ip + ":8443");
    }
    for (const raw of ["http://cinema.example.org", "https://example.org:0", "https://example.org:65536",
      "https://192.168.1.3:080", "https://localhost", "https://127.0.0.1", "https://0177.0.0.1", "https://2130706433",
      "https://127.1", "http://10.0.1", "http://0xc0a80001", "https://cinema.example.org:443", "http://192.168.1.1:80",
      "http://[::1]", "http://[::ffff:127.0.0.1]", "https://[::ffff:7f00:1]", "https://[::]",
      "https://[fd00:ec2::254]", "http://[fd00:ec2::23]", "http://[fd7a:115c:a1e0::1]", "http://169.254.169.254",
      "http://169.254.170.2", "http://100.100.100.100", "http://100.100.100.200", "http://100.64.0.0", "http://100.127.255.255",
      "https://metadata.google.internal", "https://metadata.goog", "https://host.docker.internal", "http://web:3301",
      "https://api.nip.io", "https://127.0.0.1.sslip.io", "https://xip.io", "https://localtest.me",
      "https://x.localhost", "https://trusted.ts.net", "http://nas.home.ts.net", "http://100.100.0.1:3000",
      "https://example.org.", "https://evil..example.org", "https://example.org@127.0.0.1", "https://@example.org",
      "https://usr:pass@example.org", "https://example.org/../", "https://example.org/%2e", "https://example.org\\secret",
      "https://example.org?", "https://example.org#", "\nhttps://example.org", "https://example.org\n",
      "https://abcde1234567.opentunnel.xyz", "https://bad.opentunnel.xyz", tunnel.origin + ":1234",
      "https://10.0.0.1.nip.io", "file:///etc", "data:,hello", "javascript:alert(1)", "smb://192.168.1.7",
      "https://0xC0A80001", "https://198.18.0.1", "https://192.0.2.5"]) {
      for (const k of ["opentunnel", "proxy", "tailscale", "lan"]) expect(hostEndpointOrigin(k, raw), raw).toBeNull();
    }
    fc.assert(fc.property(fc.constantFrom(...all), fc.constantFrom("/api/", "?token=", "#", "\\", "\t", "/?session=", "/../"), fc.string(),
      ({ kind, origin }, prefix, payload) => { expect(hostEndpointOrigin(kind, origin + prefix + payload)).toBeNull(); }), { numRuns: 300 });
  });

  it("fails closed on a forged author, old host or epoch, dirty, malformed or withdrawn record", () => {
    expect(isPrimaryMobileSettingKey(key)).toBe(true);
    expect(readHostEndpoints(row(), host)).toEqual(all);
    expect(readHostEndpoints(row({ ...snapshot, endpoints: [] }), host)).toEqual([]);
    const other = "b".repeat(43);
    for (const current of [null, { ...host, ownerSlot: other }, { ...host, hostEpoch: 8 }, { ...host, ownerSlot: null }]) {
      expect(readHostEndpoints(row(), current)).toEqual([]);
    }
    for (const patch of [{ hostSlot: other }, { hostEpoch: 8 }, { v: 2 }, { session: "private" },
      { endpoints: [{ ...lan, headers: { Cookie: "private" } }] }, { endpoints: [tunnel, tunnel] },
      { endpoints: [tunnel, { ...proxy, origin: proxy.origin + "/login" }] }]) {
      expect(readHostEndpoints(row({ ...snapshot, ...patch }), host)).toEqual([]);
    }
    for (const patch of [{ deviceId: other }, { deleted: true }, { logicalKey: "other" }, { mergeState: [] }, { payload: { value: "{" } }]) {
      expect(readHostEndpoints({ ...row(), envelope: { ...row().envelope, ...patch } }, host)).toEqual([]);
    }
    for (const patch of [{ coll: "drive" }, { remoteRev: 0 }, { pushedHash: null }, { localHash: "edited" }]) {
      expect(readHostEndpoints({ ...row(), ...patch }, host)).toEqual([]);
    }
    fc.assert(fc.property(fc.jsonValue(), value => { expect(() => readHostEndpoints(value, host)).not.toThrow(); }));
  });

  it("uses a remembered type against the new list, never a remembered URL or a reconnecting tunnel ahead of a live route", () => {
    expect(preferHostEndpoint([])).toBeUndefined();
    const reconnecting = { ...tunnel, reconnecting: true as const };
    expect(preferHostEndpoint([reconnecting, proxy], "opentunnel")).toEqual(proxy);
    expect(preferHostEndpoint([reconnecting])).toEqual(reconnecting);
    expect(parseHostEndpoints([reconnecting])).toEqual([reconnecting]);
    expect(parseHostEndpoints([{ ...lan, reconnecting: true }])).toEqual([]);
    fc.assert(fc.property(fc.shuffledSubarray(all), list => {
      expect(preferHostEndpoint(list)).toEqual(all.find(item => list.includes(item)));
      for (const { kind } of all) {
        expect(preferHostEndpoint(list, kind)).toEqual(all.find(item => list.includes(item) && item.kind === kind) ??
          all.find(item => list.includes(item)));
      }
    }), { numRuns: 180 });
    fc.assert(fc.property(fc.stringMatching(/^[a-f0-9]{32}$/), id => {
      const next = ot(id);
      expect(preferHostEndpoint(parseHostEndpoints([proxy, next]), tunnel.kind)).toEqual(next);
    }));
  });
});
