"use client";

import { useRef, useState, useTransition } from "react";
import { Minus, Plus } from "lucide-react";
import { savePatrolConcurrencyAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";
import { Row } from "./settings/companion-ui";

export function PatrolConcurrencyForm({ initial, max, revision = null }: { initial: number; max: number; revision?: string | null }) {
  const router = useRouter();
  const limit = Math.max(1, max);
  const key = JSON.stringify([initial, revision]);
  const [saved, setSaved] = useState({ value: initial, revision, key });
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const writing = useRef(false);
  const current = !pending && saved.key !== key ? { value: initial, revision, key } : saved;
  if (current !== saved) setSaved(current);

  function change(next: number) {
    if (pending || writing.current || next < 1 || next > limit) return;
    writing.current = true;
    setError("");
    start(async () => {
      try {
        const result = await runAction(() => savePatrolConcurrencyAction(next, current.revision), setError);
        if (!result.ok) return;
        if (!result.value.success || !result.value.revision) {
          setError(result.value.message ?? "未能保存，请稍后重试。");
          if (result.value.conflict) router.refresh();
          return;
        }
        setSaved({ value: next, revision: result.value.revision, key });
        router.refresh();
      } finally { writing.current = false; }
    });
  }

  return <>
    <Row name="同时处理" hint="不同网盘可并行。同盘依次处理，手动获取也遵循这个设置。">
      <div className="stepper" aria-busy={pending}>
        <button type="button" className="icon" aria-label="减少并发" disabled={pending || current.value <= 1}
          onClick={() => change(current.value - 1)}><Minus size={15} /></button>
        <b aria-live="polite">{current.value} 部</b>
        <button type="button" className="icon" aria-label="增加并发" disabled={pending || current.value >= limit}
          onClick={() => change(current.value + 1)}><Plus size={15} /></button>
      </div>
    </Row>
    {error && <p role="alert" className="notice warn">{error}</p>}
  </>;
}
