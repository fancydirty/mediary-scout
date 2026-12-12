"use client";

import { useState } from "react";
import { ChevronRight, Film, Play, Plus } from "lucide-react";
import type { CueChoiceCardItem, CueChoiceCardPayload } from "../../lib/cue/shared";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { useCinemaOverlay } from "../cinema-overlay-context";
import { Button } from "../ui/button";

type PickActions = { busy: boolean; onRequestFromChoice?: ((choice: CueChoiceCardItem) => void) | undefined };

export function CueChoiceCard({ payload, ...actions }: PickActions & { payload: CueChoiceCardPayload }) {
  const single = payload.choices.length === 1;
  return (
    <ol aria-label={single ? "这部作品" : "推荐作品"}
      className={single ? "m-0 w-full max-w-[468px] list-none p-0" :
        "m-0 flex w-full max-w-full snap-x list-none gap-3 overflow-x-auto overscroll-x-contain px-0 pt-0 pb-2 sm:gap-4"}>
      {payload.choices.map((item, index) => (
        <CuePick key={`${item.mediaType}:${item.tmdbId}`} item={item} rank={single ? undefined : index + 1} {...actions} />
      ))}
    </ol>
  );
}

function CuePick({ item, rank, busy, onRequestFromChoice }: PickActions & {
  item: CueChoiceCardItem; rank: number | undefined;
}) {
  const { openMediaSheet } = useCinemaOverlay();
  const [failed, setFailed] = useState<string[]>([]);
  const wide = !rank && tmdbImageUrl(item.backdropPath, "w1280");
  const poster = tmdbImageUrl(item.posterPath, "w342");
  const art = [wide, poster, tmdbImageUrl(item.backdropPath, "w500")].find(url => url && !failed.includes(url));
  const portrait = !rank && art === poster && !!poster;
  const target = { tmdbId: item.tmdbId, mediaType: item.anime ? "anime" as const : item.mediaType };
  const meta = [item.year || null, item.anime ? "动漫" : item.mediaType === "movie" ? "电影" : "剧集",
    item.runtimeMinutes ? (item.mediaType === "movie" ? "" : "每集约 ") + item.runtimeMinutes + " 分钟" : null,
    !item.playable && (item.acquiring ? "获取中" : item.inLibrary ? "已追踪" : null)].filter(Boolean);
  const open = () => openMediaSheet(target);
  const details = `查看《${item.title}》详情`;
  const canRequest = item.playable === false && !item.inLibrary && !item.acquiring && onRequestFromChoice;
  return (
    <li aria-label={rank ? `第 ${rank} 部，${item.title}` : undefined}
      className={rank ? "flex w-[min(184px,47%,max(152px,22dvh))] shrink-0 snap-start flex-col gap-3" :
        portrait ? "grid grid-cols-[min(34%,136px)_1fr] gap-x-5 gap-y-3" : "flex flex-col gap-3"}>
      {(art || rank) && (
        <button type="button" onClick={open} aria-label={details}
          className={`group relative grid cursor-pointer place-items-center overflow-hidden rounded-[14px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)] ${portrait ? "row-span-2 aspect-[2/3] self-start" : rank ? "aspect-[2/3] w-full" : "aspect-[2.13] w-full"}`}>
          {art ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img alt="" src={art} loading="lazy" onError={() => setFailed(old => [...old, art])}
              className="absolute inset-0 h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.035]" />
          ) : <Film aria-hidden size={28} />}
          {rank && <span aria-hidden className="m2-tabular absolute top-2 left-2 grid size-6 place-items-center rounded-full bg-black/65 text-xs font-semibold text-white backdrop-blur">{rank}</span>}
        </button>
      )}
      <div className="min-w-0 flex-1">
        <button type="button" onClick={open} aria-label={details}
          className={`flex max-w-full cursor-pointer items-center gap-1 text-left font-semibold text-[var(--m2-ink)] hover:underline ${rank ? "text-base" : "text-lg"}`}>
          <span className="[overflow-wrap:anywhere]">{item.title}</span><ChevronRight aria-hidden size={15} className="shrink-0 text-[var(--m2-ink-3)]" />
        </button>
        <div className="mt-1 text-[12px] text-[var(--m2-ink-3)]">{meta.join(" · ")}</div>
        {item.subtitle && <p className={`mt-2 mb-0 leading-[1.65] [overflow-wrap:anywhere] text-[var(--m2-ink-2)] ${rank ? "text-[13px]" : "text-[15px]"}`}>{item.subtitle}</p>}
      </div>
      {item.playable ? (
        <Button size="sm" aria-label={`播放《${item.title}》`} className="w-fit self-start" onClick={() => openMediaSheet({ ...target, autoPlay: true })}>
          <Play aria-hidden fill="currentColor" size={14} />播放
        </Button>
      ) : canRequest ? (
        <Button size="sm" variant="secondary" className="w-fit self-start" aria-label={`获取《${item.title}》`}
          onClick={() => onRequestFromChoice(item)} disabled={busy}>
          <Plus aria-hidden size={15} />获取
        </Button>
      ) : null}
    </li>
  );
}
