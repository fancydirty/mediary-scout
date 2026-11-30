"use client";

import { useEffect, useState } from "react";

/**
 * Hydration-safe media query hook.
 * Returns `null` during SSR & initial hydration pass so responsive Portal surfaces
 * (such as Radix Dialog bottom sheets vs desktop `<aside>` panels) NEVER double-mount
 * or flash an overlay across breakpoints.
 */
export function useIsDesktop(minWidthPx: number = 1024): boolean | null {
  const [matches, setMatches] = useState<boolean | null>(null);

  useEffect(() => {
    const mq = window.matchMedia(`(min-width: ${minWidthPx}px)`);
    const sync = () => setMatches(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [minWidthPx]);

  return matches;
}
