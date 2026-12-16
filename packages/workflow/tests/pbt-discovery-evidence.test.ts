import fc from "fast-check";
import { expect, it } from "vitest";
import {
  CONNECTOR_CHANNELS, CompositeResourceProvider, ExternalConnectorProvider, resourceLinkKey,
  type ConnectorChannel, type ConnectorMediaHit, type ShareBrand,
} from "../src/index.js";

const input = { keyword: "测试片目", mediaContext: { tmdbId: 42, mediaType: "tv", season: 1 } } as const;
const pbt = { seed: 0x4101, numRuns: 50 };
const token = fc.stringMatching(/^[a-zA-Z0-9]{4,10}$/);
const shares = {
  "115": ["115.com/s/", "anxia.com/s/"], quark: ["pan.quark.cn/s/"], uc: ["drive.uc.cn/s/"],
  guangya: ["guangyapan.com/s/", "www.guangyapan.com/s/"], "123": ["www.123pan.com/s/", "www.123912.com/s/"],
  tianyi: ["cloud.189.cn/t/"],
} satisfies Record<ShareBrand, string[]>;

function hit(channel: ConnectorChannel, id: string, alias = false): ConnectorMediaHit {
  if (channel === "magnet") return { kind: "magnet", title: id, infoHash: Buffer.from(id).toString("hex").padEnd(40, "0").slice(0, 40) };
  const hosts = shares[channel];
  return { kind: "share", brand: channel, title: id, url: "https://" + (alias ? hosts.at(-1) : hosts[0]) + id };
}

function source(name: string, channels: ConnectorChannel[], results: unknown[], reason?: string) {
  return { name, provider: new ExternalConnectorProvider({
    baseUrl: "http://127.0.0.1:18101/" + name, connectorLabel: name, channels,
    fetchImpl: async () => Response.json(reason ? { status: "fault", reason, results: [] } : { status: "ok", results }),
  }) };
}

it("wrong-channel replies never prove an empty search, even next to a real empty answer", async () => {
  const subset = fc.shuffledSubarray([...CONNECTOR_CHANNELS], { minLength: 1, maxLength: CONNECTOR_CHANNELS.length - 1 });
  await fc.assert(fc.asyncProperty(subset, token, fc.boolean(), async (channels, id, malformed) => {
    const foreign: unknown[] = CONNECTOR_CHANNELS.filter(c => !channels.includes(c)).map(c => hit(c, id));
    if (malformed) foreign.unshift(null);
    const wrong = source("wrong", channels, foreign);
    const empty = source("empty", channels, []);
    const valid = source("mixed", channels, [...foreign, hit(channels[0]!, id)]);
    expect((await empty.provider.search(input)).sourceHealth?.status).toBe("healthy");
    expect((await valid.provider.search(input)).candidates).toHaveLength(1);
    expect(await wrong.provider.search(input)).toMatchObject({ candidates: [], sourceHealth: { status: "protocol_error" } });
    const combined = await new CompositeResourceProvider({ providers: [wrong, empty] }).search(input);
    expect(combined).toMatchObject({ candidates: [], sourceHealth: { status: "degraded" } });
  }), pbt);
});

it("unsupported_context survives composition without becoming a network fault", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.constantFrom("timeout", "upstream", "rate_limited", "auth", "protocol"),
    async (count, fault) => {
      const providers = Array.from({ length: count }, (_, i) => source("source" + i, ["115"], [], "unsupported_context"));
      const outage = await source("offline", ["115"], [], fault).provider.search(input);
      expect(outage.sourceHealth?.status).toBe(fault === "protocol" ? "protocol_error" : "unreachable");
      expect((await providers[0]!.provider.search(input)).sourceHealth?.status).toBe("skipped");
      expect((await new CompositeResourceProvider({ providers }).search(input)).sourceHealth?.status).toBe("skipped");
    }), pbt);
});

it.each(CONNECTOR_CHANNELS)("merges complementary fields and credits only suppliers for %s", async channel => {
  await fc.assert(fc.asyncProperty(token, fc.boolean(), fc.integer({ min: 1, max: 20_000_000_000 }), async (id, usePassword, sizeBytes) => {
    const common = hit(channel, id);
    const alt = hit(channel, id, true);
    const postedAt = "2026-06-01";
    const extra = common.kind === "magnet" ? { infoHash: common.infoHash.toUpperCase(), seeders: 3 } : usePassword ? { password: "abcd" } : {};
    const left = source("left", [channel], [{ ...common, sizeBytes }, hit(channel, "A" + id)]);
    const right = source("right", [channel], [{ ...alt, ...extra, postedAt }, hit(channel, "B" + id)]);
    for (const providers of [[left, right], [right, left]]) {
      const { candidates } = await new CompositeResourceProvider({ providers }).search(input);
      expect(candidates).toHaveLength(3);
      const [shared] = candidates;
      expect(resourceLinkKey(String(shared!.providerPayload.url))).toBe(common.kind === "magnet" ? "magnet:" + common.infoHash : resourceLinkKey(common.url));
      expect(shared!.providerPayload).toMatchObject({ sizeBytes, postedAt, ...(common.kind === "magnet" ? { seeders: 3 } : extra) });
      expect(shared!.origins?.map(o => o.sourceId).sort()).toEqual(["left", "right"]);
      expect(candidates.find(c => c.title === "A" + id)?.origins).toEqual([{ sourceId: "left" }]);
      expect(candidates.find(c => c.title === "B" + id)?.origins).toEqual([{ sourceId: "right" }]);
    }
  }), { ...pbt, numRuns: 12 });
});

it("gives every contributing source a place in the first batch on single and mixed drives", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 100, max: 160 }), fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 1, maxLength: 3 }),
    fc.boolean(), async (largeCount, counts, mixed) => {
      const groups = [largeCount, ...counts].map((count, index) => {
        const channel = mixed ? CONNECTOR_CHANNELS[index]! : "115";
        return source("s" + index, [channel], Array.from({ length: count }, (_, i) => hit(channel, "S" + index + "x" + i)));
      });
      for (const providers of [groups, [...groups].reverse()]) {
        const snap = await new CompositeResourceProvider({ providers }).search(input);
        expect(snap.candidates).toHaveLength(largeCount + counts.reduce((a, b) => a + b, 0));
        expect(new Set(snap.candidates.slice(0, 100).map(c => c.source))).toEqual(new Set(groups.map(g => g.name)));
      }
    }), { ...pbt, numRuns: 24 });
});
