"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ChevronRight, Loader2, RefreshCw, UserRound, X } from "lucide-react";
import type { TmdbEnrichedPerson } from "@media-track/workflow";
import type { MediaPersonResponse } from "../../app/api/media/[tmdbId]/person/[personId]/route";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../ui/dialog";
import { Button } from "../ui/button";
import {
  ArtworkLruCache,
  DEFAULT_ARTWORK_LOCALE,
  type CachedPersonSnapshot,
} from "./artwork-snapshot";

export function Synopsis({ text, className }: { text: string; className?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setClipped(el.scrollHeight > el.clientHeight + 1));
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded, text]);
  return (
    <div className={className ? `m2-synopsis ${className}` : "m2-synopsis"}>
      <p ref={ref} className={expanded ? "" : "line-clamp-3"}>{text.trim()}</p>
      {clipped && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {expanded ? "收起" : "展开全文"}
        </button>
      )}
    </div>
  );
}

type PersonLoadState =
  | { kind: "loading" }
  | { kind: "ready"; source: "warm" | "saved" | "credit_only"; detail: CachedPersonSnapshot }
  | { kind: "error"; message: string };

const PERSON_SOURCE_MAP: Record<
  MediaPersonResponse["source"],
  Extract<PersonLoadState, { kind: "ready" }>["source"]
> = {
  cached: "warm",
  fetched: "saved",
  credit_only: "credit_only",
};

function personSubtitle(detail: CachedPersonSnapshot | null, actor: TmdbEnrichedPerson): string {
  const roleKind =
    detail?.knownForDepartment?.trim() ||
    (actor.type === "Director" ? "导演" : actor.type === "Writer" ? "编剧" : "演员");
  const parts = [detail?.originalName && detail.originalName !== actor.name ? detail.originalName : null, roleKind];
  return parts.filter(Boolean).join(" · ");
}

function AvatarImage({
  src,
  alt,
  iconSize,
  className,
}: {
  src: string | null;
  alt: string;
  iconSize: number;
  className?: string;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  const showImage = Boolean(src && broken !== src);
  return (
    <span className={className ? `m2-avatar-frame ${className}` : "m2-avatar-frame"}>
      {showImage && src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt={alt} loading="lazy" onError={() => setBroken(src)} />
      ) : (
        <UserRound size={iconSize} aria-hidden="true" />
      )}
    </span>
  );
}

export function Credits({
  people = [],
  original,
  viewScope,
  tmdbId,
  mediaType,
  title,
  personCache,
}: {
  viewScope?: string | undefined;
  people?: TmdbEnrichedPerson[] | undefined;
  original?: string | undefined;
  tmdbId?: number | undefined;
  mediaType?: "movie" | "tv" | "anime" | undefined;
  title?: string | undefined;
  personCache?: ArtworkLruCache | undefined;
}) {
  const fallbackCacheRef = useRef<ArtworkLruCache | null>(null);
  if (!fallbackCacheRef.current) fallbackCacheRef.current = new ArtworkLruCache();
  const cache = personCache ?? fallbackCacheRef.current;

  const directors = useMemo(
    () => people.filter((p) => p.type === "Director").map((p) => p.name),
    [people],
  );
  const actors = useMemo(() => people.filter((p) => p.type === "Actor"), [people]);
  const isAnime = mediaType === "anime";
  const kind: "movie" | "tv" = mediaType === "movie" ? "movie" : "tv";

  const [selectedPersonId, setSelectedPersonId] = useState<number | null>(null);
  const [loadState, setLoadState] = useState<PersonLoadState>({ kind: "loading" });
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const scopeRef = useRef(viewScope);
  useLayoutEffect(() => {
    scopeRef.current = viewScope;
  }, [viewScope]);

  const selectedIndex = useMemo(
    () => (selectedPersonId === null ? -1 : actors.findIndex((actor) => actor.id === selectedPersonId)),
    [actors, selectedPersonId],
  );

  const cancelPending = useCallback(() => {
    requestSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  useEffect(() => {
    cancelPending();
    setSelectedPersonId(null);
    setLoadState({ kind: "loading" });
  }, [tmdbId, mediaType, viewScope, cancelPending]);

  useEffect(() => {
    if (selectedPersonId !== null && selectedIndex === -1) {
      cancelPending();
      setSelectedPersonId(null);
      setLoadState({ kind: "loading" });
    }
  }, [selectedPersonId, selectedIndex, cancelPending]);

  useEffect(() => () => { cancelPending(); }, [cancelPending]);

  const loadActorAt = useCallback(
    (index: number) => {
      const actor = actors[index];
      if (!actor) return;
      cancelPending();
      const seq = requestSeqRef.current;
      const initiatedScope = viewScope;
      setSelectedPersonId(actor.id);

      if (!tmdbId || tmdbId <= 0) {
        setLoadState({
          kind: "ready",
          source: "credit_only",
          detail: {
            scope: initiatedScope,
            locale: DEFAULT_ARTWORK_LOCALE,
            revision: "credit",
            kind,
            tmdbId: 0,
            personId: actor.id,
            name: actor.name,
            originalName: null,
            role: actor.role,
            type: actor.type,
            profilePath: actor.profilePath,
            biography: null,
            birthday: null,
            placeOfBirth: null,
            knownForDepartment: null,
            knownFor: [],
          },
        });
        return;
      }

      const cached = cache.getPerson({
        scope: initiatedScope,
        kind,
        tmdbId,
        personId: actor.id,
      });
      if (cached) {
        setLoadState({ kind: "ready", source: "warm", detail: cached });
        return;
      }

      setLoadState({ kind: "loading" });
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const qs = new URLSearchParams();
      if (mediaType) qs.set("t", mediaType);
      const url = `/api/media/${tmdbId}/person/${actor.id}${qs.toString() ? `?${qs.toString()}` : ""}`;

      void fetch(url, {
        cache: "no-store",
        signal: ctrl.signal,
        ...(initiatedScope ? { headers: { "X-Mediary-View": initiatedScope } } : {}),
      })
        .then(async (res) => {
          if (ctrl.signal.aborted || seq !== requestSeqRef.current || scopeRef.current !== initiatedScope) {
            return;
          }
          if (!res.ok) {
            setLoadState({
              kind: "error",
              message: res.status === 404 ? "暂未找到该演职员的详细资料。" : "暂时无法读取演职员资料，请重试。",
            });
            return;
          }
          const data = (await res.json()) as MediaPersonResponse;
          if (ctrl.signal.aborted || seq !== requestSeqRef.current || scopeRef.current !== initiatedScope) {
            return;
          }
          if (!data?.person || data.person.id !== actor.id) {
            setLoadState({ kind: "error", message: "演职员资料核对失败，请重试。" });
            return;
          }
          const snapshot: CachedPersonSnapshot = {
            scope: initiatedScope,
            locale: DEFAULT_ARTWORK_LOCALE,
            revision: data.source === "credit_only" ? "credit" : "detail",
            kind,
            tmdbId,
            personId: data.person.id,
            name: data.person.name,
            originalName: data.person.originalName,
            role: actor.role || data.person.role,
            type: actor.type,
            profilePath: data.person.profilePath ?? actor.profilePath,
            biography: data.person.biography,
            birthday: data.person.birthday,
            placeOfBirth: data.person.placeOfBirth,
            knownForDepartment: data.person.knownForDepartment,
            knownFor: data.person.knownFor ?? [],
          };
          if (data.source !== "credit_only") {
            cache.setPerson(snapshot);
          }
          setLoadState({
            kind: "ready",
            source: PERSON_SOURCE_MAP[data.source],
            detail: snapshot,
          });
        })
        .catch(() => {
          if (ctrl.signal.aborted || seq !== requestSeqRef.current || scopeRef.current !== initiatedScope) {
            return;
          }
          setLoadState({ kind: "error", message: "暂时无法读取演职员资料，请重试。" });
        })
        .finally(() => {
          if (abortRef.current === ctrl) abortRef.current = null;
        });
    },
    [actors, cache, cancelPending, kind, mediaType, tmdbId, viewScope],
  );

  const closeModal = useCallback(() => {
    cancelPending();
    setSelectedPersonId(null);
  }, [cancelPending]);

  if (!directors.length && !actors.length && !original) return null;

  const activeActor = selectedIndex >= 0 ? actors[selectedIndex] ?? null : null;
  const activeDetail =
    loadState.kind === "ready" && activeActor && loadState.detail.personId === activeActor.id
      ? loadState.detail
      : null;
  const activePhoto = activeActor
    ? tmdbImageUrl(activeDetail?.profilePath ?? activeActor.profilePath, "w342", viewScope)
    : null;

  return (
    <section aria-label="演职员" className="m2-credits">
      <div className="m2-credits-head">
        <h3>演职员</h3>
        {directors.length > 0 && <small className="m2-credits-director">导演　{directors.join("、")}</small>}
      </div>

      {actors.length > 0 && (
        <div className="m2-cast-row" role="list" aria-label="演员表">
          {actors.map((actor, index) => {
            const photo = tmdbImageUrl(actor.profilePath, "w342", viewScope);
            const roleLabel = actor.role ? (isAnime ? `配音 · ${actor.role}` : actor.role) : "演员";
            return (
              <div key={`${actor.id}:${index}`} role="listitem" className="min-w-0">
                <button
                  type="button"
                  data-act={`cast-${index}`}
                  data-person-id={actor.id}
                  onClick={() => loadActorAt(index)}
                  className="m2-cast-item"
                >
                  <AvatarImage src={photo} alt="" iconSize={24} className="m2-cast-avatar" />
                  <span className="m2-cast-meta">
                    <b>{actor.name}</b>
                    <small>{roleLabel}</small>
                  </span>
                  <ChevronRight size={15} aria-hidden="true" className="m2-cast-arrow" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {original && <p className="m2-credits-original"><span>原名</span>{original}</p>}

      <Dialog open={Boolean(activeActor)} onOpenChange={(open) => { if (!open) closeModal(); }}>
        {activeActor && (
          <DialogContent
            aria-describedby={undefined}
            overlayClassName="z-[570]"
            data-testid="person-detail-modal"
            className="m2-person-modal z-[580] max-w-[505px] overflow-y-auto overscroll-contain p-6 text-sm max-sm:p-5"
          >
            <div className="m2-person-top">
              <DialogTitle className="text-[19px] font-semibold tracking-tight">演职员资料</DialogTitle>
              <DialogClose asChild>
                <Button aria-label="关闭演职员资料" variant="ghost" size="icon" className="-mr-2">
                  <X size={18} aria-hidden="true" />
                </Button>
              </DialogClose>
            </div>

            <div className="m2-person-bio">
              <AvatarImage src={activePhoto} alt={activeActor.name} iconSize={34} className="m2-person-avatar" />
              <div className="min-w-0 flex-1">
                <h2 data-testid="person-modal-name">{activeDetail?.name ?? activeActor.name}</h2>
                <p>{personSubtitle(activeDetail, activeActor)}</p>
                {loadState.kind === "loading" ? (
                  <span className="m2-person-state is-busy" role="status">
                    <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                    首次读取资料…
                  </span>
                ) : loadState.kind === "ready" ? (
                  <span className={`m2-person-state${loadState.source === "credit_only" ? " is-dim" : " is-ok"}`} role="status">
                    <span className="m2-person-dot" aria-hidden="true" />
                    {loadState.source === "warm"
                      ? "本机命中 · 无需重取"
                      : loadState.source === "saved"
                        ? "已保存到本机"
                        : "本片演职资料"}
                  </span>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="m2-person-state is-warn" role="status">{loadState.message}</span>
                    <button
                      type="button"
                      className="m2-person-retry"
                      onClick={() => loadActorAt(selectedIndex)}
                    >
                      <RefreshCw size={12} aria-hidden="true" />
                      重试
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div className="m2-person-character">
              <AvatarImage src={activePhoto} alt="" iconSize={22} className="m2-person-role-avatar" />
              <div className="min-w-0 flex-1">
                <strong>
                  {title ? `《${title}》` : "本片"} · {activeActor.role || (activeActor.type === "Director" ? "导演" : "演员")}
                </strong>
                {loadState.kind === "loading" ? (
                  <div className="m2-person-sweep" aria-hidden="true" />
                ) : (
                  <p>
                    {activeDetail?.biography ||
                      [
                        activeDetail?.birthday ? `出生于 ${activeDetail.birthday}` : null,
                        activeDetail?.placeOfBirth ?? null,
                      ]
                        .filter(Boolean)
                        .join(" · ") ||
                      "暂无更多人物简介。"}
                  </p>
                )}
              </div>
            </div>

            {loadState.kind === "ready" && loadState.detail.knownFor.length > 0 && (
              <div className="m2-person-known">
                <h4>代表作品</h4>
                <div className="m2-person-known-list">
                  {loadState.detail.knownFor.map((work) => (
                    <span key={`${work.mediaType}:${work.tmdbId}`} className="m2-person-known-chip">
                      {work.title}
                      {work.year ? ` (${work.year})` : ""}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {actors.length > 1 && (
              <div className="m2-person-nav">
                <button
                  type="button"
                  className="m2-person-nav-btn"
                  data-act="person-prev"
                  onClick={() => loadActorAt((selectedIndex - 1 + actors.length) % actors.length)}
                >
                  <ArrowLeft size={15} aria-hidden="true" />
                  上一位
                </button>
                <button
                  type="button"
                  className="m2-person-nav-btn"
                  data-act="person-next"
                  onClick={() => loadActorAt((selectedIndex + 1) % actors.length)}
                >
                  下一位
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
              </div>
            )}
          </DialogContent>
        )}
      </Dialog>
    </section>
  );
}
