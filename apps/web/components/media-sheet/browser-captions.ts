"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { subtitleVariant, type PlayerSubtitle } from "../../lib/subtitle-selection";

// Only the browser can enumerate in-band tracks. Files from other copies
// never stand in for an embedded track that the browser could not decode.
export function useEmbeddedTracks(video: RefObject<HTMLVideoElement | null>, stream: string) {
  const ids = useRef(new WeakMap<TextTrack, string>());
  const counter = useRef(0);
  const [list, setList] = useState<{ stream: string; tracks: PlayerSubtitle[] }>();
  useEffect(() => {
    const v = video.current;
    if (!v?.textTracks) return;
    const refresh = () => {
      const managed = new Set(Array.from(v.querySelectorAll?.("track") ?? [], (node) => node.track));
      const tracks: PlayerSubtitle[] = [];
      for (const t of Array.from(v.textTracks)) {
        if (managed.has(t) || (t.kind !== "captions" && t.kind !== "subtitles")) continue;
        let id = ids.current.get(t);
        if (!id) {
          id = `embedded:${++counter.current}`;
          ids.current.set(t, id);
        }
        tracks.push({
          id,
          embedded: t,
          language: t.language || "und",
          variant: subtitleVariant(t.language || "und"),
          ext: "vtt",
          displayTitle: t.label || "内嵌字幕",
          source: "local",
          deletable: false,
          isDefault: false,
          seasonNumber: 0,
          episodeCode: "",
        });
      }
      setList((prev) =>
        prev?.stream === stream &&
        prev.tracks.length === tracks.length &&
        prev.tracks.every((t, i) => t.id === tracks[i]?.id && t.language === tracks[i]?.language)
          ? prev
          : { stream, tracks },
      );
    };
    refresh();
    v.addEventListener?.("loadedmetadata", refresh);
    v.textTracks.addEventListener?.("addtrack", refresh);
    v.textTracks.addEventListener?.("removetrack", refresh);
    return () => {
      v.removeEventListener?.("loadedmetadata", refresh);
      v.textTracks?.removeEventListener?.("addtrack", refresh);
      v.textTracks?.removeEventListener?.("removetrack", refresh);
    };
  }, [stream, video]);
  return list?.stream === stream ? list.tracks : EMPTY_TRACKS;
}
const EMPTY_TRACKS: PlayerSubtitle[] = [];

export function showSingleTrack(tracks: TextTrackList, selected: TextTrack | null) {
  for (const track of Array.from(tracks)) {
    if (track.kind !== "subtitles" && track.kind !== "captions") continue;
    const next = track === selected ? "showing" : "disabled";
    if (track.mode !== next) track.mode = next;
  }
}

// Keep auto-positioned dialogue above the transport while paused. Explicitly
// placed signs and top captions retain their authored positions.
const moved = new WeakSet<VTTCue>();
export function positionDialogue(track: TextTrack, controls: boolean, size: "sm" | "md" | "lg") {
  if (!track.activeCues) return;
  let movedCue = false;
  for (const cue of Array.from(track.activeCues)) {
    if (!("line" in cue)) continue;
    const vtt = cue as VTTCue;
    if (!vtt.snapToLines || vtt.vertical || (vtt.line !== "auto" && !moved.has(vtt))) continue;
    const line = controls ? (size === "sm" ? -6 : size === "lg" ? -4 : -5) : "auto";
    if (vtt.line === line) continue;
    try {
      vtt.line = line;
      moved.add(vtt);
      movedCue = true;
    } catch {
      /* Some browsers expose read-only in-band cues. */
    }
  }
  // Chromium can keep painting an active cue at its old position until the
  // next cue boundary, even when its line property has changed.
  if (movedCue && track.mode === "showing") {
    track.mode = "hidden";
    track.mode = "showing";
  }
}
