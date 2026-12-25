"use client";

import type { CuePreference } from "@media-track/workflow/sync";
import { ArrowDown, ChevronRight, LockKeyhole, MoonStar, Plus, Undo2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { CueFace } from "../mediary-brand";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import type { CueSleepPreview } from "../../lib/cue/sleep-synthesis";

type Preference = CuePreference & { version?: string };
type Snapshot = { preferences: Preference[]; revision?: string; synced: boolean; readOnly?: boolean; demo?: boolean; undoId?: string };
type Selection =
  | { op: "save" | "history" | "clear" }
  | { op: "correct" | "forget" | "lock"; item: Preference };
const kinds = { taste: "观影口味", avoid: "不想看的内容", profile: "称呼与习惯" };
const labels = { save: "添加偏好", correct: "修改偏好", forget: "忘记这条偏好", clear: "清除所有长期偏好", history: "清空聊天记录", lock: "锁定偏好" };
const api = "/api/cue/privacy";
const consolidateApi = "/api/cue/memories/consolidate";

function describePrivacyMode(snapshot: Snapshot) {
  if (snapshot.demo) return "演示模式不会保存你的偏好。";
  if (snapshot.readOnly) return "家庭偏好在这台设备上只读。请在影院主机上修改或整理，清空本机聊天不影响家庭偏好。";
  if (snapshot.synced) return "Cue 会用这些偏好推荐影片。偏好和聊天风格在同步组内加密共享。";
  return "Cue 会用这些偏好推荐影片。当前没有开启多端同步。";
}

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
  const [preview, setPreview] = useState<CueSleepPreview>();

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
    setPreview(undefined);
    setSnapshot(undefined);
    setReload(n => n + 1);
  };
  const item = selection && "item" in selection ? selection.item : undefined;
  const editing = selection?.op === "correct" || selection?.op === "save";
  const locking = selection?.op === "lock";
  const confirm = locking && item?.locked ? "解锁偏好" : selection ? labels[selection.op] : "";
  const syncNote = snapshot?.synced ? "更改会同步到组内其他设备。" : "";

  const organize = async (mode: "preview" | "commit" | "undo", consent?: string) => {
    if (busy || !snapshot || snapshot.readOnly) return;
    let body: { mode: "preview"; consent?: string } | { mode: "commit"; plan: CueSleepPreview["plan"] } | { mode: "undo"; id: string };
    switch (mode) {
      case "preview":
        body = consent ? { mode, consent } : { mode };
        break;
      case "commit":
        if (!preview?.plan) return;
        body = { mode, plan: preview.plan };
        break;
      case "undo":
        if (!snapshot.undoId) return;
        body = { mode, id: snapshot.undoId };
        break;
    }
    setBusy(true);
    setNotice("");
    setError("");
    try {
      const res = await fetch(consolidateApi, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: "error",
      });
      if (res.status === 409 || res.status === 403) {
        const errBody = await res.json().catch(() => null);
        setPreview(undefined);
        const refreshed = await fetch(api, { cache: "no-store" }).then(responseData).catch(() => null);
        if (refreshed) {
          setSnapshot(refreshed);
        } else {
          setSnapshot(undefined);
          setReload(n => n + 1);
        }
        throw new Error(errBody?.error || "暂时无法读取，请稍后重试。");
      }
      const data = await responseData(res);
      if (mode === "preview") {
        setPreview(data);
      } else {
        if (!data.ok || data.mode !== mode) throw new Error("请刷新查看最新整理结果。");
        setPreview(undefined);
        setSnapshot(await responseData(await fetch(api, { cache: "no-store" })));
        setNotice(mode === "undo" ? "已还原整理前的偏好。" : "已合并重复口味。");
      }
    } catch (err) {
      setError(err instanceof Error && !(err instanceof TypeError) ? err.message : "连接中断，请刷新查看最新结果。");
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (!snapshot || !selection || busy || snapshot.demo || (snapshot.readOnly && selection.op !== "history")) return;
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
          : { op, id: item!.id, revision: item!.revision, version: item!.version,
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
    <section className="m2-card m2-form-col" aria-label="记忆与隐私">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-3 text-xl font-semibold"><CueFace size={36} />Cue 记得你</h2>
        {!snapshot.readOnly && <Button variant="secondary" size="sm" disabled={busy} onClick={() => choose({ op: "save" })}>
          <Plus size={15} aria-hidden />添加偏好
        </Button>}
      </div>
      <p className="mt-3 text-sm leading-6 text-[var(--m2-ink-2)]">
        {describePrivacyMode(snapshot)}
      </p>
      {!snapshot.demo && (snapshot.preferences.length ? (
        <ul className="mt-6 divide-y divide-[var(--m2-rule)]">
          {snapshot.preferences.map(pref => (
            <li key={pref.id}>
              <button type="button" disabled={snapshot.readOnly || busy}
                onClick={() => choose({ op: pref.locked ? "lock" : pref.reminder ? "forget" : "correct", item: pref })}
                className="group flex w-full cursor-pointer items-center justify-between gap-4 py-4 text-left disabled:cursor-default">
                <span className="min-w-0">
                  <span className="flex items-center gap-2 text-xs text-[var(--m2-ink-2)]">
                    {pref.reminder ? "到片提醒" : pref.topic || kinds[pref.kind]}
                    {pref.locked && <><LockKeyhole size={12} aria-hidden />已锁定</>}
                  </span>
                  <span className={`mt-1.5 block text-[15px] leading-6 whitespace-pre-line [overflow-wrap:anywhere] ${snapshot.readOnly ? "" : "line-clamp-3"}`}>{pref.text}</span>
                </span>
                {!snapshot.readOnly && <ChevronRight size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-3)] motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5" />}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-5 rounded-2xl bg-[var(--m2-paper-2)] p-4 text-sm leading-6 text-[var(--m2-ink-2)]">
          {snapshot.readOnly ? "家庭影院还没有长期偏好。" : "还没有长期偏好。可以直接对 Cue 说「以后多推荐点公路电影」。"}
        </p>
      ))}
      <div role="status" className="mt-3 text-sm text-[var(--m2-accent-text)] empty:hidden">{notice}</div>
      {!selection && !preview && error && <div role="alert" className="mt-3 text-sm text-[var(--m2-danger)]">
        {error} <button type="button" className="underline" onClick={refresh}>刷新</button>
      </div>}
      {!snapshot.demo && (
        <div className="mt-5 divide-y divide-[var(--m2-rule-subtle)] border-t border-[var(--m2-rule)] [&>div:last-child]:pb-0">
          {!snapshot.readOnly && (snapshot.undoId || snapshot.preferences.length > 0) && (
            <div className="flex flex-wrap items-center justify-between gap-3 py-5">
              <div className="min-w-[180px] flex-1">
                <h3 className="flex items-center gap-2 text-sm font-semibold">
                  <MoonStar size={15} aria-hidden className="text-[var(--m2-accent-text)]" />睡眠整理
                </h3>
                <p className="m2-card-note mt-1">{snapshot.undoId
                  ? "整理后 24 小时内可以还原。再次编辑偏好后失效。"
                  : "先在本机找出重复口味。你确认后才合并，不读取聊天。"}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                {snapshot.undoId && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void organize("undo")}>
                  <Undo2 size={14} aria-hidden />一键还原
                </Button>}
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => void organize("preview")}>
                  {busy && !preview && !selection ? "处理中…" : "预览整理"}
                </Button>
              </div>
            </div>
          )}
          {!snapshot.readOnly && snapshot.preferences.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 py-5">
              <div><h3 className="text-sm font-semibold">长期偏好</h3>
                <p className="m2-card-note mt-1">清除后仍保留聊天记录、聊天风格和选源设置。</p>
              </div>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => choose({ op: "clear" })}>清除偏好</Button>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 py-5">
            <div><h3 className="text-sm font-semibold">聊天记录</h3>
              <p className="m2-card-note mt-1">当前影院的聊天和附件不随同步组共享。</p>
            </div>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => choose({ op: "history" })}>清空聊天</Button>
          </div>
        </div>
      )}
      <Dialog open={!!preview} onOpenChange={open => { if (!busy && !open) { setPreview(undefined); setError(""); } }}>
        {preview && <DialogContent className="flex max-w-[540px] flex-col p-6">
          <DialogTitle className="flex items-center gap-2 text-lg font-semibold">
            <MoonStar aria-hidden size={18} className="text-[var(--m2-accent-text)]" />睡眠整理预览
          </DialogTitle>
          <DialogDescription className="mt-2 text-sm leading-6 text-[var(--m2-ink-2)]">
            {preview.plan.groups.length ? `发现 ${preview.plan.groups.length} 组可以合并的口味。` : "没有发现可以直接合并的口味。"}
            聊天风格、避雷、到片提醒和锁定项保持不变。
          </DialogDescription>
          <div className="mt-3 min-h-0 overflow-y-auto overscroll-contain">
            <ol className="divide-y divide-[var(--m2-rule)]">
              {preview.plan.groups.map(g => <li key={g.before[0]!.path} className="space-y-2 py-3 text-sm leading-6 [overflow-wrap:anywhere]">
                <p className="text-xs text-[var(--m2-ink-3)]">合并前 · {g.reason === "duplicate" ? "内容重复" : "模型建议合并相近的口味"}</p>
                <ul className="list-disc pl-5 text-[var(--m2-ink-2)]">
                  {g.before.map(s => <li key={s.path}>{s.text}</li>)}
                </ul>
                <p className="flex items-center gap-1.5 text-xs text-[var(--m2-accent-text)]"><ArrowDown size={13} aria-hidden />合并后</p>
                <p className="rounded-xl bg-[var(--m2-accent-soft)] px-3 py-2">{g.after}</p>
              </li>)}
            </ol>
            {preview.model && <div className="mt-2 space-y-2 border-t border-[var(--m2-rule)] pt-4">
              <p className="text-xs leading-5 text-[var(--m2-ink-2)] [overflow-wrap:anywhere]">
                可把以下 {preview.model.fragments.length} 条相近口味交给 {preview.model.label} 核对一次。
                最多输出 {preview.model.maxOutputTokens} 个词元，可能消耗模型额度。不会发送聊天记录。
              </p>
              <ul className="list-disc pl-5 text-sm leading-6 text-[var(--m2-ink-2)] [overflow-wrap:anywhere]">
                {preview.model.fragments.map((text, i) => <li key={i}>{text}</li>)}
              </ul>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void organize("preview", preview.model?.consent)}>
                允许模型核对这次预览
              </Button>
            </div>}
          </div>
          {error && <p className="mt-3 text-sm text-[var(--m2-danger)]" role="alert">{error}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setPreview(undefined); setError(""); }}>关闭</Button>
            {!!preview.plan.groups.length && <Button size="sm" disabled={busy} onClick={() => void organize("commit")}>
              {busy ? "处理中…" : "确认合并"}
            </Button>}
          </div>
        </DialogContent>}
      </Dialog>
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
