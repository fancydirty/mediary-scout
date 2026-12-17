"use client";

import Link from "next/link";
import type { SourceSetup } from "../lib/cue/source-setup";
import { useCinemaOverlay } from "./cinema-overlay-context";

const nextStep = {
  connect_drive: "连接网盘",
  configure: "配置找片服务",
  repair: "检查片源",
  disabled: "查看已停用的片源",
};

export function SourceSetupLink({ state, storageId }: { state: SourceSetup; storageId?: string | undefined }) {
  const { dismissMediaSheetForNavigation } = useCinemaOverlay();
  if (!Object.hasOwn(nextStep, state) || state === "ready" || state === "managed") return null;
  const query = new URLSearchParams({ tab: "drives" });
  if (storageId) query.set("w", storageId);
  if (state === "repair") query.set("check", "sources");
  const anchor = state === "connect_drive" ? "" : state === "disabled" ? "#source-list" : "#sources";
  return (
    <Link href={`/settings?${query}${anchor}`}
      className="inline-flex min-h-9 items-center font-medium text-[var(--m2-accent-text)] hover:underline"
      onNavigate={dismissMediaSheetForNavigation}>{nextStep[state]}</Link>
  );
}
