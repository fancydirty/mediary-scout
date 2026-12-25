"use client";

import { useEffect, useRef, useState } from "react";
import { UserRound } from "lucide-react";
import type { TmdbEnrichedPerson } from "@media-track/workflow";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";

export function Synopsis({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    const observer = new ResizeObserver(() => setClipped(el.scrollHeight > el.clientHeight + 1));
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded, text]);
  return (
    <div className="m2-synopsis">
      <p ref={ref} className={expanded ? "" : "line-clamp-3"}>{text.trim()}</p>
      {clipped && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
          {expanded ? "收起" : "展开全文"}
        </button>
      )}
    </div>
  );
}

export function Credits({ people = [], original, viewScope }: {
  viewScope?: string | undefined;
  people?: TmdbEnrichedPerson[] | undefined;
  original?: string | undefined;
}) {
  const directors = people.filter(p => p.type === "Director").map(p => p.name);
  const actors = people.filter(p => p.type === "Actor");
  if (!directors.length && !actors.length && !original) return null;
  return (
    <section aria-label="影片资料" className="m2-credits">
      {directors.length > 0 && <p><span>导演</span>{directors.join("、")}</p>}
      {actors.length > 0 && (
        <>
          <h3>演员</h3>
          <ul className="m2-rail-track" aria-label="演员表" tabIndex={0}>
            {actors.map((actor, index) => {
              const photo = tmdbImageUrl(actor.profilePath, "w342", viewScope);
              return (
                <li key={actor.id + ":" + index}>
                  <div>
                    {photo ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img alt="" loading="lazy" src={photo} onError={e => { e.currentTarget.hidden = true; }} />
                    ) : null}
                    <UserRound size={26} aria-hidden="true" />
                  </div>
                  <strong>{actor.name}</strong>
                  {actor.role && <small>{actor.role}</small>}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {original && <p><span>原名</span>{original}</p>}
    </section>
  );
}
