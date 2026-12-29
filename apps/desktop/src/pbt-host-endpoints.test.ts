import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { mayOpenExternal, openCinemaHost } from "./external-links.js";

it("opens only a current, exact HTTP(S) host origin in this installation without broadening renderer navigation", async () => {
  const lan = "http://192.168.1.18:3300", pub = "https://remote.example.org";
  const open = vi.fn(async (_url: string) => {});
  const current = vi.fn(async () => ({ endpoints: [{ origin: lan }, { origin: pub }] }));
  for (const target of [lan, pub]) {
    expect(mayOpenExternal(target, false)).toBe(false);
    expect(await openCinemaHost(target, current, open)).toBe(true);
    expect(open).toHaveBeenLastCalledWith(target);
  }
  open.mockClear();
  await fc.assert(fc.asyncProperty(fc.constantFrom(lan, pub), fc.string({ minLength: 1 }), async (url, extra) => {
    expect(await openCinemaHost(url + extra, current, open)).toBe(false);
  }));
  for (const url of ["https://unlisted.example.org", "javascript:alert(1)", "file:///etc", "iina://play",
    pub + "/", pub + "/..", pub + "?password=1", pub + "#token", "https://user@example.org"]) {
    expect(await openCinemaHost(url, current, open)).toBe(false);
    if (url !== "https://unlisted.example.org") {
      expect(await openCinemaHost(url, async () => ({ endpoints: [{ origin: url }] }), open)).toBe(false);
    }
  }
  expect(await openCinemaHost(pub, async () => null, open)).toBe(false);
  expect(await openCinemaHost(pub, async () => { throw Error("new partition"); }, open)).toBe(false);
  expect(open).not.toHaveBeenCalled();
});
