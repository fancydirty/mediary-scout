import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  QUARK_PROFILE,
  UC_PROFILE,
  QuarkAuthError,
  QuarkCookieClient,
  type CloudDriveProfile,
  type QuarkShareItem,
} from "../src/quark-cookie-client.js";

const item = (i: number): QuarkShareItem => ({ fid: `fid-${i}`, file_name: `${i}.mkv`, share_fid_token: `token-${i}` });
const endpoints = [
  {
    suffix: "file/sort",
    list: (client: QuarkCookieClient, pagination?: { page?: number; size?: number }) =>
      client.listItems({ directoryId: "dir", ...pagination }),
  },
  {
    suffix: "share/sharepage/detail",
    list: (client: QuarkCookieClient, pagination?: { page?: number; size?: number }) =>
      client.listShareDetail({ pwd_id: "share", stoken: "test-token", pdirFid: "dir", ...pagination }),
  },
];

function setup(profile: CloudDriveProfile, respond: (page: number) => unknown) {
  const requests: URL[] = [];
  const client = new QuarkCookieClient({
    cookie: "__uid=test",
    profile,
    fetchJson: async (url) => {
      const request = new URL(url);
      requests.push(request);
      if (requests.length > 100) throw new Error("Unexpected request beyond auto-page limit");
      return respond(Number(request.searchParams.get("_page")));
    },
  });
  return { client, requests, pages: () => requests.map((r) => Number(r.searchParams.get("_page"))) };
}

function reply(list: unknown[], total?: unknown) {
  return { code: 0, data: { list }, ...(total !== undefined ? { metadata: { _total: total } } : {}) };
}

describe.each([QUARK_PROFILE, UC_PROFILE])("$key listing pagination", (profile) => {
  describe.each(endpoints)("$suffix", ({ list, suffix }) => {
    it("collects later pages in order, without sending duplicate IDs or losing share tokens", async () => {
      await fc.assert(fc.asyncProperty(fc.integer({ min: 51, max: 150 }), fc.nat({ max: 49 }), fc.boolean(),
        async (total, overlap, reportTotal) => {
          const raw = Array.from({ length: total }, (_, i) => {
            const offset = i % 50;
            const overlapOnPage = Math.min(overlap, total - (i - offset) - 1);
            if (i >= 50 && offset < overlapOnPage) {
              // Repeat page-one entries but with different tokens: keep the first occurrence.
              return { ...item(offset), share_fid_token: `duplicate-${i}` };
            }
            return item(i);
          });
          const { client, requests, pages } = setup(profile, (page) =>
            reply(raw.slice((page - 1) * 50, page * 50), reportTotal ? total : undefined));

          const expected = raw.filter((entry, i) => raw.findIndex((value) => value.fid === entry.fid) === i);
          expect(await list(client)).toEqual(expected);
          const numRequests = reportTotal ? Math.ceil(total / 50) : Math.floor(total / 50) + 1;
          expect(pages()).toEqual(Array.from({ length: numRequests }, (_, i) => i + 1));
          for (const request of requests) {
            expect(request.origin).toBe(profile.baseUrl);
            expect(request.pathname).toBe(`/1/clouddrive/${suffix}`);
            expect(request.searchParams.get("pdir_fid")).toBe("dir");
            expect(request.searchParams.get("_size")).toBe("50");
            expect(request.searchParams.get("_fetch_total")).toBe("1");
            if (suffix === "share/sharepage/detail") {
              expect(request.searchParams.get("pwd_id")).toBe("share");
              expect(request.searchParams.get("stoken")).toBe("test-token");
            }
          }
        }), { seed: 0x50ce, numRuns: 80 });
    });

    it("reads only the requested explicit page and preserves its entries as returned", async () => {
      const batch = [item(1), { ...item(1), share_fid_token: "again" }, { file_name: "no ID" }];
      const { client, pages, requests } = setup(profile, () => reply(batch, 108));
      expect(await list(client, { page: 3, size: 3 })).toEqual(batch);
      expect(pages()).toEqual([3]);
      expect(requests[0]?.searchParams.get("_size")).toBe("3");
    });

    it("continues past a short page with items still outstanding, preserving entries without IDs", async () => {
      const raw = [{ file_name: "first" }, { file_name: "second", fid: "" }, item(3)];
      const { client, pages } = setup(profile, (page) => reply(page === 1 ? raw.slice(0, 1) : raw.slice(1), 3));
      expect(await list(client, { size: 2 })).toEqual(raw);
      expect(pages()).toEqual([1, 2]);
    });

    it("stops on a short page with no usable total in the response envelope", async () => {
      const batch = [item(1)];
      for (const invalid of [undefined, null, "100", -1, 1.5, Infinity]) {
        const { client, pages } = setup(profile, () => ({
          ...reply(batch, invalid), data: { list: batch, metadata: { _total: 200 } },
        }));
        expect(await list(client)).toEqual(batch);
        expect(pages()).toEqual([1]);
      }
    });

    it("does not let a malformed entry be counted as a complete listing", async () => {
      const { client, pages } = setup(profile, () => reply([null], 1));
      await expect(list(client)).rejects.toThrow(/malformed data\.list entry/);
      expect(pages()).toEqual([1]);
    });

    it("does not discard later pages when a repeated ID is mixed with an ID-less entry", async () => {
      const unknownId = { file_name: "no ID" };
      const batches = [[item(1), item(2)], [item(2), unknownId], [item(3)]];
      const { client, pages } = setup(profile, (page) => reply(batches[page - 1] ?? [], 5));
      expect(await list(client, { size: 2 })).toEqual([item(1), item(2), unknownId, item(3)]);
      expect(pages()).toEqual([1, 2, 3]);
    });

    it("stops when the server repeats a full page of known IDs", async () => {
      const batch = Array.from({ length: 50 }, (_, i) => item(i));
      const { client, pages } = setup(profile, () => reply(batch));
      expect(await list(client)).toEqual(batch);
      expect(pages()).toEqual([1, 2]);
    });

    it("stops on an empty terminal page when no more items were reported", async () => {
      const { client, pages } = setup(profile, (page) => reply(page === 1 ? [item(1)] : []));
      expect(await list(client, { size: 1 })).toEqual([item(1)]);
      expect(pages()).toEqual([1, 2]);
    });

    it.each([{ batch: [] }, { batch: [item(1)] }])("fails instead of returning data that contradicts the reported total (case %#)", async ({ batch }) => {
      const { client, pages } = setup(profile, (page) => page === 1 ? reply([item(1)], 3) : reply(batch));
      await expect(list(client, { size: 1 })).rejects.toThrow(/incomplete listing/);
      expect(pages()).toEqual([1, 2]);
    });

    it("does not treat a malformed envelope on page two as an empty terminal page", async () => {
      const { client, pages } = setup(profile, (page) => page === 1 ? reply([item(1)]) : { code: 0, data: {} });
      await expect(list(client, { size: 1 })).rejects.toThrow(/missing data\.list/);
      expect(pages()).toEqual([1, 2]);
    });

    it("returns complete lists at the page ceiling, but fails loudly if more pages could remain", async () => {
      const fullPage = (page: number) => Array.from({ length: 50 }, (_, i) => item((page - 1) * 50 + i));
      const exact = setup(profile, (page) => reply(fullPage(page), 5000));
      expect(await list(exact.client)).toHaveLength(5000);
      expect(exact.pages()).toHaveLength(100);

      for (const total of [undefined, 5001]) {
        const overflowing = setup(profile, (page) => reply(fullPage(page), total));
        await expect(list(overflowing.client)).rejects.toThrow(`${profile.errorPrefix}_LIST_PAGE_LIMIT`);
        expect(overflowing.pages()).toHaveLength(100);
      }
    });

    it("fails the whole listing on a later-page auth error rather than returning a partial result", async () => {
      const { client, pages } = setup(profile, (page) => page === 1
        ? reply([item(1)], 2)
        : { code: 31001, message: "require login" });
      await expect(list(client)).rejects.toThrow(QuarkAuthError);
      expect(pages()).toEqual([1, 2]);
    });
  });
});
