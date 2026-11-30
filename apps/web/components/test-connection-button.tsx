"use client";

import { useState, useTransition } from "react";
import { LoaderCircle } from "lucide-react";
import { testStorageConnectionAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";

/** Per-drive "测试连接" button (settings). Probes the cookie; a dead one freezes
 *  the drive server-side, and the result message tells the user to re-bind. */
export function TestConnectionButton({ storageId }: { storageId: string }) {
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            const r = await runAction(
              () => testStorageConnectionAction(storageId),
              (msg) => setResult({ ok: false, message: msg }),
            );
            if (!r.ok) return;
            setResult({ ok: r.value.ok, message: r.value.message });
          })
        }
      >
        {pending ? <LoaderCircle size={13} className="animate-spin" aria-hidden /> : null}
        {pending ? "检测中…" : "测试连接"}
      </Button>
      {result ? (
        <span
          className={`text-xs leading-snug ${
            result.ok ? "text-[var(--m2-accent-text)]" : "text-[var(--m2-warn)]"
          }`}
        >
          {result.message}
        </span>
      ) : null}
    </span>
  );
}
