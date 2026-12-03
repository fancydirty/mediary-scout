"use client";

import { useMemo, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { HardDrive } from "lucide-react";
import type { DetailView, EpisodeDriveBadge } from "../../lib/library-catalog";
import { Button } from "../ui/button";
import { formatBytesHuman } from "./playback-target";

interface AggregatedSourceEntry {
  storageId: string;
  brandTitle: string;
  accountNote: string | null;
  qualities: string[];
  totalSizeBytes: number;
  episodeCount: number;
  missingCount: number;
}

function aggregateSources(view: DetailView): AggregatedSourceEntry[] {
  const map = new Map<
    string,
    {
      storageId: string;
      brandTitle: string;
      accountNote: string | null;
      qualities: Set<string>;
      totalSizeBytes: number;
      episodeCount: number;
      missingCount: number;
    }
  >();

  const recordBadge = (badge: EpisodeDriveBadge) => {
    const brand = badge.brandLabel?.trim() || badge.label.trim() || "云盘";
    const note =
      badge.brandLabel && badge.label && badge.label.trim() !== badge.brandLabel.trim()
        ? badge.label.trim()
        : null;
    let item = map.get(badge.storageId);
    if (!item) {
      item = {
        storageId: badge.storageId,
        brandTitle: brand,
        accountNote: note,
        qualities: new Set<string>(),
        totalSizeBytes: 0,
        episodeCount: 0,
        missingCount: 0,
      };
      map.set(badge.storageId, item);
    }
    if (badge.quality) item.qualities.add(badge.quality);
    if (typeof badge.sizeBytes === "number" && badge.sizeBytes > 0) {
      item.totalSizeBytes += badge.sizeBytes;
    }
    if (badge.fileStatus === "missing_on_drive") {
      item.missingCount += 1;
    } else {
      item.episodeCount += 1;
    }
  };

  if (view.kind === "movie") {
    for (const badge of view.driveBadges ?? []) {
      recordBadge(badge);
    }
  } else {
    for (const season of view.seasons) {
      for (const ep of season.episodes) {
        for (const badge of ep.driveBadges ?? []) {
          recordBadge(badge);
        }
      }
    }
  }

  return [...map.values()].map((entry) => ({
    storageId: entry.storageId,
    brandTitle: entry.brandTitle,
    accountNote: entry.accountNote,
    qualities: [...entry.qualities],
    totalSizeBytes: entry.totalSizeBytes,
    episodeCount: entry.episodeCount,
    missingCount: entry.missingCount,
  }));
}

export function SourceDetailsPopover({ view }: { view: DetailView }) {
  const [open, setOpen] = useState(false);
  const sources = useMemo(() => aggregateSources(view), [view]);

  if (sources.length === 0) {
    return null;
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button variant="ghost" size="md" className="w-full justify-center sm:w-auto">
          <HardDrive size={14} className="shrink-0" aria-hidden="true" />
          <span>片源详情</span>
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="bottom"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className="z-[580] w-[min(320px,calc(100vw-24px))] rounded-[16px] border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-2)] p-3.5 text-[var(--m2-ink)] shadow-[var(--m2-shadow-overlay)]"
        >
          <div className="mb-2.5 text-xs font-semibold text-[var(--m2-ink-2)]">片源与存储位置</div>
          <div className="divide-y divide-[var(--m2-rule-subtle)]">
            {sources.map((src) => {
              const sizeLabel = formatBytesHuman(src.totalSizeBytes);
              const qualityLabel = src.qualities.join(" / ");
              const countLabel =
                view.kind === "movie"
                  ? src.episodeCount > 0
                    ? "正片在库"
                    : null
                  : src.episodeCount > 0
                    ? `已存 ${src.episodeCount} 集`
                    : null;
              const specs = [countLabel, qualityLabel || null, sizeLabel].filter(Boolean).join(" · ");

              return (
                <div key={src.storageId} className="py-2 first:pt-0 last:pb-0">
                  <div className="flex items-center justify-between gap-2 text-[13px] font-medium text-[var(--m2-ink)]">
                    <span className="truncate">{src.brandTitle}</span>
                    {src.missingCount > 0 ? (
                      <span className="m2-tabular shrink-0 text-[11px] text-[var(--m2-danger)]">
                        {view.kind === "movie" ? "文件已移除" : `${src.missingCount} 集已移除`}
                      </span>
                    ) : null}
                  </div>
                  {specs ? (
                    <div className="m2-tabular mt-0.5 text-xs text-[var(--m2-ink-2)]">{specs}</div>
                  ) : null}
                  {src.accountNote ? (
                    <div className="mt-0.5 truncate text-[11px] text-[var(--m2-ink-3)]">{src.accountNote}</div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
