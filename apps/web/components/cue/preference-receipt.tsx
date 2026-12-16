"use client";

import { useState } from "react";
import { Check, Undo2 } from "lucide-react";
import { undoCueChange, type CueChangeReceipt } from "@media-track/workflow/sync";
import { useRouter } from "../../lib/use-router";
import { Button } from "../ui/button";

export function PreferenceReceipt({ receipt, busy }: { receipt: CueChangeReceipt; busy: boolean }) {
  const router = useRouter();
  const [status, setStatus] = useState<"saved" | "busy" | "undone" | "changed" | "failed">("saved");
  const undo = async () => {
    if (busy || status === "busy") return;
    setStatus("busy");
    try {
      const response = await fetch("/api/cue/privacy", {
        method: "PUT", headers: { "content-type": "application/json" }, redirect: "error",
        body: JSON.stringify({ ...undoCueChange(receipt), version: receipt.version }),
      });
      if (response.status === 409) { setStatus("changed"); return; }
      if (!response.ok || !Array.isArray((await response.json()).preferences)) throw new Error("No receipt");
      setStatus("undone");
      if (window.location.pathname === "/feed") router.refresh();
    } catch { setStatus("failed"); }
  };
  if (status === "undone" || status === "changed") return (
    <span role="status" className="text-xs text-[var(--m2-ink-2)]">
      {status === "undone" ? "已撤销" : "偏好已变化，保留了最新内容。"}
    </span>
  );
  return (
    <div className="flex max-w-full flex-wrap items-center gap-x-2 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
      <span className="inline-flex min-w-0 items-start gap-2 [overflow-wrap:anywhere]">
        <Check className="mt-1 shrink-0 text-[var(--m2-accent-text)]" size={14} aria-hidden />
        <span>{receipt.reminder ? "已记下" : receipt.op === "correct" ? "已更正为" : "已记住"}「{receipt.text}」</span>
      </span>
      <Button size="sm" variant="ghost" className="px-2 text-xs text-[var(--m2-ink-2)]" onClick={() => void undo()}
        disabled={busy || status === "busy"} aria-label={receipt.reminder ? "撤销这条提醒" : "撤销这次偏好更改"}>
        <Undo2 size={13} aria-hidden />{status === "busy" ? "撤销中…" : "撤销"}
      </Button>
      {status === "failed" && <span role="alert" className="text-[var(--m2-danger)]">未能核实结果，请重试。</span>}
    </div>
  );
}
