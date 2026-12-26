"use client";

import type { CuePreference } from "@media-track/workflow/sync";
import { ArrowDown, Heart, LockKeyhole, Moon, Plus, ShieldMinus, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { CueFace } from "../mediary-brand";
import { useRouter } from "../../lib/use-router";
import { Button } from "../ui/button";
import { countCueMemoryPreferences } from "../../lib/cue/shared";
import type { CueSleepPreview } from "../../lib/cue/sleep-synthesis";
import { CompanionDialog, Confirm, Row, Segments } from "./companion-ui";

type Preference = CuePreference & { version?: string };
type Snapshot = { preferences: Preference[]; revision?: string; synced: boolean; readOnly?: boolean; demo?: boolean; undoId?: string };
type Selection = { op: "save" } | { op: "correct" | "forget" | "lock"; item: Preference };
const kinds = { taste: "观影口味", avoid: "不想看的内容", profile: "称呼与习惯" };
const api = "/api/cue/privacy";
const consolidateApi = "/api/cue/memories/consolidate";
export type MemoryCounts = { taste: number; avoid: number };

class PrivacyError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}
async function request<T>(url: string, signal: AbortSignal, method = "GET", data?: unknown): Promise<T> {
  const response = await fetch(url, { signal, method, cache: "no-store", redirect: "error",
    ...(data ? { body: JSON.stringify(data), headers: { "Content-Type": "application/json" } } : {}) });
  const result = await response.json().catch(() => null);
  signal.throwIfAborted();
  if (!response.ok || !result) {
    throw new PrivacyError(result?.error || "未能核实结果，请刷新后再试。", response.status);
  }
  return result;
}
function message(error: unknown) {
  return error instanceof PrivacyError ? error.message : "连接中断，请刷新查看最新结果。";
}

// The three frames are original artwork, also used when a cached cover
// cannot be decoded. Nothing is fetched from a demo image directory.
function FilmFrame({ index }: { index: number }) {
  const colors = [["#144031", "#307c64", "#9ce2ad"], ["#153934", "#206956", "#d9f7bf"], ["#0e3731", "#28705b", "#79dcc0"]][index]!;
  return <svg width="41" height="63" viewBox="0 0 41 63" fill="none" aria-hidden>
    <rect width="41" height="63" fill={colors[0]} />
    <circle cx={12 + index * 8} cy={23 - index * 3} r={index === 1 ? 11 : 6} fill={colors[2]} opacity=".87" />
    <path d={["M0 26 13 17 24 31 34 20 41 28V63H0Z", "M0 35 15 25 24 31 36 19 41 24V63H0Z", "M0 21 9 18 30 37 41 27V63H0Z"][index]} fill={colors[1]} />
    <path d="M0 34Q12 39 23 32T41 28V63H0Z" fill="#102d25" />
    <path d="M0 43Q14 38 26 41T41 37V63H0Z" fill="#071e18" />
    <path d="M13 50H28M16 53H25" stroke={colors[2]} opacity=".7" />
    <path d="M3 1V63M38 1V63" stroke="#dcfff0" strokeWidth="2" strokeDasharray="3 4" opacity=".52" />
  </svg>;
}

export function MemoryArt({ posters, album = false }: { posters: string[]; album?: boolean }) {
  const [failed, setFailed] = useState<string[]>([]);
  return <span className={album ? "mem-album" : "small-posters"} aria-hidden>
    {[0, 1, 2].map(index => {
      const src = posters[index];
      return src && !failed.includes(src)
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={src} alt="" key={src} draggable={false} onError={() => setFailed(prev => [...prev, src])} />
        : <FilmFrame key={index} index={index} />;
    })}
  </span>;
}

export function PrivacyConfirmation({ action, close, done }: {
  action: "history" | "clear"; close: () => void; done: (text: string) => void;
}) {
  const history = action === "history";
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const active = useRef<AbortController | null>(null);
  const pending = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    if (!history) void request<Snapshot>(api, controller.signal).then(data => {
      if (!controller.signal.aborted) setSnapshot(data);
    }).catch(err => { if (!controller.signal.aborted) setError(message(err)); });
    return () => controller.abort();
  }, [history, reload]);
  const allowed = history || !!(snapshot?.revision && !snapshot.readOnly && !snapshot.demo && snapshot.preferences.length);
  async function submit() {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || !allowed || pending.current) return;
    pending.current = true;
    setBusy(true); setError("");
    try {
      if (history) {
        const result = await request<{ ok: boolean; keptMemories: boolean }>("/api/cue/history?keepMemories=true", signal, "DELETE");
        if (!result.ok || !result.keptMemories) throw new PrivacyError("未能核实清空结果，请重新查看。");
        done("本机聊天已清空，长期偏好已保留。");
      } else {
        const result = await request<Snapshot>(api, signal, "PUT", { op: "clear", revision: snapshot!.revision });
        if (!Array.isArray(result.preferences) || result.preferences.length) throw new PrivacyError("偏好未全部清除，请刷新核对。");
        done("长期偏好已清除，聊天记录已保留。");
      }
    } catch (err) {
      if (!signal.aborted) { setError(message(err)); setSnapshot(undefined); }
    } finally {
      pending.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  return <CompanionDialog confirm title={history ? "清空这台设备的聊天？" : "清除所有长期偏好？"}
    onClose={() => { if (!busy) close(); }}
    body={history ? "将删除当前影院的本机对话和附件，无法撤销。长期偏好和已交办的任务不受影响。" :
      "包含锁定项，清除后无法撤销。聊天记录、聊天风格和选源设置仍会保留。" + (snapshot?.synced ? "更改会同步到影院内其他设备。" : "")}
    footer={<>
      <Button variant="ghost" data-safe disabled={busy} onClick={close}>取消</Button>
      <Button variant="danger" disabled={busy || !allowed} onClick={() => void submit()}>
        {busy ? "正在处理…" : history ? "确认清空聊天" : "确认清除偏好"}
      </Button>
    </>}>
    {!history && !error && !allowed && <p role="status">{!snapshot ? "正在核对偏好…" : snapshot.readOnly ? "请在主机上操作。" : "没有可清除的长期偏好。"}</p>}
    {error && <p className="warn" role="alert">{error}{!history && <Button variant="ghost" size="sm"
      onClick={() => { setError(""); setReload(n => n + 1); }}>重新核对</Button>}</p>}
  </CompanionDialog>;
}

type MemoryTab = "taste" | "avoid" | "sleep";

/** The settings dialog and Cue's memory panel share one revision-aware editor. */
export function Memory({ readOnly = false, posters = [], onCountsChange, onBusyChange }: {
  readOnly?: boolean; posters?: string[]; onCountsChange?: (counts: MemoryCounts) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const router = useRouter();
  const [tab, setTab] = useState<MemoryTab>("taste");
  const [selection, setSelection] = useState<Selection>();
  const [draft, setDraft] = useState("");
  const [kind, setKind] = useState<Preference["kind"]>("taste");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reload, setReload] = useState(0);
  const [preview, setPreview] = useState<CueSleepPreview>();
  const operation = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void request<Snapshot>(api, controller.signal).then(data => {
      if (!controller.signal.aborted) setSnapshot(data);
    }).catch(() => { if (!controller.signal.aborted) setError("暂时无法读取观影偏好。"); });
    return () => { controller.abort(); operation.current?.abort(); };
  }, [reload]);

  const preferences = snapshot?.preferences;
  const { taste, avoid } = preferences ? countCueMemoryPreferences(preferences) : { taste: 0, avoid: 0 };
  useEffect(() => { if (preferences) onCountsChange?.({ taste, avoid }); }, [preferences, taste, avoid, onCountsChange]);
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  useEffect(() => () => { onBusyChange?.(false); }, [onBusyChange]);

  const locked = readOnly || !!snapshot?.readOnly || !!snapshot?.demo;
  const choose = (next?: Selection) => {
    setError(""); setNotice(""); setSelection(next);
    setDraft(next && "item" in next ? next.item.text : "");
    setKind(tab === "avoid" ? "avoid" : "taste");
  };
  const refresh = () => {
    choose(); setPreview(undefined); setSnapshot(undefined); setReload(n => n + 1);
  };
  const item = selection && "item" in selection ? selection.item : undefined;
  const editing = selection?.op === "correct" || selection?.op === "save";
  const locking = selection?.op === "lock";

  async function run(work: (signal: AbortSignal) => Promise<void>, refreshOnConflict = false) {
    if (!snapshot || locked || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true); setNotice(""); setError("");
    try { await work(controller.signal); }
    catch (err) {
      if (!controller.signal.aborted) {
        setError(message(err));
        setPreview(undefined);
        if (refreshOnConflict && err instanceof PrivacyError && (err.status === 403 || err.status === 409)) {
          try {
            const fresh = await request<Snapshot>(api, controller.signal);
            if (!controller.signal.aborted) setSnapshot(fresh);
          } catch {
            // Keep the original consolidation error visible.
          }
        }
      }
    } finally {
      if (operation.current === controller) { operation.current = null; setBusy(false); }
    }
  }

  function organize(mode: "preview" | "commit" | "undo", consent?: string) {
    return run(async signal => {
      if (mode === "preview") {
        setPreview(await request<CueSleepPreview>(consolidateApi, signal, "POST", { mode, consent }));
        return;
      }
      const data = mode === "undo" ? { mode, id: snapshot?.undoId } : { mode, plan: preview?.plan };
      const result = await request<{ ok: boolean; mode: string }>(consolidateApi, signal, "POST", data);
      if (!result.ok || result.mode !== mode) throw new PrivacyError("请刷新查看最新整理结果。");
      setSnapshot(await request<Snapshot>(api, signal));
      setPreview(undefined);
      router.refresh();
      setNotice(mode === "undo" ? "已还原整理前的偏好。" : "已合并重复口味。");
    }, true);
  }

  function submit() {
    if (!selection) return;
    return run(async signal => {
      const op = selection.op;
      const change = op === "save" ? { op, kind, text: draft.trim() } :
        { op, id: item!.id, revision: item!.revision, version: item!.version,
          ...(locking ? { locked: !item!.locked } : op === "correct" ? { text: draft.trim() } : {}) };
      const result = await request<Snapshot>(api, signal, "PUT", change);
      if (!result.revision || !Array.isArray(result.preferences)) throw new PrivacyError("未能核实修改结果，请刷新后重试。");
      setSnapshot(result); setPreview(undefined); choose();
      if (op === "save") setTab(kind === "avoid" ? "avoid" : "taste");
      router.refresh();
      if (op === "forget") setNotice("已忘记这条偏好。");
      else if (locking) setNotice(item?.locked ? "已解锁。" : "已锁定。");
      else setNotice("偏好已保存。");
    });
  }

  const issue = error && <p role="alert" className="warn">{error} <Button variant="ghost" size="sm" onClick={refresh}>刷新</Button></p>;
  if (!snapshot) return issue || <p role="status">正在读取偏好…</p>;
  const items = snapshot.preferences.filter(pref => tab === "avoid" ? pref.kind === "avoid" : pref.kind !== "avoid");
  const sleep = tab === "sleep";
  const cancel = () => { if (!busy) choose(); };
  return <div className="memory-body in">
    <div className="mem-poster">
      <div><div className="mem-top"><CueFace size={25} expression="happy" /><h2>Cue 记得你</h2></div>
        <small>{taste} 条口味 · {avoid} 条雷区</small></div>
      <MemoryArt posters={posters} album />
    </div>
    <Segments<MemoryTab> label="记忆分区" value={tab} disabled={busy} onChange={next => { setTab(next); choose(); }}
      options={[["taste", <><Heart size={15} />口味</>], ["avoid", <><ShieldMinus size={15} />雷区</>],
        ["sleep", <><Moon size={15} />睡眠整理</>]]} />
    {!sleep ? <>
      <div className="mem-lines">
        {items.map(pref => <Row key={pref.id}
          graphic={<span className={pref.kind === "avoid" ? "avoid-icon" : "taste-icon"}>
            {pref.kind === "avoid" ? <ShieldMinus size={18} /> : <Heart size={18} />}
          </span>}
          name={<>{pref.topic || (pref.reminder ? "到片提醒" : kinds[pref.kind])}{pref.locked && <LockKeyhole size={12} aria-label="已锁定" />}</>}
          hint={<span className="whitespace-pre-line">{pref.text}</span>}
          onClick={locked ? undefined : () => choose({ op: pref.locked ? "lock" : pref.reminder ? "forget" : "correct", item: pref })} />)}
        {!items.length && <p className="empty-state">暂时没有这类偏好。</p>}
      </div>
      {!locked && <button type="button" className="textbtn" onClick={() => choose({ op: "save" })}>
        <Plus size={15} />添加{tab === "avoid" ? "雷区" : "口味"}
      </button>}
    </> : <div className="sleep">
      <div className="sleep-sky"><Moon size={31} /><div>
        <h3>{locked ? "由影院主机整理" : busy ? "正在整理…" : preview ? "睡眠整理预览" : "只在你想整理时开始"}</h3>
        <p>只处理已保存的口味，不读取聊天。锁定项、雷区和到片提醒保持不变。</p>
      </div></div>
      {!locked && (preview ? <div className="merge">
        {!preview.plan.groups.length && <p>没有发现可以直接合并的口味。</p>}
        {preview.plan.groups.map(group => <div key={group.before[0]!.path}>
          <small>合并前 · {group.reason === "duplicate" ? "内容重复" : "模型建议合并相近的口味"}</small>
          {group.before.map(source => <p key={source.path}>{source.text}</p>)}
          <h4><ArrowDown size={13} />合并后</h4><p>{group.after}</p>
        </div>)}
        {preview.model && <div>
          <p>可将以下 {preview.model.fragments.length} 条口味交给 {preview.model.label} 核对一次。
            最多输出 {preview.model.maxOutputTokens} 个词元，可能消耗模型额度。不会发送聊天记录。</p>
          {preview.model.fragments.map((text, i) => <p key={i}>{text}</p>)}
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void organize("preview", preview.model?.consent)}>允许模型核对这次预览</Button>
        </div>}
        <div className="actions">
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setPreview(undefined)}>保留原样</Button>
          {!!preview.plan.groups.length && <Button size="sm" disabled={busy} onClick={() => void organize("commit")}>确认合并</Button>}
        </div>
      </div> : <>
        {snapshot.undoId && <Row icon={Undo2} name="还原这次整理" hint="24 小时内可还原，再次编辑偏好后失效。"
          disabled={busy} onClick={() => void organize("undo")} />}
        <Button size="sm" disabled={busy} onClick={() => void organize("preview")}>预览整理建议</Button>
      </>)}
    </div>}
    <p className="memory-bound"><LockKeyhole size={14} />{locked ? "共享偏好由主机管理。聊天记录只留在本机。" :
      snapshot.synced ? "偏好随影院加密同步，聊天记录只留在本机。" : "尚未开启多端同步。偏好和聊天记录只留在本机。"}</p>
    {notice && <p role="status" className="accent">{notice}</p>}
    {!selection && issue}
    {selection && !locked && (editing ? <CompanionDialog title={item ? "编辑偏好" : "添加偏好"} onClose={cancel}
      footer={<>
        {item && <div className="mr-auto">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => choose({ op: "forget", item })}>忘记</Button>
          {item.kind === "taste" && <Button size="sm" variant="ghost" disabled={busy} onClick={() => choose({ op: "lock", item })}>锁定</Button>}
        </div>}
        <Button size="sm" variant="ghost" onClick={cancel} disabled={busy}>取消</Button>
        <Button size="sm" disabled={busy || !draft.trim() || draft.trim() === item?.text} onClick={() => void submit()}>保存</Button>
      </>}>
      {!item && <Segments<Preference["kind"]> label="偏好类型" value={kind} onChange={setKind} disabled={busy}
        options={[["taste", "口味"], ["avoid", "雷区"], ["profile", "称呼与习惯"]]} />}
      <label className="field memory-edit">{(item?.kind ?? kind) === "avoid" ? "尽量避开" : "希望 Cue 记得"}
        <textarea aria-label="观影偏好" rows={item?.topic ? 8 : 3} maxLength={item?.topic ? 6000 : 320}
          value={draft} disabled={busy} onChange={e => setDraft(e.target.value)} />
      </label>
      {snapshot.synced && <small className="memory-sync-note">更改会随影院加密同步到其他设备。</small>}
      {issue}
    </CompanionDialog> : <Confirm title={locking ? item?.locked ? "解锁这条偏好？" : "锁定这条偏好？" : "忘记这条偏好？"}
      body={(locking ? item?.locked ? "解锁后可再次修改或忘记这条偏好。" : "锁定后，Cue 和睡眠整理都无法改写或合并它。" :
        "以后推荐时将不再参考这条偏好。原来的聊天记录仍会保留。") +
        (snapshot.synced ? " 更改会随影院加密同步到其他设备。" : "")}
      yes={locking ? item?.locked ? "解锁" : "锁定" : "忘记"} onClose={cancel} busy={busy} onConfirm={() => void submit()}>
      <p>{item?.text}</p>{issue}
    </Confirm>)}
  </div>;
}
