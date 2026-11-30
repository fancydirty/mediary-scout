"use client";

import { useState, useTransition } from "react";
import { LoaderCircle } from "lucide-react";
import { useRouter } from "../lib/use-router";
import { unbindStorageAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";

/** Per-drive「取消绑定」(settings). Two-step: click → confirm. On success the
 *  drive disappears from the account; tracking data is kept (re-bind restores). */
export function UnbindStorageButton({ storageId, label }: { storageId: string; label: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  if (result?.ok) {
    return <span className="text-xs text-[var(--m2-ink-2)]">{result.message}</span>;
  }

  if (!confirming) {
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="hover:bg-[var(--m2-danger-soft)] hover:text-[var(--m2-danger)]"
          onClick={() => setConfirming(true)}
        >
          取消绑定
        </Button>
        {result && !result.ok ? (
          <span className="text-xs leading-snug text-[var(--m2-warn)]">{result.message}</span>
        ) : null}
      </span>
    );
  }

  return (
    <div className="flex w-full flex-col gap-2.5 rounded-xl border border-[color-mix(in_oklch,var(--m2-danger)_38%,transparent)] bg-[var(--m2-danger-soft)] p-3">
      <p className="m-0 text-xs leading-relaxed text-[var(--m2-ink)]">
        取消绑定 {label}？追踪记录保留，重绑同盘可恢复。
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="danger"
          size="sm"
          disabled={pending}
          onClick={() =>
            startTransition(async () => {
              // 必须 catch(见 runAction 注释)。**状态机复位 setConfirming(false)
              // 必须在失败时也执行** —— 否则抛错后按钮永远停在「确认取消绑定」
              // 的中间态(spec B 点名的陷阱)。
              const r = await runAction(
                () => unbindStorageAction(storageId),
                (msg) => setResult({ ok: false, message: msg }),
              );
              setConfirming(false);
              if (!r.ok) return;
              setResult(r.value);
              if (r.value.ok) router.refresh();
            })
          }
        >
          {pending ? <LoaderCircle size={13} className="animate-spin" aria-hidden /> : null}
          {pending ? "处理中…" : "确认取消绑定"}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => setConfirming(false)}>
          返回
        </Button>
      </div>
    </div>
  );
}
