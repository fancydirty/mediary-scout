"use client";

import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { CueNotice } from "@media-track/workflow/sync";
import { useRouter } from "../../lib/use-router";
import { useCinemaOverlay } from "../cinema-overlay-context";
import { CueFace } from "../mediary-brand";
import { Button } from "../ui/button";

export function ReadyNotice({ notice }: { notice: CueNotice }) {
  const { openMediaSheet, showToast } = useCinemaOverlay();
  const router = useRouter();
  const [status, setStatus] = useState<"active" | "busy" | "closed">("active");
  if (status === "closed") return null;
  const dismiss = async () => {
    setStatus("busy");
    try {
      const r = await fetch("/api/cue/privacy", {
        method: "PUT", headers: { "content-type": "application/json" }, redirect: "error",
        body: JSON.stringify({ op: "forget", id: notice.id, revision: notice.revision }),
      });
      if (r.status === 409) { router.refresh(); showToast("提醒有变化，已重新核对。"); }
      else if (!r.ok || !Array.isArray((await r.json()).preferences)) throw new Error();
      setStatus("closed");
    } catch {
      setStatus("active");
      showToast("暂时没能取消这条提醒，请重试。");
    }
  };
  return (
    <section aria-label="影伴提醒" className="flex items-center justify-between gap-2">
      <button type="button" onClick={() => openMediaSheet({ tmdbId: notice.tmdbId, mediaType: notice.mediaType,
        ...(notice.seasonNumber && { seasonNumber: notice.seasonNumber }) })}
        className="flex min-w-0 cursor-pointer items-center gap-3 text-left text-[var(--m2-ink)] hover:text-[var(--m2-accent-text)]">
        <CueFace size={38} expression="idle" />
        <span className="min-w-0">
          <strong className="block text-base leading-snug [overflow-wrap:anywhere]">{notice.title}</strong>
          <span className="mt-1 block text-sm leading-relaxed text-[var(--m2-ink-2)]">{notice.reason}</span>
        </span>
        <ChevronRight className="shrink-0" size={16} aria-hidden />
      </button>
      <Button size="sm" variant="ghost" className="shrink-0 text-xs text-[var(--m2-ink-2)]"
        disabled={status === "busy"} onClick={() => void dismiss()}>不再提醒</Button>
    </section>
  );
}
