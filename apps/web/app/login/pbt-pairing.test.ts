import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { watchLoginLink } from "./pairing";

afterEach(() => vi.unstubAllGlobals());

it("handles first load and later QR links on an already open login page and removes the fragment before use", () => {
  const token = fc.stringMatching(/^[A-Za-z0-9_-]{43}$/);
  fc.assert(fc.property(fc.array(token, { minLength: 2, maxLength: 5 }), fc.boolean(), (codes, firstLoad) => {
    const location = new URL("https://cinema.example/login");
    const events = new EventTarget();
    const state = { route: "login" };
    const history = {
      state,
      replaceState(next: unknown, _title: string, path: string) {
        expect(next).toBe(state);
        location.href = new URL(path, location).href;
      },
    };
    vi.stubGlobal("window", Object.assign(events, { location, history }));
    if (firstLoad) location.hash = "pair=" + codes[0];
    const received: string[] = [];
    const stop = watchLoginLink(code => {
      expect(location.href).toBe("https://cinema.example/login");
      received.push(code);
    });
    for (const code of firstLoad ? codes.slice(1) : codes) {
      location.hash = "pair=" + code;
      events.dispatchEvent(new Event("hashchange"));
      expect(location.hash).toBe("");
    }
    location.hash = "pair=malformed";
    events.dispatchEvent(new Event("hashchange"));
    expect(received).toEqual(codes);
    stop();
    location.hash = "pair=" + codes[0];
    events.dispatchEvent(new Event("hashchange"));
    expect(received).toEqual(codes);
  }), { numRuns: 30 });
});
