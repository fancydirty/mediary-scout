import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_REMOTE_ENDPOINTS_SETTING_KEY as key } from "@media-track/workflow/sync";
import { managedFixture } from "./test-worker";
import { shellSummary } from "./shell-summary";
import { localControlOrigin } from "../remote-identity";
import { collectHostEndpoints } from "./host-endpoints";

vi.mock("server-only", () => ({}));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const tunnel = "https://" + "a".repeat(32) + ".abcde1234567.opentunnel.xyz";
const proxy = "https://cinema.example.org";
const lan = "http://192.168.0.7:3300";
const address = "https://nas.tailnet.ts.net", ipAddress = "http://100.65.1.2";
const online = { enabled: true, phase: "online" as const, lan };
const remote = { ...online, address: tunnel };
const tailnet = { ...online, address, ipAddress, https: true };
const publicDns = async () => [{ family: 4, address: "8.8.8.8" }];

describe("P3 host entrance lifecycle", () => {
  it("projects only approved service states and independently checks the proxy DNS", async () => {
    expect(await collectHostEndpoints({ remote, proxy, tailnet }, publicDns)).toEqual([
      { kind: "opentunnel", origin: tunnel }, { kind: "proxy", origin: proxy }, { kind: "tailscale", origin: address },
      { kind: "tailscale", origin: ipAddress }, { kind: "lan", origin: lan },
    ]);
    for (const dns of [async () => [], async () => [{ family: 4, address: "10.0.0.2" }],
      async () => [{ family: 4, address: "8.8.8.8" }, { family: 6, address: "::1" }], async () => { throw Error("offline"); }]) {
      expect(await collectHostEndpoints({ proxy }, dns)).toEqual([]);
    }
    const lookup = vi.fn(publicDns);
    expect(await collectHostEndpoints({ remote: { ...remote, enabled: false, lan: null },
      tailnet: { ...tailnet, enabled: false, lan: "http://127.0.0.1" },
      proxy: "https://bad.nip.io", lan: "http://web:3000" }, lookup)).toEqual([]);
    expect(lookup).not.toHaveBeenCalled();
    expect(await collectHostEndpoints({
      remote: { ...remote, enabled: false, lan: "http://192.168.0.99:3300" },
      tailnet: { ...tailnet, enabled: false, lan: "http://192.168.0.88:3300" },
    })).toEqual([]);
    expect(await collectHostEndpoints({
      remote: { ...remote, enabled: false, lan: "http://192.168.0.99:3300" },
      tailnet: { ...tailnet, enabled: true, lan: "http://192.168.0.42:3300" },
    })).toEqual([
      { kind: "tailscale", origin: address },
      { kind: "tailscale", origin: ipAddress },
      { kind: "lan", origin: "http://192.168.0.42:3300" },
    ]);
    expect(await collectHostEndpoints({ remote: { ...remote, phase: "reconnecting" }, proxy }, publicDns))
      .toEqual([{ kind: "proxy", origin: proxy }, { kind: "lan", origin: lan },
        { kind: "opentunnel", origin: tunnel, reconnecting: true }]);
    expect(await collectHostEndpoints({ tailnet: { enabled: true, phase: "needs-https", https: true, ipAddress } }))
      .toEqual([{ kind: "tailscale", origin: ipAddress }]);
    expect(await collectHostEndpoints({ tailnet: { ...tailnet, phase: "login", authUrl: "https://login.tailscale.com/a/private" } }))
      .toEqual([{ kind: "lan", origin: lan }]);
    for (const header of ["x-mediary-remote", "via", "forwarded", "x-forwarded-host", "x-forwarded-for"]) {
      const requestLan = localControlOrigin(new Headers({ host: "192.168.1.2", [header]: "spoof.example.org" }));
      expect(await collectHostEndpoints({ lan: requestLan })).toEqual([]);
    }
  });

  it("publishes explicit changes, isolates the display projection and fences cached links during drain and handoff", async () => {
    const t = await managedFixture();
    try {
      vi.stubEnv("MEDIA_TRACK_LAN_ORIGIN", lan);
      const host = t.device("nas"), peer = t.device(), next = t.device();
      await host.start();
      await peer.joinCinema();
      const scope = peer.s.mediaScope;
      const read = () => peer.s.hostEndpoints(peer.s.mediaScope);
      const get = () => peer.repo.getSyncStateRecord!({ accountId: peer.profile, coll: "setting", logicalKey: key });
      expect(await host.s.hostEndpoints(host.s.mediaScope)).toEqual({ endpoints: [{ kind: "lan", origin: lan }] });
      expect(await peer.s.hostEndpoints("wrong scope")).toBeNull();
      expect(await read()).toEqual({ endpoints: [{ kind: "lan", origin: lan }] });
      const previous = (await get())!;
      expect(previous.remoteRev).toBeGreaterThan(0);
      expect(JSON.stringify(await shellSummary(peer.repo, peer.profile))).not.toContain(lan);
      expect(JSON.stringify(await peer.s.accountView())).not.toContain(lan);
      expect(await peer.repo.getAccountSetting(peer.profile, key)).toBeNull();
      expect(JSON.stringify([...t.f.box.records.values()])).not.toContain(lan);
      expect(await peer.s.rememberHostEndpoint(scope, "lan")).toBe(true);
      expect(await peer.s.rememberHostEndpoint(scope, "proxy")).toBe(false);
      expect((await read())?.preferred).toBe("lan");
      expect((await host.s.hostEndpoints(host.s.mediaScope))?.preferred).toBeUndefined();
      vi.stubEnv("MEDIA_TRACK_LAN_ORIGIN", "");
      host.s.hostEndpointsChanged();
      await vi.waitFor(async () => {
        await peer.s.action({ op: "check" });
        expect((await get())!.remoteRev).toBeGreaterThan(previous.remoteRev);
      }, { timeout: 4000, interval: 150 });
      expect(await read()).toEqual({ endpoints: [], preferred: "lan" });
      expect(JSON.parse(JSON.parse((await get())!.envelopeJson).payload.value).endpoints).toEqual([]);
      const changed = "http://10.1.2.3:8080";
      vi.stubEnv("MEDIA_TRACK_LAN_ORIGIN", changed);
      await host.s.action({ op: "check" });
      await peer.s.action({ op: "check" });
      expect((await read())?.endpoints).toEqual([{ kind: "lan", origin: changed }]);
      await next.joinCinema();
      await host.s.action({ op: "drain", target: await next.slot() });
      await peer.s.action({ op: "check" });
      expect((await read())?.endpoints).toEqual([]);
      expect(await host.s.hostEndpoints(host.s.mediaScope)).toBeNull();
      await next.promote("handoff");
      await peer.s.action({ op: "check" });
      expect(await peer.s.hostEndpoints(scope)).toBeNull();
      await peer.repo.upsertSyncStateRecord!({ ...previous, expectedLocalHash: (await get())!.localHash });
      expect((await get())?.envelopeJson).toBe(previous.envelopeJson);
      expect(await read()).toEqual({ endpoints: [] });
    } finally { await t.close(); }
  });

  it("locks the old entrance immediately on a native host logout even when its last ciphertext still exists", async () => {
    const t = await managedFixture();
    try {
      vi.stubEnv("MEDIA_TRACK_LAN_ORIGIN", lan);
      const host = t.device("nas"), peer = t.device();
      await host.start();
      await peer.joinCinema();
      const scope = peer.s.mediaScope;
      expect((await peer.s.hostEndpoints(scope))?.endpoints).toEqual([{ kind: "lan", origin: lan }]);
      await host.s.action({ op: "leave" });
      await peer.s.action({ op: "check" });
      expect((await peer.s.summary()).access.view).toBe("locked");
      expect(await peer.s.hostEndpoints(scope)).toBeNull();
    } finally { await t.close(); }
  });

  it.each(["leave", "remove", "wipe"])("erases the local snapshot and preference on %s", async op => {
    const t = await managedFixture();
    try {
      vi.stubEnv("MEDIA_TRACK_LAN_ORIGIN", lan);
      const host = t.device("nas"), peer = t.device();
      await host.start();
      await peer.joinCinema();
      const scope = peer.s.mediaScope, dir = peer.s.directory!;
      expect(await peer.s.rememberHostEndpoint(scope, "lan")).toBe(true);
      await peer.s.close();
      const service = peer.open();
      expect((await service.hostEndpoints(scope))?.preferred).toBe("lan");
      if (op === "leave") await service.action({ op: "leave" });
      else {
        if (op === "remove") await host.s.action({ op: "remove", slot: (await service.summary()).devices!.find(d => d.self)!.slot });
        else await host.s.action({ op: "wipe", proof: await host.proof("wipe_cinema"), confirm: true });
        await service.action({ op: "check" }).catch(() => {});
      }
      expect(await service.hostEndpoints(scope)).toBeNull();
      expect(await service.rememberHostEndpoint(scope, "lan")).toBe(false);
      expect(existsSync(dir)).toBe(false);
      expect(await peer.local.getSyncStateRecord!({ accountId: peer.profile, coll: "setting", logicalKey: key })).toBeNull();
    } finally { await t.close(); }
  });
});
