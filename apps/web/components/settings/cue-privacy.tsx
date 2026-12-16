"use client";

import type { CuePreference } from "@media-track/workflow/sync";
import { ChevronRight, LockKeyhole, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { CueFace } from "../mediary-brand";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";

type Snapshot = { preferences: CuePreference[]; revision?: string; synced: boolean; readOnly?: boolean };
type Selection =
  | { op: "save" | "history" | "clear" }
  | { op: "correct" | "forget" | "lock"; item: CuePreference };
const kinds = { taste: "观影口味", avoid: "不想看的内容", profile: "称呼与习惯" };
const labels = { save: "添加偏好", correct: "修改偏好", forget: "忘记这条偏好", clear: "清除所有长期偏好", history: "清空聊天记录", lock: "锁定偏好" };
const api = "/api/cue/privacy";

async function responseData(response: Response) {
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) throw new Error(body?.error || "暂时无法读取，请稍后重试。");
  return body;
}

export function CuePrivacySettings() {
  const router = useRouter();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [selection, setSelection] = useState<Selection>();
  const [draft, setDraft] = useState("");
  const [kind, setKind] = useState<CuePreference["kind"]>("taste");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    fetch(api, { cache: "no-store", signal }).then(responseData).then(data => {
      if (!signal.aborted) setSnapshot(data);
    }).catch(() => {
      if (!signal.aborted) setError("暂时无法读取观影偏好。");
    });
    return () => controller.abort();
  }, [reload]);

  const choose = (next?: Selection) => {
    setError("");
    setNotice("");
    setSelection(next);
    setDraft(next && "item" in next ? next.item.text : "");
    setKind("taste");
  };
  const refresh = () => {
    choose();
    setSnapshot(undefined);
    setReload(n => n + 1);
  };
  const item = selection && "item" in selection ? selection.item : undefined;
  const editing = selection?.op === "correct" || selection?.op === "save";
  const locking = selection?.op === "lock";
  const confirm = locking && item?.locked ? "解锁偏好" : selection ? labels[selection.op] : "";
  const syncNote = snapshot?.synced ? "更改会同步到组内其他设备。" : "";

  const submit = async () => {
    if (!snapshot || snapshot.readOnly || !selection || busy) return;
    setBusy(true);
    setError("");
    try {
      const op = selection.op;
      if (op === "history") {
        const response = await fetch("/api/cue/history?keepMemories=true", { method: "DELETE" });
        const result = await responseData(response);
        if (!result.ok || !result.keptMemories) throw new Error("未能核实清空结果，请重新查看。");
        router.refresh();
      } else {
        const change = op === "clear" ? { op, revision: snapshot.revision }
          : op === "save" ? { op, kind, text: draft.trim() }
          : { op, id: item!.id, revision: item!.revision,
            ...(op === "lock" ? { locked: !item!.locked } : op === "correct" ? { text: draft.trim() } : {}) };
        const response = await fetch(api, {
          method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change),
        });
        setSnapshot(await responseData(response));
      }
      setSelection(undefined);
      setDraft("");
      setNotice(op === "history" ? "聊天记录已清空，长期偏好已保留。" : op === "clear" ? "长期偏好已清除，聊天记录已保留。"
        : op === "forget" ? "已忘记这条偏好。" : locking ? item?.locked ? "已解锁。" : "已锁定。" : "偏好已保存。");
    } catch (err) {
      setError(err instanceof Error && !(err instanceof TypeError) ? err.message : "连接中断，请刷新查看最新结果。");
    } finally {
      setBusy(false);
    }
  };

  if (!snapshot) {
    return error ? <div role="alert" className="text-sm">{error} <Button variant="secondary" size="sm" onClick={refresh}>重试</Button></div>
      : <p role="status" className="m2-card-note">正在读取偏好…</p>;
  }

  return (
    <section className="m2-form-col pt-1" aria-label="记忆与隐私">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-3 text-xl font-semibold"><CueFace size={36} />影伴记住的偏好</h2>
        {!snapshot.readOnly && <Button variant="secondary" size="sm" onClick={() => choose({ op: "save" })}>
          <Plus size={15} aria-hidden />添加偏好
        </Button>}
      </div>
      <p className="mt-3 text-sm leading-6 text-[var(--m2-ink-2)]">
        {snapshot.readOnly ? "演示模式不会保存你的偏好。" : snapshot.synced
          ? "Cue 会用这些偏好推荐影片。偏好和聊天风格在同步组内加密共享。"
          : "Cue 会用这些偏好推荐影片。当前没有开启多端同步。"}
      </p>
      {!snapshot.readOnly && (snapshot.preferences.length ? (
        <ul className="mt-6 divide-y divide-[var(--m2-rule)]">
          {snapshot.preferences.map(pref => (
            <li key={pref.id}>
              <button type="button" onClick={() => choose({ op: pref.locked ? "lock" : pref.reminder ? "forget" : "correct", item: pref })}
                className="group flex w-full cursor-pointer items-center justify-between gap-4 py-4 text-left">
                <span className="min-w-0">
                  <span className="flex items-center gap-2 text-xs text-[var(--m2-ink-2)]">
                    {pref.reminder ? "到片提醒" : pref.topic || kinds[pref.kind]}
                    {pref.locked && <><LockKeyhole size={12} aria-hidden />已锁定</>}
                  </span>
                  <span className="mt-1.5 line-clamp-3 text-[15px] leading-6 whitespace-pre-line [overflow-wrap:anywhere]">{pref.text}</span>
                </span>
                <ChevronRight size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-3)] transition-transform group-hover:translate-x-0.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-7 rounded-2xl bg-[var(--m2-paper-1)] p-5 text-sm leading-6 text-[var(--m2-ink-2)]">
          还没有长期偏好。可以直接对 Cue 说「以后多推荐点公路电影」。
        </p>
      ))}
      <div role="status" className="mt-3 text-sm text-[var(--m2-accent-text)] empty:hidden">{notice}</div>
      {!snapshot.readOnly && (
        <div className="mt-8 divide-y divide-[var(--m2-rule-subtle)] border-t border-[var(--m2-rule)]">
          {snapshot.preferences.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 py-5">
              <div><h3 className="text-sm font-semibold">长期偏好</h3>
                <p className="m2-card-note mt-1">清除后仍保留聊天记录、聊天风格和选源设置。</p>
              </div>
              <Button size="sm" variant="secondary" onClick={() => choose({ op: "clear" })}>清除偏好</Button>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 py-5">
            <div><h3 className="text-sm font-semibold">聊天记录</h3>
              <p className="m2-card-note mt-1">当前影院的聊天和附件不随同步组共享。</p>
            </div>
            <Button size="sm" variant="secondary" onClick={() => choose({ op: "history" })}>清空聊天</Button>
          </div>
        </div>
      )}
      <Dialog open={!!selection} onOpenChange={open => { if (!busy && !open) choose(); }}>
        {selection && (
          <DialogContent className="max-w-[470px] overflow-y-auto p-6">
            <DialogTitle className="text-lg font-semibold">{confirm}{editing ? "" : "？"}</DialogTitle>
            <DialogDescription className="mt-2 text-sm leading-6 text-[var(--m2-ink-2)]">
              {selection.op === "history" ? "将删除当前影院内的全部影伴聊天和附件，无法撤销。长期偏好、其他设备的本地聊天和已经交办的任务不受影响。"
                : selection.op === "clear" ? "包括已锁定的偏好，清除后无法撤销。聊天记录不会删除。" + syncNote
                : selection.op === "forget" ? "以后推荐时将不再参考这条偏好。原来的聊天记录仍会保留。" + syncNote
                : locking ? (item?.locked ? "解锁后可再次修改或忘记这条偏好。" : "锁定后，Cue 无法再改写或忘记这条偏好。") + syncNote
                : "只写希望 Cue 长期记住的观影习惯。" + syncNote}
            </DialogDescription>
            {selection.op === "save" && <select className="m2-input mt-4 h-10 w-full" aria-label="偏好类型" value={kind}
              onChange={e => setKind(e.target.value as CuePreference["kind"])} disabled={busy}>
              {Object.entries(kinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>}
            {editing ? <textarea className="m2-input mt-4 w-full resize-y py-3 leading-6" aria-label="观影偏好"
              value={draft} disabled={busy} rows={item?.topic ? 8 : 3} maxLength={item?.topic ? 6000 : 320}
              onChange={e => setDraft(e.target.value)} placeholder="比如，喜欢节奏慢一点的公路片" />
              : item && <p className="mt-4 text-[15px] leading-6 whitespace-pre-line [overflow-wrap:anywhere]">{item.text}</p>}
            {error && <div className="mt-3 text-sm text-[var(--m2-danger)]" role="alert">{error} <button type="button" className="underline" onClick={refresh}>刷新</button></div>}
            <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
              {selection.op === "correct" && item && <div className="mr-auto flex gap-1">
                <Button size="sm" variant="ghost" className="px-2 text-[var(--m2-danger)]" disabled={busy} onClick={() => choose({ op: "forget", item })}>忘记</Button>
                {item.kind === "taste" && <Button size="sm" variant="ghost" className="px-2" disabled={busy}
                  onClick={() => choose({ op: "lock", item })}>锁定</Button>}
              </div>}
              <Button size="sm" variant="ghost" onClick={() => choose()} disabled={busy}>取消</Button>
              <Button size="sm" variant={editing || locking ? "primary" : "danger"} onClick={() => void submit()}
                disabled={busy || (editing && (!draft.trim() || draft.trim() === item?.text))}>
                {busy ? "处理中…" : editing ? "保存" : locking ? item?.locked ? "解锁" : "锁定" : confirm}
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </section>
  );
}
