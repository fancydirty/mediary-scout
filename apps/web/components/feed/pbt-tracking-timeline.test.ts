import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { followSelectedDay } from "./tracking-timeline";

it("keeps the chosen day in view when the calendar narrows, without changing the page scroll", () => {
  let resize = () => {};
  let observed: Element | null = null;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe(el: Element) { observed = el; }
    disconnect() { observed = null; }
  });
  try {
    fc.assert(fc.property(fc.integer({ min: 0, max: 10 }), fc.integer({ min: 218, max: 460 }), (day, width) => {
      let left = 0;
      const strip = {
        clientWidth: 810,
        get scrollLeft() { return left; },
        set scrollLeft(x: number) { left = Math.max(0, Math.min(506 - this.clientWidth, x)); },
        getBoundingClientRect: () => ({ left: 17 }),
        querySelector: (selector: string) => selector === '[aria-selected="true"]' ? {
          offsetWidth: 46,
          getBoundingClientRect: () => ({ left: 17 + 46 * day - left }),
        } : null,
      };
      const stop = followSelectedDay(strip as unknown as HTMLDivElement);
      strip.clientWidth = width;
      resize();
      expect(46 * day - left).toBeGreaterThanOrEqual(0);
      expect(46 * (day + 1) - left).toBeLessThanOrEqual(width);
      expect(observed).toBe(strip);
      stop();
      expect(observed).toBeNull();
    }), { examples: [[7, 279]] });
  } finally {
    vi.unstubAllGlobals();
  }
});
