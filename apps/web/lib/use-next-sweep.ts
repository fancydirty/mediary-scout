"use client";

import { useEffect, useState } from "react";

const beijingClock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

/** Hydrate both schedule views from the same request, then follow Beijing minute boundaries locally. */
export function useNextSweep(times: string[], initialTime: string) {
  const [now, setNow] = useState(initialTime);
  useEffect(() => {
    let timer: number;
    const tick = () => {
      const timestamp = Date.now();
      setNow(beijingClock.format(timestamp));
      timer = window.setTimeout(tick, 60_000 - timestamp % 60_000);
    };
    tick();
    return () => window.clearTimeout(timer);
  }, []);
  return { now, next: times.find(slot => slot > now) ?? times[0]! };
}
