"use client";

/* Hallmark · component: agent-memory (work notes + settings numbers) · genre: modern-minimal
 * theme: project (Mediary 2.0 OKLCH) · states: collapsed · expanded (first 5) · show-more
 * · row hover · delete :focus-visible · pending · deleted + undo · error · empty (hidden) */

import { useEffect, useId, useRef, useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { ChevronRight, X } from "lucide-react";
import { deleteAgentMemoryAction, setAgentMemoryEnabledAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { relativeDayLabel } from "../lib/relative-day";
import type { MemoryItem, MemoryStats } from "../lib/agent-memory-server";
import { restoreNote, visibleAfterRefresh } from "../lib/memory-notes-state";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";

type Address = { scope: "global" } | { scope: "title"; mediaType: "movie" | "tv"; tmdbId: number };

/** Rows shown before「再显示 N 条」. A work holds at most 20 notes, so the list never grows past one screen. */
const FIRST_ROWS = 5;
const UNDO_MS = 6000;

const VERDICT_LABEL = { works: "管用", avoid: "别再用" } as const;

/**
 * One work's notes (detail page), or the shared general notes (settings page).
 * Delete is the only action: the system writes the notes and the user never has to;
 * a wrong one is deleted in one click. The delete is DEFERRED: the row disappears at
 * once and the server call happens after UNDO_MS unless the user hits 撤销 (so undo
 * needs no restore path that would let the client write note content). Leaving the
 * page flushes a pending delete immediately.
 */
export function AgentMemoryNotes(props: NotesProps) {
  // One instance per work: the App Router reuses components across pages, and
  // no list/pending-delete state may carry from one work to the next. The old
  // instance's unmount flushes its waiting delete against its own work.
  return <NotesForOneWork key={JSON.stringify(props.address)} {...props} />;
}

interface NotesProps {
  address: Address;
  items: MemoryItem[];
  /** The collapsed line, e.g. 「查看通用经验（{n} 条）」. */
  summaryLabel: string;
  /** Server "now" so relative days match between server and client render. */
  now: string;
}

function NotesForOneWork({
  address,
  items: initialItems,
  summaryLabel,
  now,
}: NotesProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [items, setItems] = useState(initialItems);
  const [showAll, setShowAll] = useState(false);
  const [removed, setRemoved] = useState<{ item: MemoryItem; index: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The address is snapshotted per delete: the App Router can reuse this component
  // across pages, and a waiting delete must never land on the next work.
  const pending = useRef<{ name: string; address: Address; timer: ReturnType<typeof setTimeout> } | null>(null);
  // Every note the user deleted whose server delete has not resolved yet — waiting out
  // the undo window OR in flight. Fresh server props may still contain those rows.
  // Hide them until deletion settles, or 撤销 could insert a duplicate.
  const deleting = useRef(new Set<string>());
  useEffect(() => {
    setItems(visibleAfterRefresh(initialItems, deleting.current));
  }, [initialItems]);
  const commit = (target: Address, name: string, item: MemoryItem, index: number) => {
    pending.current = null;
    startTransition(async () => {
      const r = await runAction(() => deleteAgentMemoryAction(target, name), (msg) => setError(msg));
      // Resolved either way: from now on the server's answer is the truth.
      deleting.current.delete(name);
      const failed = !r.ok ? true : !r.value.success;
      if (failed) {
        // Put it back where it was: the note still exists.
        if (r.ok) setError(r.value.message ?? "删除没成功，再试一次");
        setItems((prev) => restoreNote(prev, item, index));
      }
      setRemoved((cur) => (cur?.item.name === name ? null : cur));
      router.refresh();
    });
  };

  // Leaving the page (or this instance unmounting) must not drop a delete the user
  // asked for; it is sent right away, against the work it was made on.
  useEffect(() => {
    const flush = () => {
      const p = pending.current;
      if (!p) return;
      clearTimeout(p.timer);
      pending.current = null;
      void deleteAgentMemoryAction(p.address, p.name)
        .catch(() => undefined)
        .finally(() => deleting.current.delete(p.name));
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);

  if (items.length === 0 && !removed) return null;

  const latest = items[0]?.updatedAt ?? removed?.item.updatedAt ?? now;
  const visible = showAll ? items : items.slice(0, FIRST_ROWS);
  const hidden = items.length - visible.length;

  const handleDelete = (item: MemoryItem) => {
    setError(null);
    // One undo at a time: a second delete commits the first right away.
    if (pending.current && removed) {
      clearTimeout(pending.current.timer);
      commit(pending.current.address, pending.current.name, removed.item, removed.index);
    }
    const index = items.findIndex((i) => i.name === item.name);
    deleting.current.add(item.name);
    setItems((prev) => prev.filter((i) => i.name !== item.name));
    setRemoved({ item, index });
    const target = address;
    pending.current = { name: item.name, address: target, timer: setTimeout(() => commit(target, item.name, item, index), UNDO_MS) };
  };

  const handleUndo = () => {
    if (!removed || !pending.current) return;
    clearTimeout(pending.current.timer);
    pending.current = null;
    const { item, index } = removed;
    deleting.current.delete(item.name);
    setItems((prev) => restoreNote(prev, item, index));
    setRemoved(null);
  };

  // General notes already sit inside the settings disclosure. A work's notes stand alone.
  const standalone = address.scope === "title";
  const Panel = standalone ? "details" : "section";
  const Heading = standalone ? "summary" : "h4";
  return (
    <Panel className="group mt-3.5 overflow-hidden rounded-2xl bg-[var(--m2-paper-2)]">
      <Heading className={`flex list-none items-center gap-2 px-4 py-3 text-xs font-medium text-ink-2 ${standalone ? "cursor-pointer transition-colors hover:text-ink [&::-webkit-details-marker]:hidden" : ""}`}>
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--m2-accent)]" aria-hidden />
        <span className="min-w-0 flex-1">
          {summaryLabel.replace("{n}", String(items.length))} · 最近 {relativeDayLabel(latest, now)}
        </span>
        {standalone && <ChevronRight
          size={14}
          aria-hidden
          className="shrink-0 text-[var(--m2-ink-3)] transition-transform duration-150 group-open:rotate-90"
        />}
      </Heading>
      <div className="border-t border-[var(--m2-rule-subtle)]">
        <ul className="m-0 divide-y divide-[var(--m2-rule-subtle)] list-none p-0">
          {visible.map((item) => (
            <li
              key={item.name}
              className="flex items-start justify-between gap-3 px-4 py-3 transition-colors hover:bg-[var(--m2-paper-3)]/40"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <p className="m-0 flex flex-wrap items-center gap-2 text-xs leading-relaxed text-[var(--m2-ink)]">
                  {item.verdict ? (
                    <span
                      className={
                        item.verdict === "works"
                          ? "m2-badge m2-badge-ok px-2 py-0.5 text-[11px]"
                          : "m2-badge m2-badge-warn px-2 py-0.5 text-[11px]"
                      }
                    >
                      {VERDICT_LABEL[item.verdict]}
                    </span>
                  ) : null}
                  <span className="break-words">{item.text}</span>
                </p>
                <div className="text-[11px] text-[var(--m2-ink-3)]">
                  {item.driveLabel ? `${item.driveLabel} · ` : ""}
                  {relativeDayLabel(item.updatedAt, now)}
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="shrink-0 text-[var(--m2-ink-3)] hover:bg-[var(--m2-danger-soft)] hover:text-[var(--m2-danger)]"
                onClick={() => handleDelete(item)}
                disabled={isPending}
                aria-label={`删除这条笔记：${item.text}`}
                title="删除"
              >
                <X size={15} aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
        {hidden > 0 ? (
          <div className="border-t border-[var(--m2-rule-subtle)] px-4 py-2.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 px-3 text-xs"
              onClick={() => setShowAll(true)}
            >
              再显示 {hidden} 条
            </Button>
          </div>
        ) : null}
        {removed ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-4 py-2.5 text-xs text-[var(--m2-ink-2)]"
            role="status"
          >
            <span>已删除，后续找片不会再参考这条</span>
            <Button type="button" variant="secondary" size="sm" className="h-8 px-3 text-xs" onClick={handleUndo} disabled={isPending}>
              撤销
            </Button>
          </div>
        ) : null}
        {error ? (
          <p className="m-0 border-t border-[var(--m2-rule-subtle)] px-4 py-2.5 text-xs text-[var(--m2-danger)]" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}

/** Settings → AI 模型配置: the numbers and the on/off switch. No note is listed here. */
export function AgentMemoryStats({
  stats,
  enabled: initialEnabled,
  now,
}: {
  stats: MemoryStats;
  enabled: boolean;
  now: string;
}) {
  const router = useRouter();
  const switchId = useId();
  const [isPending, startTransition] = useTransition();
  const [enabled, setEnabled] = useState(initialEnabled);
  useEffect(() => setEnabled(initialEnabled), [initialEnabled]);
  const [error, setError] = useState<string | null>(null);

  const handleToggle = (next: boolean) => {
    setError(null);
    startTransition(async () => {
      const r = await runAction(() => setAgentMemoryEnabledAction(next), (msg) => setError(msg));
      if (!r.ok) return;
      if (r.value.success) {
        setEnabled(next);
        router.refresh();
      } else {
        setError(r.value.message ?? "保存没成功");
      }
    });
  };

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="rounded-2xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-4 py-3">
          <div className="m2-tabular text-2xl font-semibold tracking-tight text-[var(--m2-ink)]">
            {stats.titleEntries}
          </div>
          <div className="mt-0.5 text-xs text-[var(--m2-ink-2)]">
            条作品笔记{stats.titleWorks > 0 ? ` · 覆盖 ${stats.titleWorks} 部` : ""}
          </div>
        </div>
        <div className="rounded-2xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-4 py-3">
          <div className="m2-tabular text-2xl font-semibold tracking-tight text-[var(--m2-ink)]">
            {stats.globalEntries}
          </div>
          <div className="mt-0.5 text-xs text-[var(--m2-ink-2)]">条通用经验</div>
        </div>
      </div>

      {stats.latest ? (
        <p className="m-0 text-xs leading-relaxed text-[var(--m2-ink-2)]">
          近 7 天新增 <strong className="m2-tabular font-semibold text-[var(--m2-ink)]">+{stats.recentAdded}</strong> ·
          最近一次 {relativeDayLabel(stats.latest.updatedAt, now)}
          {stats.latest.scope === "global"
            ? " · 通用经验"
            : stats.latest.workTitle
              ? ` · 《${stats.latest.workTitle}》`
              : ""}
        </p>
      ) : (
        <p className="m-0 text-xs leading-relaxed text-[var(--m2-ink-3)]">
          还没有笔记。自动找片或补缺集后，值得参考的经验会记录在这里。
        </p>
      )}

      <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3.5 py-2.5">
        <label htmlFor={switchId} className="cursor-pointer text-[13px] font-medium text-[var(--m2-ink)]">
          启用找片经验记忆
        </label>
        <Switch
          id={switchId}
          checked={enabled}
          onCheckedChange={handleToggle}
          disabled={isPending}
          aria-label="启用找片经验记忆"
        />
      </div>

      {error ? (
        <p className="m-0 text-xs text-[var(--m2-danger)]" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
