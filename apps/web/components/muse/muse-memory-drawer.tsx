"use client";

import { useState } from "react";
import { Brain, Check, Pencil, Plus, Trash2, X } from "lucide-react";
import type { UserMemoryRecord } from "@media-track/workflow";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";

const CATEGORY_OPTIONS = [
  { prefix: "taste", label: "口味偏好" },
  { prefix: "avoid", label: "明确避雷" },
  { prefix: "language", label: "语言字幕" },
  { prefix: "device", label: "播放设备" },
] as const;

function categoryLabelFromKey(key: string): string {
  const prefix = key.split(":")[0]?.toLowerCase() ?? "";
  if (prefix === "taste") return "口味";
  if (prefix === "avoid") return "避雷";
  if (prefix === "language") return "语言字幕";
  if (prefix === "device") return "设备";
  return "偏好";
}

export function MuseMemoryDrawer({
  open,
  onOpenChange,
  memories,
  isDemo,
  onMemoriesChange,
  onToast,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  memories: UserMemoryRecord[];
  isDemo: boolean;
  onMemoriesChange: (next: UserMemoryRecord[]) => void;
  onToast: (msg: string) => void;
}) {
  const [category, setCategory] = useState<(typeof CATEGORY_OPTIONS)[number]["prefix"]>("taste");
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState("");

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = content.trim();
    if (clean.length < 2 || busy) return;
    if (isDemo) {
      const fake: UserMemoryRecord = {
        id: `demo_mem_${Date.now()}`,
        accountId: "demo",
        key: `${category}:custom_${Date.now().toString(36).slice(-4)}`,
        content: clean,
        updatedAt: new Date().toISOString(),
      };
      onMemoriesChange([fake, ...memories]);
      setContent("");
      onToast("演示模式已临时记录该偏好");
      return;
    }

    setBusy(true);
    try {
      const key = `${category}:user_${Date.now().toString(36).slice(-5)}`;
      const res = await fetch("/api/muse/memories", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, content: clean }),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; memory?: UserMemoryRecord; error?: string };
      if (!res.ok || !json.memory) {
        onToast(json.error ?? "保存偏好失败");
        return;
      }
      onMemoriesChange([json.memory, ...memories.filter((m) => m.key !== json.memory!.key)]);
      setContent("");
      onToast("已记住这条观影偏好");
    } catch {
      onToast("保存偏好失败，请检查网络连接");
    } finally {
      setBusy(false);
    }
  };

  const handleSaveEdit = async (key: string) => {
    const clean = editingContent.trim();
    if (clean.length < 2 || busy) return;
    if (isDemo) {
      onMemoriesChange(
        memories.map((m) =>
          m.key === key ? { ...m, content: clean, updatedAt: new Date().toISOString() } : m,
        ),
      );
      setEditingKey(null);
      setEditingContent("");
      onToast("演示模式已临时修改该偏好");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/muse/memories", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, content: clean }),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; memory?: UserMemoryRecord; error?: string };
      if (!res.ok || !json.memory) {
        onToast(json.error ?? "修改偏好失败");
        return;
      }
      onMemoriesChange(memories.map((m) => (m.key === key ? json.memory! : m)));
      setEditingKey(null);
      setEditingContent("");
      onToast("已修改这条观影偏好");
    } catch {
      onToast("修改偏好失败，请检查网络连接");
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (key: string) => {
    if (busy) return;
    if (isDemo) {
      onMemoriesChange(memories.filter((m) => m.key !== key));
      if (editingKey === key) setEditingKey(null);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/muse/memories?key=${encodeURIComponent(key)}`, { method: "DELETE" });
      if (!res.ok) {
        onToast("删除失败，请稍后重试");
        return;
      }
      onMemoriesChange(memories.filter((m) => m.key !== key));
      if (editingKey === key) setEditingKey(null);
      onToast("已忘掉这条偏好");
    } catch {
      onToast("删除失败，请检查网络连接");
    } finally {
      setBusy(false);
    }
  };

  const handleResetAll = async () => {
    if (isDemo) {
      onMemoriesChange([]);
      setConfirmReset(false);
      setEditingKey(null);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/muse/memories?all=true", { method: "DELETE" });
      if (!res.ok) {
        onToast("重置失败，请稍后重试");
        return;
      }
      onMemoriesChange([]);
      setConfirmReset(false);
      setEditingKey(null);
      onToast("已重置全部观影偏好（对话记录与空间均保持不变）");
    } catch {
      onToast("重置失败，请检查网络连接");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(560px,calc(100vw-24px))] p-0">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--m2-rule-subtle)] px-6 py-4">
          <div className="flex items-center gap-2.5">
            <Brain size={16} className="text-[var(--m2-accent-text)]" aria-hidden="true" />
            <div>
              <DialogTitle className="text-base font-semibold text-[var(--m2-ink)]">
                影伴记住的观影偏好
              </DialogTitle>
              <DialogDescription className="text-xs text-[var(--m2-ink-3)]">
                每一条记忆都对你透明可见，随时可补充、修改或删掉。
              </DialogDescription>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭偏好抽屉"
            onClick={() => onOpenChange(false)}
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
          >
            <X size={15} />
          </button>
        </div>

        <div className="max-h-[60dvh] overflow-y-auto px-6 py-4">
          {/* Quick manual add */}
          <form onSubmit={(e) => void handleAdd(e)} className="mb-4 flex flex-col gap-2 rounded-[14px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] p-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {CATEGORY_OPTIONS.map((opt) => (
                <button
                  key={opt.prefix}
                  type="button"
                  onClick={() => setCategory(opt.prefix)}
                  className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    category === opt.prefix
                      ? "bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                      : "bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={content}
                onChange={(e) => setContent(e.target.value)}
                maxLength={200}
                placeholder="例如：绝不看恐怖片 / 偏好日语原声中字 / 客厅用 Apple TV 4K"
                className="h-9 flex-1 rounded-[10px] border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-3 text-xs text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)] focus:border-[var(--m2-rule-strong)] focus:outline-none"
              />
              <Button type="submit" variant="primary" size="sm" disabled={busy || content.trim().length < 2}>
                <Plus size={13} aria-hidden="true" />
                记住
              </Button>
            </div>
          </form>

          {memories.length === 0 ? (
            <div className="rounded-[14px] border border-dashed border-[var(--m2-rule)] px-4 py-8 text-center text-xs text-[var(--m2-ink-3)]">
              还没有记录个人观影偏好。平时聊天里提到你的口味或避雷，影伴会自动帮你记下，也可以在上方直接添加。
            </div>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {memories.map((mem) => {
                const isEditing = editingKey === mem.key;
                return (
                  <li
                    key={mem.key}
                    className="flex items-start justify-between gap-3 rounded-[12px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)]/60 px-3.5 py-2.5 text-xs"
                  >
                    {isEditing ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleSaveEdit(mem.key);
                        }}
                        className="flex flex-1 items-center gap-2"
                      >
                        <span className="shrink-0 rounded-full bg-[var(--m2-paper-3)] px-2 py-0.5 text-[10px] font-medium text-[var(--m2-ink-2)]">
                          {categoryLabelFromKey(mem.key)}
                        </span>
                        <input
                          type="text"
                          value={editingContent}
                          onChange={(e) => setEditingContent(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              setEditingKey(null);
                              setEditingContent("");
                            }
                          }}
                          maxLength={200}
                          autoFocus
                          aria-label="编辑观影偏好内容"
                          className="h-7 flex-1 rounded-[8px] border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-1)] px-2.5 text-xs text-[var(--m2-ink)] focus:outline-none"
                        />
                        <button
                          type="submit"
                          disabled={busy || editingContent.trim().length < 2}
                          aria-label="保存修改"
                          className="cursor-pointer rounded-[6px] p-1 text-[var(--m2-accent-text)] hover:bg-[var(--m2-paper-3)] disabled:opacity-40"
                        >
                          <Check size={13} />
                        </button>
                        <button
                          type="button"
                          aria-label="取消修改"
                          onClick={() => {
                            setEditingKey(null);
                            setEditingContent("");
                          }}
                          className="cursor-pointer rounded-[6px] p-1 text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
                        >
                          <X size={13} />
                        </button>
                      </form>
                    ) : (
                      <>
                        <div className="min-w-0 flex-1">
                          <span className="mr-2 inline-block rounded-full bg-[var(--m2-paper-3)] px-2 py-0.5 text-[10px] font-medium text-[var(--m2-ink-2)]">
                            {categoryLabelFromKey(mem.key)}
                          </span>
                          <span className="leading-relaxed text-[var(--m2-ink)]">{mem.content}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            aria-label={`编辑偏好：${mem.content}`}
                            onClick={() => {
                              setEditingKey(mem.key);
                              setEditingContent(mem.content);
                            }}
                            className="mt-0.5 cursor-pointer rounded-[6px] p-1 text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
                          >
                            <Pencil size={12} />
                          </button>
                          <button
                            type="button"
                            aria-label={`删除偏好：${mem.content}`}
                            onClick={() => void handleDelete(mem.key)}
                            className="mt-0.5 cursor-pointer rounded-[6px] p-1 text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-danger)]"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-6 py-3.5 text-xs">
          <span className="text-[var(--m2-ink-3)]">仅管理观影偏好，不会删除对话记录与空间。</span>
          {memories.length > 0 ? (
            confirmReset ? (
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={() => setConfirmReset(false)}>
                  取消
                </Button>
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => void handleResetAll()}>
                  确认全部清空
                </Button>
              </div>
            ) : (
              <Button variant="ghost" size="sm" onClick={() => setConfirmReset(true)}>
                重置全部偏好
              </Button>
            )
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
