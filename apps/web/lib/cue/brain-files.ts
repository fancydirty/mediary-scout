import "server-only";
import { z } from "zod";
import {
  MAX_MUSE_BRAIN_DOC_CHARS,
  MUSE_BRAIN_DOC_IDS,
  MUSE_MEMORY_IMPORT_PROMPT,
  type MuseBrainDocId,
  type MuseBrainDocRecord,
  type MuseBrainDocSpec,
} from "./shared";

export {
  MAX_MUSE_BRAIN_DOC_CHARS,
  MUSE_BRAIN_DOC_IDS,
  MUSE_MEMORY_IMPORT_PROMPT,
  type MuseBrainDocId,
  type MuseBrainDocRecord,
  type MuseBrainDocSpec,
};

import { MUSE_BRAIN_DOC_SPECS } from "./workspace-templates";
import {
  editWorkspaceFromUser,
  loadCueWorkspacePrefix,
  defaultWorkspace,
  type WorkspaceRepo,
} from "./cue-workspace";
import {
  DEFAULT_MEMORY,
  mergeProactiveIntoRulesSection,
  preserveRulesOnMemoryReset,
  readRulesSection,
  replaceRulesSection,
} from "./workspace-memory";
import type { CueWorkspaceFileRecord } from "./shared";
export { MUSE_BRAIN_DOC_SPECS };

export class BrainDocMutationError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

export const MuseBrainDocIdSchema = z.enum(MUSE_BRAIN_DOC_IDS);

export function isMuseBrainDocId(raw: string): raw is MuseBrainDocId {
  return (MUSE_BRAIN_DOC_IDS as readonly string[]).includes(raw);
}

export function legacyBrainDocs(files: CueWorkspaceFileRecord[]): MuseBrainDocRecord[] {
  const docs: MuseBrainDocRecord[] = files
    .filter((f) => f.kind === "root")
    .map((f) => {
      const id = f.path === "SOUL.md" ? "soul" : "user";
      const spec = MUSE_BRAIN_DOC_SPECS[id];
      return {
        ...spec,
        id,
        filename: f.path,
        title: f.title,
        subtitle: f.subtitle,
        content: f.content,
        updatedAt: f.updatedAt,
        isCustomized: f.content !== defaultWorkspace().find((d) => d.path === f.path)?.content,
      };
    });
  // The existing feed links to a proactive editor. Expose just the rules section,
  // never fall back to SOUL.md or keep a second editable copy of the policy.
  const mem = files.find((f) => f.path === "MEMORY.md");
  if (mem) {
    const content = readRulesSection(mem.content);
    docs.push({
      ...MUSE_BRAIN_DOC_SPECS.proactive,
      filename: mem.path,
      content,
      updatedAt: mem.updatedAt,
      isCustomized: content !== readRulesSection(DEFAULT_MEMORY),
    });
  }
  return docs;
}
export async function loadMuseBrainDocs(repo: WorkspaceRepo, id: string) {
  return legacyBrainDocs(await loadCueWorkspacePrefix(repo, id));
}
export async function saveMuseBrainDoc(
  repo: WorkspaceRepo,
  id: string,
  docId: MuseBrainDocId,
  raw: string,
  nowIso?: string,
) {
  if (docId === "tools") throw new BrainDocMutationError("forbidden_doc");
  const path = docId === "soul" ? "SOUL.md" : "MEMORY.md";
  const r = await editWorkspaceFromUser(
    repo,
    id,
    docId === "proactive"
      ? {
          path,
          op: "write",
          transform: (md) => mergeProactiveIntoRulesSection(md, raw),
        }
      : docId === "user"
        ? {
            path,
            op: "write",
            transform: (md) => {
              if (!raw.trim()) return preserveRulesOnMemoryReset(md);
              const existingRules = readRulesSection(md);
              if (!existingRules || readRulesSection(raw)) return raw;
              return replaceRulesSection(raw, existingRules);
            },
          }
        : { path, op: raw.trim() ? "write" : "reset", content: raw },
    nowIso,
  );
  if (!r.ok) throw new BrainDocMutationError(r.reason);
  return (await loadMuseBrainDocs(repo, id)).find((d) => d.id === docId)!;
}
export const resetMuseBrainDoc = (repo: WorkspaceRepo, id: string, docId: MuseBrainDocId) =>
  saveMuseBrainDoc(repo, id, docId, "");

export {
  deterministicExtractImportedMemories,
  inferMemoryPrefix,
  extractImportedMemories,
} from "./memory-import";

export {
  MAX_MUSE_BRAIN_DOC_CHARS as MAX_CUE_BRAIN_DOC_CHARS,
  MUSE_BRAIN_DOC_IDS as CUE_BRAIN_DOC_IDS,
  MUSE_MEMORY_IMPORT_PROMPT as CUE_MEMORY_IMPORT_PROMPT,
  MUSE_BRAIN_DOC_SPECS as CUE_BRAIN_DOC_SPECS,
  MuseBrainDocIdSchema as CueBrainDocIdSchema,
  isMuseBrainDocId as isCueBrainDocId,
  loadMuseBrainDocs as loadCueBrainDocs,
  saveMuseBrainDoc as saveCueBrainDoc,
  resetMuseBrainDoc as resetCueBrainDoc,
  type MuseBrainDocId as CueBrainDocId,
  type MuseBrainDocRecord as CueBrainDocRecord,
  type MuseBrainDocSpec as CueBrainDocSpec,
};
