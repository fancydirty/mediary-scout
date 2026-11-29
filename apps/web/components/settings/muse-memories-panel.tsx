"use client";

import { useCallback, useEffect, useState } from "react";
import { LoaderCircle, Sparkles, Trash2 } from "lucide-react";

interface UserMemoryDto {
  id: string;
  key: string;
  content: string;
  updatedAt: string;
}

function labelForMemoryKey(key: string): string {
  const prefix = key.split(":")[0]?.toLowerCase() ?? "";
  if (prefix === "taste" || prefix === "genre") return "口味";
  if (prefix === "language" || prefix === "sub" || prefix === "audio") return "语言";
  if (prefix === "avoid" || prefix === "dislike") return "避雷";
  if (prefix === "device" || prefix === "player") return "设备";
  return "偏好";
}

export function MuseMemoriesPanel() {
  const [memories, setMemories] = useState<UserMemoryDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/muse/memories", { cache: "no-store" });
      if (!res.ok) throw new Error("load failed");
      const data = (await res.json()) as { memories?: UserMemoryDto[] };
      setMemories(data.memories ?? []);
    } catch {
      setError("暂时无法读取影伴记忆");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleDelete = async (key: string) => {
    setBusyKey(key);
    setError(null);
    try {
      const res = await fetch(`/api/muse/memories?key=${encodeURIComponent(key)}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("delete failed");
      setMemories((prev) => prev.filter((item) => item.key !== key));
    } catch {
      setError("删除失败，请稍后重试");
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section className="panel" style={{ marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Sparkles size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            影伴口味记忆
          </h2>
          <p className="panel-note">
            你在和影伴聊天时表达过的长期偏好（题材、语言、避雷方向）会记录在这里，随时可删除。
          </p>
        </div>
        <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">{memories.length} 条</span>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 py-3 text-xs text-[var(--m2-ink-3)]">
          <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
          正在读取影伴记忆…
        </div>
      ) : error ? (
        <p className="text-xs text-[var(--m2-danger)]">{error}</p>
      ) : memories.length === 0 ? (
        <p className="text-xs text-[var(--m2-ink-3)]">
          还没有保存任何口味记忆。和影伴聊聊你喜欢或不想看的片子类型，它会自动帮你记住。
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {memories.map((item) => (
            <li
              key={item.id}
              className="flex items-start justify-between gap-3 rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3.5 py-2.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-[var(--m2-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--m2-accent-text)]">
                    {labelForMemoryKey(item.key)}
                  </span>
                  <span className="text-[11px] text-[var(--m2-ink-3)]">
                    {item.updatedAt.slice(0, 10)}
                  </span>
                </div>
                <p className="mt-1.5 text-sm leading-relaxed text-[var(--m2-ink)]">
                  {item.content}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleDelete(item.key)}
                disabled={busyKey === item.key}
                className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] transition hover:bg-[var(--m2-danger-soft)] hover:text-[var(--m2-danger)] disabled:opacity-50"
                aria-label={`删除记忆 ${item.content}`}
                title="删除这条记忆"
              >
                {busyKey === item.key ? (
                  <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Trash2 size={14} aria-hidden="true" />
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
