// Data-only addition to playWithMpv. No tickets, URLs, local files or mpv commands.
// Every item is independently checked against the local inventory when opened.
export interface CinemaEdition {
  multipart?: boolean;
  mediaSourceId: string;
  storageId: string;
  brandLabel: string;
  quality: string | null;
  sizeBytes: number | null;
  codec?: string | null;
  hdr?: string | null;
  durationSeconds?: number | null;
  durationDiffSeconds?: number | null;
  cutEvidence?: string | null;
  audioSummary?: string | null;
}

export interface CinemaEpisode {
  itemId: string;
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  runtimeMinutes: number | null;
  still: string | null;
  startSeconds: number;
  preferredSourceId?: string;
  nextItemId?: string;
  editions: CinemaEdition[];
}

export interface CinemaInput {
  fallback?: { from: string; duration: number };
  title: string;
  autoplayNext: boolean;
  preferredStorageId?: string;
  episodes: CinemaEpisode[];
}
