/**
 * Platform-neutral subtitle payload size limits shared by sync framing,
 * delegated upload validation, Virtual Emby discovery, and local ingestion.
 */
export const MAX_SINGLE_SUBTITLE_BYTES = 20 * 1024 * 1024; // 20 MiB single subtitle file
export const MAX_SUBTITLE_ARCHIVE_BYTES = 25 * 1024 * 1024; // 25 MiB compressed zip archive
export const MAX_ZIP_TOTAL_EXTRACTED_BYTES = 64 * 1024 * 1024; // 64 MiB cumulative uncompressed
