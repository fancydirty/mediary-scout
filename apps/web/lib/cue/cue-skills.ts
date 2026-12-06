// Transitional facade for the v1 inspector. The agent itself only sees workspace tools.
import { z } from "zod";
import { CUE_SKILL_SLUGS, type CueSkillSlug } from "./shared";
import {
  editWorkspaceFromUser,
  loadCueWorkspace,
  manageCueFile,
  viewCueFile,
  type WorkspaceRepo,
} from "./cue-workspace";
export { CUE_SKILL_SLUGS, MAX_CUE_SKILL_CHARS, type CueSkillRecord, type CueSkillSlug } from "./shared";
export { CUE_SKILL_SPECS } from "./workspace-templates";
export { detectDefeatistSkillCapture } from "./workspace-safety";
export { readTokenFor as computeCueSkillReadToken } from "./cue-workspace";
export const CueSkillSlugSchema = z.enum(CUE_SKILL_SLUGS);
export const isCueSkillSlug = (s: string): s is CueSkillSlug => CueSkillSlugSchema.safeParse(s).success;
export async function viewCueSkill(repo: WorkspaceRepo, id: string, slug: CueSkillSlug) {
  const r = await viewCueFile(repo, id, `skills/${slug}.md`);
  if (!r.ok) throw new Error(r.reason);
  return { ...r, slug };
}
export const loadCueSkill = viewCueSkill;
export async function loadCueSkills(repo: WorkspaceRepo, id: string) {
  const files = await loadCueWorkspace(repo, id);
  return CUE_SKILL_SLUGS.map((slug) => ({ ...files.find((f) => f.path === `skills/${slug}.md`)!, slug }));
}
export async function manageCueSkill(
  repo: WorkspaceRepo,
  id: string,
  input: {
    slug: CueSkillSlug;
    op: "write" | "patch";
    readToken: string;
    content?: string;
    oldString?: string;
    newString?: string;
  },
  nowIso?: string,
) {
  const r = await manageCueFile(repo, id, { ...input, path: `skills/${input.slug}.md` }, { nowIso });
  return r.ok ? { ...r, skill: await viewCueSkill(repo, id, input.slug) } : r;
}
async function userEdit(
  repo: WorkspaceRepo,
  id: string,
  slug: CueSkillSlug,
  op: "write" | "reset",
  content?: string,
) {
  const r = await editWorkspaceFromUser(repo, id, { path: `skills/${slug}.md`, op, content });
  return r.ok
    ? { ok: true as const, skill: await viewCueSkill(repo, id, slug) }
    : { ok: false as const, error: r.reason, status: r.reason === "locked" ? 409 : 400 };
}
export const saveCueSkillFromUser = (repo: WorkspaceRepo, id: string, slug: CueSkillSlug, content: string) =>
  userEdit(repo, id, slug, content.trim() ? "write" : "reset", content);
export const resetCueSkill = (repo: WorkspaceRepo, id: string, slug: CueSkillSlug) =>
  userEdit(repo, id, slug, "reset");
export async function setCueSkillLock(repo: WorkspaceRepo, id: string, slug: CueSkillSlug, locked: boolean) {
  const r = await editWorkspaceFromUser(repo, id, { path: `skills/${slug}.md`, op: "lock", locked });
  if (!r.ok) throw new Error(r.reason);
  return viewCueSkill(repo, id, slug);
}
