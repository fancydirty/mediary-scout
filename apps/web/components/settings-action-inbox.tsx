import Link from "next/link";
import { AlertTriangle, CircleAlert, Rocket } from "lucide-react";
import type { SettingsAttentionItem, AttentionKind } from "../lib/settings-attention";
import { DismissAttentionButton } from "./dismiss-attention-button";
import { Button } from "./ui/button";

/**
 * Settings-page Action Inbox. Empty => render nothing (quiet is a feature).
 *
 * 视觉契约：单层安静面板表面（rounded-[14px] bg-[var(--m2-paper-1)] + 细分割线），
 * 零左侧粗色竖条、零框套框；严重级别仅通过语义小图标与轻底色圆章表达
 * （info=翡翠绿 / warning=琥珀 / blocker=红）。「有新版本」是信息级（info）。
 */
const KIND_ICON: Record<AttentionKind, typeof Rocket> = {
  update_available: Rocket,
  frozen_drive: AlertTriangle,
  missing_llm: CircleAlert,
  search_source_unreachable: CircleAlert,
};

const KIND_STYLE: Record<AttentionKind, { badge: string; icon: string }> = {
  update_available: {
    badge: "bg-[var(--m2-accent-soft)]",
    icon: "text-[var(--m2-accent-text)]",
  },
  frozen_drive: {
    badge: "bg-[var(--m2-danger-soft)]",
    icon: "text-[var(--m2-danger)]",
  },
  missing_llm: {
    badge: "bg-[var(--m2-warn-soft)]",
    icon: "text-[var(--m2-warn)]",
  },
  search_source_unreachable: {
    badge: "bg-[var(--m2-warn-soft)]",
    icon: "text-[var(--m2-warn)]",
  },
};

export function SettingsActionInbox({ items }: { items: SettingsAttentionItem[] }) {
  if (items.length === 0) return null;

  return (
    <section
      className="mb-8 overflow-hidden rounded-[14px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]"
      aria-labelledby="settings-attention-title"
    >
      <div
        className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--m2-rule-subtle)] px-5 py-3.5"
        id="settings-attention-title"
      >
        <strong className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--m2-ink)]">
          需要处理（{items.length}）
        </strong>
        <span className="text-xs text-[var(--m2-ink-3)]">点开即视为已读，条目可单独删除</span>
      </div>
      <div className="divide-y divide-[var(--m2-rule-subtle)]">
        {items.map((item) => {
          const Icon = KIND_ICON[item.kind];
          const tone = KIND_STYLE[item.kind];
          return (
            <div
              key={item.id}
              className="flex flex-col gap-3 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 items-start gap-3">
                <span
                  className={`mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${tone.badge}`}
                  aria-hidden
                >
                  <Icon className={tone.icon} size={14} aria-hidden />
                </span>
                <div className="min-w-0">
                  <div className="text-sm font-medium text-[var(--m2-ink)]">{item.title}</div>
                  <div className="mt-0.5 text-xs leading-relaxed text-[var(--m2-ink-2)]">
                    {item.body}
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 items-center justify-end gap-2 [&_button[data-dismiss-id]]:inline-flex [&_button[data-dismiss-id]]:h-8 [&_button[data-dismiss-id]]:w-8 [&_button[data-dismiss-id]]:cursor-pointer [&_button[data-dismiss-id]]:items-center [&_button[data-dismiss-id]]:justify-center [&_button[data-dismiss-id]]:rounded-full [&_button[data-dismiss-id]]:border [&_button[data-dismiss-id]]:border-transparent [&_button[data-dismiss-id]]:bg-transparent [&_button[data-dismiss-id]]:text-xs [&_button[data-dismiss-id]]:text-[var(--m2-ink-3)] [&_button[data-dismiss-id]]:transition-colors [&_button[data-dismiss-id]]:hover:bg-[var(--m2-ghost-bg)] [&_button[data-dismiss-id]]:hover:text-[var(--m2-ink)] [&_button[data-dismiss-id]]:disabled:opacity-50">
                <Button asChild variant="secondary" size="sm" className="h-8 px-3.5">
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
