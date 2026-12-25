import { createHash } from "node:crypto";
import { cuePreferences, cueTopicMetadata, type WorkspaceConflict, type WorkspacePayload } from "@media-track/workflow/sync";
import { defaultWorkspace, readTokenFor, type CueWorkspaceFileRecord } from "../cue/cue-workspace";
import { CUE_SLEEP_UNDO } from "../cue/memory-scope";
import { MAX_TOPIC_MEMORY_CHARS, readRulesSection, reconcileTopicIndex, syncRuntimeSettingsFromMemoryMd } from "../cue/workspace-memory";

const INDEX = "cue:ws:index";
const MIGRATED = "cue:ws:v2_migrated";
const slugPattern = /^memories\/([a-z0-9][a-z0-9-]{1,47})\.md$/;
type Metadata = Omit<CueWorkspaceFileRecord, "content">;
const slugOf = (path: string) => slugPattern.exec(path)?.[1];
export const workspacePath = (path: string) => path === "SOUL.md" || path === "MEMORY.md" || !!slugOf(path);
const storageKey = (path: string) => slugOf(path) ? `cue:ws:mem:${slugOf(path)}` : `cue:ws:root:${path.slice(0, -3).toLowerCase()}`;
const contentHash = (text: string) => createHash("sha256").update(text).digest("hex");
const roots = defaultWorkspace();

export function readWorkspaceProjection(settings: Map<string, string>) {
  const index = JSON.parse(settings.get(INDEX) ?? "[]") as Metadata[];
  if (!Array.isArray(index)) throw new Error("Invalid workspace index");
  return new Map(index.filter(item => typeof item?.path === "string" && workspacePath(item.path)).flatMap(item => {
    const content = settings.get(storageKey(item.path));
    return content === undefined ? [] : [[item.path, { meta: item, content }] as const];
  }));
}

export function workspacePayload(path: string, content: string, locked = false): WorkspacePayload {
  return { path, content, contentHash: contentHash(content), ...(slugOf(path) ? { locked } : {}) };
}

export function applyWorkspaceProjection(settings: Map<string, string>, changes: readonly {
  path: string; payload: WorkspacePayload | null; updatedAt: string;
}[], conflicts: readonly WorkspaceConflict[]) {
  if (!changes.length && !conflicts.length) return;
  const files = readWorkspaceProjection(settings);
  const priorRoot = files.get("MEMORY.md")?.content ?? "";
  const priorRules = readRulesSection(priorRoot);
  let retired = false;
  for (const { path, payload, updatedAt } of changes) {
    if (!workspacePath(path) || (payload && (payload.path !== path || contentHash(payload.content) !== payload.contentHash))) {
      throw new Error("Invalid synced workspace file");
    }
    const previous = files.get(path);
    if (previous && slugOf(path) && previous.content !== payload?.content) retired = true;
    if (payload) {
      write(path, payload.content, updatedAt);
      if (slugOf(path) && typeof payload.locked === "boolean") {
        const meta = files.get(path)!.meta;
        if (meta.locked !== payload.locked) {
          delete meta.editStamp;
          meta.updatedAt = updatedAt;
          meta.locked = payload.locked;
        }
      }
    }
    else files.delete(path);
  }
  for (const conflict of conflicts) {
    let path = conflict.conflictCopyPath;
    if (!slugOf(path)) continue;
    const existing = files.get(path);
    if (existing?.content === conflict.losingContent) continue;
    if (existing) {
      // Two successive conflicts by the same device share the requested name.
      // Keep both branches without replacing a user-created file.
      const stem = slugOf(path)!.slice(0, 30);
      const suffix = contentHash(conflict.losingContent).slice(0, 12);
      path = `memories/${stem}-${suffix}.md`;
      if (files.has(path)) continue;
    }
    write(path, conflict.losingContent, new Date(Number(conflict.losingHlc.slice(0, 15))).toISOString());
  }
  const memory = files.get("MEMORY.md");
  if (memory) {
    const topics = [...files.values()].filter(file => file.meta.kind === "memory").map(({ meta }) => meta);
    // A phone can update a topic and its title in the same encrypted batch.
    // Do not reinsert the old summary when projecting the new index.
    if (changes.some(change => change.path === "MEMORY.md")) {
      for (const meta of topics) {
        const label = cueTopicMetadata(memory.content, meta.path);
        if (label) Object.assign(meta, label, { summary: label.subtitle });
      }
    }
    const content = reconcileTopicIndex(memory.content, topics);
    if (content !== memory.content) write("MEMORY.md", content, memory.meta.updatedAt);
    const facts = (text: string) => cuePreferences([{ path: "MEMORY.md", content: text, revision: "" }])
      .map(p => p.kind + ":" + p.text);
    const retained = new Set(facts(content));
    if (retired || facts(priorRoot).some(p => !retained.has(p))) {
      files.get("MEMORY.md")!.meta.forgottenThrough = new Date().toISOString();
      settings.delete(CUE_SLEEP_UNDO);
    }
    // A self-echo or a change in taste must not publish default acquisition settings.
    if (changes.some(change => change.path === "MEMORY.md") && readRulesSection(content) !== priorRules) {
      for (const [key, value] of Object.entries(syncRuntimeSettingsFromMemoryMd(content))) settings.set(key, value);
    }
  }
  for (const old of readWorkspaceProjection(settings).keys()) if (!files.has(old)) settings.delete(storageKey(old));
  for (const [path, file] of files) settings.set(storageKey(path), file.content);
  settings.set(INDEX, JSON.stringify([...files.values()].map(({ meta }) => meta)));
  settings.set(MIGRATED, "1");

  function write(path: string, content: string, updatedAt: string | null) {
    const prior = files.get(path)?.meta;
    const root = roots.find(file => file.path === path);
    const slug = slugOf(path) ?? path.slice(0, -3).toLowerCase();
    const title = content.match(/^# (.+)$/m)?.[1]?.trim().slice(0, 80) || slug;
    const base: Metadata = { path, slug, title: root?.title ?? title, subtitle: root?.subtitle ?? "", summary: root?.summary ?? "",
      kind: root ? "root" : "memory", builtin: !!root, resettable: !!root, deletable: !root,
      maxChars: root?.maxChars ?? MAX_TOPIC_MEMORY_CHARS, locked: false, updatedAt, readToken: "" };
    const meta = { ...base, ...prior, updatedAt, readToken: readTokenFor(content) };
    if (prior?.readToken !== meta.readToken) {
      delete meta.editStamp;
      delete meta.recallVotes;
    } else {
      // A sync echo is not a new endorsement, edit, or undo invalidation.
      meta.updatedAt = prior.updatedAt;
    }
    files.set(path, { content, meta });
  }
}
