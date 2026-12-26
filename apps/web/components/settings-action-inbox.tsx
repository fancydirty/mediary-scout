"use client";

import { use } from "react";
import { AlertTriangle, CircleAlert, Rocket } from "lucide-react";
import type { SettingsAttentionItem } from "../lib/settings-attention";
import type { SettingsTabId } from "../lib/settings-tabs-model";
import { DismissAttentionButton } from "./dismiss-attention-button";

export function sectionReminders(
  items: SettingsAttentionItem[],
  tab: SettingsTabId,
  viewer: boolean,
  syncAvailable = true,
) {
  return [...new Map(items.filter(({ kind }) => {
    if (kind === "update_available") return tab === "update";
    if (kind === "frozen_drive") return tab === (viewer ? (syncAvailable ? "sync" : "playback") : "drives");
    if (viewer) return false;
    return tab === (kind === "missing_llm" ? "cue" : "drives");
  }).map(item => [item.id, item])).values()];
}

// Badges and the active section share one streamed server read. A late
// reminder never creates an otherwise unavailable tab.
export function SectionAttention({ pending, tab, viewer, syncAvailable = true, badge = false }: {
  pending: Promise<SettingsAttentionItem[]>; tab: SettingsTabId; viewer: boolean; syncAvailable?: boolean; badge?: boolean;
}) {
  const items = sectionReminders(use(pending), tab, viewer, syncAvailable);
  if (!items.length) return null;
  return badge
    ? <span className="m2-attention-count" aria-label={items.length + " 项需要处理"}>{items.length}</span>
    : <SettingsActionInbox items={items} viewer={viewer} syncAvailable={syncAvailable} />;
}

const ATTENTION_ICONS: Record<SettingsAttentionItem["kind"], typeof Rocket> = {
  update_available: Rocket,
  frozen_drive: AlertTriangle,
  missing_llm: CircleAlert,
  search_source_unreachable: CircleAlert,
};

export function SettingsActionInbox({ items, viewer = false, syncAvailable = true }: {
  items: SettingsAttentionItem[]; viewer?: boolean; syncAvailable?: boolean;
}) {
  if (!items.length) return null;
  return <section className="m2-section-attention" aria-label="需要处理">
    {items.map(item => {
      const Icon = ATTENTION_ICONS[item.kind];
      const missingSyncTarget = viewer && !syncAvailable && item.kind === "frozen_drive";
      return <div key={item.id} data-severity={item.severity}>
        <Icon size={17} aria-hidden />
        <div>
          <strong>{item.title}</strong>
          <small>{missingSyncTarget ? "请联系影院持有人重新登录后在「多端同步」恢复该网盘。" : item.body}</small>
        </div>
        {!missingSyncTarget && <a href={item.href} id={"attention-" + item.id}>{item.actionLabel}</a>}
        <DismissAttentionButton id={item.id} />
      </div>;
    })}
  </section>;
}
