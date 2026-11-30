import Link from "next/link";
import { AlertTriangle, CircleAlert, Rocket } from "lucide-react";
import type { SettingsAttentionItem, AttentionKind } from "../lib/settings-attention";
import { DismissAttentionButton } from "./dismiss-attention-button";
import { Button } from "./ui/button";

/**
 * Settings-page Action Inbox. Empty => render nothing (quiet is a feature).
 *
 * 视觉契约：卡片永远是标准面板底色；严重级别只通过左侧 3px 信号条 +
 * 条目图标色表达（info=绿/warning=琥珀/blocker=红）。「有新版本」是
 * 信息级（info）——它是新闻，不是警告。
 */
const KIND_ICON: Record<AttentionKind, typeof Rocket> = {
  update_available: Rocket,
  frozen_drive: AlertTriangle,
  missing_llm: CircleAlert,
  search_source_unreachable: CircleAlert,
};

const KIND_STYLE: Record<AttentionKind, { bar: string; icon: string }> = {
  update_available: {
    bar: "border-l-[var(--m2-accent)]",
    icon: "text-[var(--m2-accent-text)]",
  },
  frozen_drive: {
    bar: "border-l-[var(--m2-danger)]",
    icon: "text-[var(--m2-danger)]",
  },
  missing_llm: {
    bar: "border-l-[var(--m2-warn)]",
    icon: "text-[var(--m2-warn)]",
  },
  search_source_unreachable: {
    bar: "border-l-[var(--m2-warn)]",
    icon: "text-[var(--m2-warn)]",
  },
};

export function SettingsActionInbox({ items }: { items: SettingsAttentionItem[] }) {
  if (items.length === 0) return null;

  return (
    <section
      className="m2-card mb-8"
      aria-labelledby="settings-attention-title"
    >
      <div
        className="mb-4 flex flex-wrap items-baseline justify-between gap-2"
        id="settings-attention-title"
      >
        <strong className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--m2-ink)]">
          需要处理（{items.length}）
        </strong>
        <span className="text-xs text-[var(--m2-ink-3)]">点开即视为已读，条目可单独删除</span>
      </div>
      <div className="flex flex-col gap-2.5">
        {items.map((item) => {
          const Icon = KIND_ICON[item.kind];
          const tone = KIND_STYLE[item.kind];
          return (
            <div
              key={item.id}
              className={`flex flex-col gap-3 rounded-2xl border border-[var(--m2-rule-subtle)] border-l-[3px] bg-[var(--m2-paper-2)] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between ${tone.bar}`}
            >
              <div className="flex min-w-0 items-start gap-3">
                <Icon className={`mt-0.5 shrink-0 ${tone.icon}`} size={16} aria-hidden />
                <div className="min-w-0">
                  <div className="text-sm font-medium text-[var(--m2-ink)]">{item.title}</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-[var(--m2-ink-2)]">
                    {item.body}
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 items-center justify-end gap-2 [&_button[data-dismiss-id]]:inline-flex [&_button[data-dismiss-id]]:h-9 [&_button[data-dismiss-id]]:w-9 [&_button[data-dismiss-id]]:cursor-pointer [&_button[data-dismiss-id]]:items-center [&_button[data-dismiss-id]]:justify-center [&_button[data-dismiss-id]]:rounded-full [&_button[data-dismiss-id]]:border [&_button[data-dismiss-id]]:border-transparent [&_button[data-dismiss-id]]:bg-transparent [&_button[data-dismiss-id]]:text-xs [&_button[data-dismiss-id]]:text-[var(--m2-ink-3)] [&_button[data-dismiss-id]]:transition-colors [&_button[data-dismiss-id]]:hover:bg-[var(--m2-ghost-bg)] [&_button[data-dismiss-id]]:hover:text-[var(--m2-ink)] [&_button[data-dismiss-id]]:disabled:opacity-50">
                <Button asChild variant="primary" size="sm">
                  <Link href={item.href}>{item.actionLabel}</Link>
                </Button>
                <DismissAttentionButton id={item.id} />
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
