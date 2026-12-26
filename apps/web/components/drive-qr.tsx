"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { LoaderCircle } from "lucide-react";

export type LoginTarget = { expected?: string | undefined };

// A new code, a different login method or a closed sheet invalidates the
// previous request as well as any deferred poll still waiting for its timer.
export function useDriveQr() {
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  return () => {
    controller.current?.abort();
    controller.current = new AbortController();
    return controller.current.signal;
  };
}

export function driveQrStatusLabel(
  phase: "waiting" | "scanned" | "confirming",
  waitingLabel: string,
): string {
  if (phase === "waiting") return waitingLabel;
  if (phase === "scanned") return "已扫码，请在手机上确认";
  return "正在完成登录…";
}

export function LoginCode({ src, alt, busy, children }: {
  src: string; alt: string; busy?: boolean; children: ReactNode;
}) {
  return <div className="drive-qr">
    {/* QR URLs are one-time, local, non-cacheable image routes. */}
    {/* eslint-disable-next-line @next/next/no-img-element */}
    <img src={src} alt={alt} width={164} height={164} />
    <strong role="status">{busy && <LoaderCircle size={14} className="animate-spin" aria-hidden />}{children}</strong>
  </div>;
}
