/** Agent-provided, sandbox-verified file-to-episode bindings. */
export interface EpisodeFileBindingInput {
  code: string;
  videoFileIds: string[];
  subtitleFileIds?: string[];
  multiEpisodeFile?: boolean;
}

export type EpisodeCopyBindingSource = "agent" | "explicit_name" | "directory_mapper" | "legacy";

export interface VerifiedEpisodeBinding {
  code: string;
  season: number | null;
  multiEpisodeFile: boolean;
  files: Array<{
    fileId: string;
    role: "video" | "subtitle";
    path: string;
    sizeBytes: number;
  }>;
}

/** Split multi-drive sandbox IDs without coercing provider IDs to numbers. */
export function splitSandboxFileId(
  fileId: string,
  knownStorageIds: ReadonlySet<string>,
  fallbackStorageId: string | null,
): { storageId: string | null; rawId: string } {
  const sep = fileId.indexOf("::");
  if (sep > 0) {
    const prefix = fileId.slice(0, sep);
    if (knownStorageIds.has(prefix)) {
      return { storageId: prefix, rawId: fileId.slice(sep + 2) };
    }
  }
  return { storageId: fallbackStorageId, rawId: fileId };
}
