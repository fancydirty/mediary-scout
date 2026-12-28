import { selectEpisode, type CinemaCatalog, type CinemaResolver, type CinemaSelection, type ResolvedCinemaTrack } from "./cinema-catalog.js";
import { choosePreferredAudioTrack, extractAudioPreference, type AudioPreferenceInput } from "./audio-preferences.js";
import { loadCinemaFile, matchAudioTrack, needsCutChoice, normalizeSubDelay, type LoadedCinemaFile } from "./cinema-load.js";
import { CinemaOsc, cinemaSnapshot, displayTracks, type OscIntent, type SessionEpisodeProgress, type SubtitleSourceHint } from "./mpv-osc.js";
import type { MpvIpcClient, MpvSessionState } from "./mpv-player.js";
import { CinemaStills, type CinemaArt } from "./cinema-stills.js";

type Frozen = { position: number; duration: number; paused: boolean; speed: number; off: boolean; entry: number | undefined; subDelay: number | undefined };
type Hooks = {
  ipc: MpvIpcClient;
  osc: CinemaOsc;
  catalog?: CinemaCatalog | undefined;
  resolve?: CinemaResolver | undefined;
  artwork?: CinemaArt | undefined;
  signal: AbortSignal;
  state: MpvSessionState;
  title: () => string;
  live: () => boolean;
  controls: () => Pick<Frozen, "speed" | "off" | "entry">;
  defaultSubtitlesOff?: () => boolean;
  subtitleSourceHints?: () => readonly SubtitleSourceHint[];
  savedAudioPreference?: (track: ResolvedCinemaTrack["track"]) => AudioPreferenceInput | undefined;
  loadfileIndex?: () => boolean;
  beforeReplace: () => void;
  commit: (
    track: ResolvedCinemaTrack,
    loaded: LoadedCinemaFile,
    paused: boolean,
    newEpisode: boolean,
    appliedAid?: number | undefined,
  ) => void;
  fail: (reason: string) => void;
};

/** One source of truth for the window, independent of the lifetime of the
 * renderer sheet. A choice is valid only on the currently published revision. */
export class CinemaSession {
  private selection: CinemaSelection | undefined;
  private resolving: AbortController | undefined;
  private confirmation: { id: string; target: CinemaSelection; frozen: Frozen } | undefined;
  private readonly durations = new Map<string, number>();
  private readonly episodeProgress = new Map<string, SessionEpisodeProgress>();
  private rawTracks: unknown = [];
  private tracks: ReturnType<typeof displayTracks> = [];
  private readonly stills: CinemaStills | undefined;
  loading = false;
  finished = false;

  constructor(private readonly h: Hooks) {
    this.selection = h.catalog?.initial;
    if (h.artwork) this.stills = new CinemaStills(h.ipc, h.artwork, h.live);
  }

  recordEpisodeProgress(itemId: string | undefined, position: number, duration: number, eof: boolean) {
    if (!itemId) return;
    const watched = eof || (duration > 60 && position / duration >= 0.9);
    if (watched) {
      this.episodeProgress.set(itemId, { at: 0, watched: true });
      return;
    }
    if (Number.isFinite(position) && position > 0 && (duration <= 0 || position < duration)) {
      this.episodeProgress.set(itemId, { at: position, watched: false });
    }
  }

  publish() {
    const { osc, catalog, title } = this.h;
    if (!osc.enabled || !this.h.live()) return;
    void osc.snapshot(cinemaSnapshot(catalog, this.selection, title(), this.tracks, this.finished, this.episodeProgress))
      .catch(() => this.h.fail("播放器控制器已断开，请重新打开。"));
  }

  updateTracks(raw: unknown) {
    if (this.loading || this.finished) return;
    this.rawTracks = raw;
    const tracks = displayTracks(raw, this.h.subtitleSourceHints?.());
    if (JSON.stringify(tracks) === JSON.stringify(this.tracks)) return;
    this.tracks = tracks;
    this.publish();
  }

  cancel() {
    this.stills?.clear();
    this.resolving?.abort();
    this.resolving = undefined;
    this.confirmation = undefined;
  }

  adopt(target?: CinemaSelection) {
    this.cancel();
    if (target) this.selection = target;
    this.tracks = [];
    this.rawTracks = [];
    this.finished = false;
    this.h.osc.advance();
  }

  automaticNext() {
    const { catalog } = this.h;
    const current = this.selection;
    if (!current || !catalog?.autoplayNext) return;
    const ep = catalog.episodes.find(item => item.itemId === current.episode.nextItemId);
    if (ep) return selectEpisode(ep, current, catalog.preferredStorageId);
  }

  finish() {
    if (!this.selection || !this.h.osc.enabled || !this.h.live()) return false;
    this.recordEpisodeProgress(this.selection.episode.itemId, 0, 0, true);
    this.adopt();
    this.finished = true;
    this.h.state.seeking = false;
    this.publish();
    return true;
  }

  async choose(intent: OscIntent) {
    const { osc, catalog, state, signal, resolve, ipc } = this.h;
    const current = this.selection;
    const { requestId, choiceId, kind } = intent;
    if (!current || !catalog || !resolve || !this.h.live()) return;
    const index = Number(choiceId.slice(1)) - 1;
    if (kind === "clear") { this.stills?.clear(); return; }
    if (kind === "stills" || kind === "preview") {
      if (!this.stills || !choiceId.startsWith("e") || this.loading ||
          (kind === "preview" && current.episode !== catalog.episodes[index])) return;
      const artwork = await this.stills.show(catalog.episodes, index, kind === "preview", signal);
      if (this.h.live() && osc.trackRev === intent.trackRev) osc.result(requestId, { state: "applied", artwork });
      return;
    }
    if (this.loading || !state.fileLoaded || (state.seeking && !this.finished)) {
      return osc.result(requestId, { state: "failed", code: "busy" });
    }
    let target: CinemaSelection;
    let frozen: Frozen = {
      position: state.positionSeconds,
      duration: state.durationSeconds,
      paused: state.paused,
      subDelay: undefined,
      ...this.h.controls(),
    };
    const isEditionSwitch = kind === "edition" || kind === "current" || kind === "restart";
    if (kind === "current" || kind === "restart" || kind === "cancel") {
      if (this.confirmation?.id !== choiceId) return osc.result(requestId, { state: "stale" });
      if (kind === "cancel") {
        this.cancel();
        return osc.result(requestId, { state: "applied", code: "cancelled" });
      }
      ({ target, frozen } = this.confirmation);
    } else if (kind === "episode" && choiceId.startsWith("e") && catalog.episodes[index]) {
      target = selectEpisode(catalog.episodes[index], current, catalog.preferredStorageId);
    } else if (kind === "edition" && choiceId.startsWith("v") && current.episode.editions[index]) {
      target = { episode: current.episode, edition: current.episode.editions[index] };
    } else if (kind === "replay" && this.finished && choiceId.startsWith("e") && catalog.episodes[index] === current.episode) {
      target = current;
    } else {
      return osc.result(requestId, { state: "stale" });
    }
    this.cancel();
    const sameEpisode = target.episode === current.episode;
    if (!this.finished && sameEpisode && (target.edition === current.edition || kind === "episode")) {
      return osc.result(requestId, { state: "applied" });
    }
    if (frozen.duration > 0) this.durations.set(current.edition.mediaSourceId, frozen.duration);
    const controller = this.resolving = new AbortController();
    const cancel = AbortSignal.any([signal, controller.signal]);
    const live = () => !cancel.aborted && intent.trackRev === osc.trackRev && this.h.live();
    osc.result(requestId, { state: "pending" });
    const requested = await resolve(target, cancel).catch(() => null);
    if (!live()) {
      requested?.onCleanup?.();
      return;
    }
    if (!requested) return osc.result(requestId, { state: "failed", code: "unavailable" });

    const known = requested.track.knownDurationSeconds ?? this.durations.get(target.edition.mediaSourceId);
    if (kind === "edition" && !this.finished && (frozen.position > 0 || known) && needsCutChoice(frozen.duration, known)) {
      requested.onCleanup?.();
      this.confirmation = { id: choiceId, target, frozen };
      return osc.result(requestId, { state: "needs_choice", code: known && frozen.duration > 0 ? "duration" : "unknown",
        position: frozen.position, ...(known ? { duration: known } : {}) });
    }
    const fromStart = kind === "restart" || (sameEpisode && this.finished);

    // No progress, subtitle observer or EOF handler may see the provisional
    // file. Keep both the old clock and the old resources until commit.
    this.loading = true;
    const useIndex = this.h.loadfileIndex?.() ?? true;
    const replace = async (resolved: ResolvedCinemaTrack, start: number, restored: boolean) => {
      if (!live()) throw new Error("Inactive playback");
      const newEpisode = this.finished || (!sameEpisode && !restored);
      const targetSubDelay = newEpisode ? 0 : frozen.subDelay;
      let subtitlesOff = frozen.off;
      if (newEpisode && this.h.defaultSubtitlesOff) {
        subtitlesOff = this.h.defaultSubtitlesOff();
      }
      const watch = new AbortController();
      const attemptSignal = AbortSignal.any([cancel, watch.signal]);
      let loaded: LoadedCinemaFile | undefined;
      try {
        if (newEpisode) await osc.prepareSwitch(null);
        else if (targetSubDelay !== undefined) await osc.prepareSwitch(targetSubDelay);
        else if (restored && !sameEpisode) await osc.prepareSwitch("restore");
        loaded = await loadCinemaFile(ipc, attemptSignal, resolved.track, start, subtitlesOff, frozen.entry, {
          useIndex,
          subDelay: targetSubDelay,
          onTerminal: () => watch.abort(),
        });
        if (!live() || watch.signal.aborted) throw new Error("Inactive playback");
        const exactAudio = matchAudioTrack(this.rawTracks, loaded.tracks);
        const prevSelectedAudio = Array.isArray(this.rawTracks)
          ? this.rawTracks.find((t: { type?: unknown; selected?: unknown }) => t?.type === "audio" && t.selected === true)
          : undefined;
        const fallbackPref = (prevSelectedAudio ? extractAudioPreference(prevSelectedAudio) : undefined) ??
          this.h.savedAudioPreference?.(resolved.track);
        const loadedSelectedAudio = loaded.tracks.find(
          (t): t is { id?: number; type?: string; selected?: boolean } =>
            Boolean(t && typeof t === "object" && (t as { type?: unknown }).type === "audio" && (t as { selected?: unknown }).selected === true),
        );
        const loadedSelectedAid = typeof loadedSelectedAudio?.id === "number" && Number.isSafeInteger(loadedSelectedAudio.id) && loadedSelectedAudio.id > 0
          ? loadedSelectedAudio.id
          : undefined;
        const chosenAudio = exactAudio !== undefined
          ? { aid: exactAudio, selectedAid: loadedSelectedAid }
          : choosePreferredAudioTrack(loaded.tracks, fallbackPref);
        let appliedAid = chosenAudio?.selectedAid;
        if (chosenAudio && chosenAudio.aid !== chosenAudio.selectedAid) {
          const switched = await ipc.sendCommand(["set_property", "aid", chosenAudio.aid]).then(() => true, () => false);
          if (switched) {
            appliedAid = chosenAudio.aid;
            loaded.tracks = loaded.tracks.map((t) =>
              t && typeof t === "object" && (t as { type?: unknown }).type === "audio"
                ? { ...(t as Record<string, unknown>), selected: (t as { id?: unknown }).id === chosenAudio.aid }
                : t,
            );
          }
        }
        if (!live() || watch.signal.aborted) throw new Error("Inactive playback");
        await ipc.sendCommand(["set_property", "speed", frozen.speed]);
        if (!live() || watch.signal.aborted) throw new Error("Inactive playback");
        const paused = this.finished ? false : frozen.paused;
        await ipc.sendCommand(["set_property", "pause", paused]);
        if (!live() || watch.signal.aborted) throw new Error("Inactive playback");
        loaded.assertLive();
        if (newEpisode && !this.finished && !restored) {
          this.recordEpisodeProgress(current.episode.itemId, frozen.position, frozen.duration, false);
        }
        this.h.commit(resolved, loaded, paused, newEpisode, appliedAid);
        if (!restored) {
          target.episode.preferredSourceId = target.edition.mediaSourceId;
          if (isEditionSwitch) catalog.preferredStorageId = target.edition.storageId;
        }
        this.adopt(restored ? current : target);
        this.loading = false;
        this.rawTracks = loaded.tracks;
        this.tracks = displayTracks(loaded.tracks, this.h.subtitleSourceHints?.());
        this.publish();
        osc.result(requestId, restored ? { state: "failed", code: "restored" } : { state: "applied" });
      } finally {
        loaded?.release();
      }
    };
    let pausedForSwitch = false;
    try {
      // Capture actual position, duration, pause state, and controls at the
      // pause boundary so slow lookups or confirmation waits never rewind playback.
      if (!this.finished) {
        if (state.seeking) {
          requested.onCleanup?.();
          return osc.result(requestId, { state: "failed", code: "busy" });
        }
        const livePaused = await ipc.sendCommand(["get_property", "pause"]).catch(() => state.paused);
        if (!live()) {
          requested.onCleanup?.();
          return;
        }
        await ipc.sendCommand(["set_property", "pause", true]);
        pausedForSwitch = true;
        if (!live()) {
          requested.onCleanup?.();
          return;
        }
        const [livePos, liveDur, liveSubDelay] = await Promise.all([
          ipc.sendCommand(["get_property", "time-pos"]).catch(() => state.positionSeconds),
          ipc.sendCommand(["get_property", "duration"]).catch(() => state.durationSeconds),
          ipc.sendCommand(["get_property", "sub-delay"]).catch(() => undefined),
        ]);
        if (!live()) {
          requested.onCleanup?.();
          return;
        }
        const pausedAt = typeof livePos === "number" && Number.isFinite(livePos) && livePos >= 0
          ? livePos
          : state.positionSeconds;
        const durNow = typeof liveDur === "number" && Number.isFinite(liveDur) && liveDur > 0
          ? liveDur
          : state.durationSeconds;
        const pausedNow = typeof livePaused === "boolean" ? livePaused : state.paused;
        frozen = {
          position: pausedAt,
          duration: durNow,
          paused: pausedNow,
          subDelay: typeof liveSubDelay === "number" && Number.isFinite(liveSubDelay)
            ? normalizeSubDelay(liveSubDelay)
            : undefined,
          ...this.h.controls(),
        };
        if (frozen.duration > 0) this.durations.set(current.edition.mediaSourceId, frozen.duration);
      }

      let position: number;
      if (fromStart) {
        position = 0;
      } else if (sameEpisode) {
        position = frozen.position;
      } else {
        position = requested.track.startSeconds ?? 0;
      }
      if (known && position >= known) {
        if (pausedForSwitch && !frozen.paused) {
          await ipc.sendCommand(["set_property", "pause", false]).catch(() => {});
        }
        requested.onCleanup?.();
        return osc.result(requestId, { state: "failed", code: "unavailable" });
      }
      this.h.beforeReplace();
      await replace(requested, position, false);
    } catch {
      requested.onCleanup?.();
      if (!live()) return;
      if (this.finished) {
        return osc.result(requestId, { state: "failed", code: "unavailable" });
      }
      // The old URL might have expired in the meantime. Re-authorize and
      // remint the exact original file, not the provider's next healthy copy.
      const restore = await resolve(current, cancel).catch(() => null);
      try {
        if (!restore) throw new Error("Original file unavailable");
        await replace(restore, frozen.position, true);
      } catch {
        restore?.onCleanup?.();
        if (live()) this.h.fail("新版本和原版暂时都无法播放，请重新选择片源或重试。");
      }
    } finally {
      this.loading = false;
    }
  }
}
