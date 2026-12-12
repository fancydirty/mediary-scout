"use client";

import { useState } from "react";
import type { FeedPageData } from "../../lib/feed/feed-server-data";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";

type Notes = FeedPageData["proactiveDoc"];

export function CurationPreferences({ doc, isDemo, onClose, onSaved, onToast }: {
  doc: Notes;
  isDemo: boolean;
  onClose: () => void;
  onSaved: (doc: Notes) => void;
  onToast: (message: string) => void;
}) {
  const [value, setValue] = useState(doc.content);
  const [pending, setPending] = useState(false);
  const [reset, setReset] = useState(false);
  const [error, setError] = useState("");

  async function save() {
    if (pending || (!reset && !value.trim())) return;
    setPending(true);
    setError("");
    try {
      let updated = { content: value.trim(), isCustomized: true };
      if (!isDemo) {
        const response = await (reset
          ? fetch("/api/cue/brain?doc=proactive", { method: "DELETE" })
          : fetch("/api/cue/brain", { method: "PUT", headers: { "content-type": "application/json" },
              body: JSON.stringify({ docId: "proactive", content: value.trim() }) }));
        if (!response.ok) throw new Error();
        const result = await response.json() as { notes?: Notes };
        if (!result.notes) throw new Error();
        updated = result.notes;
      }
      onSaved(updated);
      onToast(isDemo ? "演示模式下暂时保存" : reset ? "已恢复默认策展偏好" : "已保存策展偏好");
      onClose();
    } catch {
      setError("未能保存，当前修改已保留。请稍后重试。");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
      <DialogContent className="w-[min(500px,calc(100vw-24px))] overflow-y-auto p-6">
        <DialogTitle className="text-lg font-semibold">{reset ? "恢复默认策展偏好？" : "策展偏好"}</DialogTitle>
        <DialogDescription className="mt-2 text-sm text-[var(--m2-ink-2)]">
          {reset ? "会清除你在这里写下的要求。选源和字幕偏好不变。" : "下次为你挑片时，有什么想让 Cue 留意的？"}
        </DialogDescription>
        <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
          {!reset ? (
            <label className="mt-5 block">
              <span className="sr-only">挑片要求</span>
              <textarea rows={6} maxLength={4000} value={value} disabled={pending}
                className="w-full resize-y rounded-xl bg-[var(--m2-paper)] p-3 text-base leading-relaxed"
                onChange={(event) => setValue(event.target.value)} />
            </label>
          ) : null}
          {error ? <p role="alert" className="mt-2 text-sm text-[var(--m2-danger)]">{error}</p> : null}
          <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
            {doc.isCustomized && !isDemo && !reset ? (
              <Button variant="ghost" size="sm" className="mr-auto" disabled={pending} onClick={() => setReset(true)}>恢复默认</Button>
            ) : null}
            <Button variant="secondary" size="sm" disabled={pending} onClick={() => reset ? setReset(false) : onClose()}>取消</Button>
            <Button type="submit" variant={reset ? "danger" : "primary"} size="sm"
              disabled={pending || (!reset && (!value.trim() || value === doc.content))}>
              {reset ? "确认恢复" : "保存更改"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
