import { createHash } from "node:crypto";
import type { WorkflowRepository } from "@media-track/workflow";
import { z } from "zod";
import { isDemoMode } from "../demo-mode";
import { CUE_SKILL_SLUGS, type CueWorkspaceFileRecord } from "./shared";
import { CUE_SKILL_SPECS, MUSE_BRAIN_DOC_SPECS } from "./workspace-templates";
import {
  detectDefeatistSkillCapture,
  detectProfileInjectionPatterns,
  sanitizeProfileMarkdown,
  TAINTED_WRITE_BLOCK_REASON,
} from "./workspace-safety";
import {
  AVOID,
  PROFILE,
  RULES,
  DEFAULT_MEMORY,
  demoteEmbeddedHeadings,
  preserveRulesOnMemoryReset,
  reconcileTopicIndex,
  addSectionText,
  applyAcquisitionChange,
  syncRuntimeSettingsFromMemoryMd,
  validAcquisitionFields,
  workspaceMemoryLines,
  type AcquisitionChange,
} from "./workspace-memory";

export type { CueWorkspaceFileRecord } from "./shared";
export { syncRuntimeSettingsFromMemoryMd } from "./workspace-memory";
export type WorkspaceRepo = Pick<WorkflowRepository, "getAccountSetting" | "setAccountSetting"> &
  Partial<Pick<WorkflowRepository, "listUserMemories" | "getSetting" | "compareAndSetAccountSettingsBatch">>;
type File = CueWorkspaceFileRecord;
type Meta = Omit<File, "content">;
const INDEX = "cue:ws:index";
const MIGRATED = "cue:ws:v2_migrated";
const PATH = /^(memories|skills)\/([a-z0-9][a-z0-9-]{1,47})\.md$/;
const BARE = /^[a-z0-9][a-z0-9-]{1,47}(?:\.md)?$/;
export const readTokenFor = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const validPath = (p: string) => p === "SOUL.md" || p === "MEMORY.md" || PATH.test(p);
const storageKey = (f: Meta) => `cue:ws:${f.kind === "memory" ? "mem" : f.kind}:${f.slug}`;
const metadata = ({ content: _content, ...rest }: File): Meta => rest;
function makeFile(path: string, title: string, subtitle: string, content: string, builtin: boolean): File {
  const match = PATH.exec(path);
  const kind = !match ? "root" : match[1] === "skills" ? "skill" : "memory";
  return {
    path,
    title,
    subtitle,
    summary: subtitle,
    kind,
    slug: match?.[2] ?? path.slice(0, -3).toLowerCase(),
    content,
    builtin,
    resettable: builtin,
    deletable: !builtin,
    maxChars: path === "SOUL.md" ? 4000 : kind === "skill" ? 8000 : 6000,
    updatedAt: null,
    locked: false,
    readToken: readTokenFor(content),
  };
}
export function defaultWorkspace(): File[] {
  const soul = MUSE_BRAIN_DOC_SPECS.soul;
  return [
    makeFile("SOUL.md", soul.title, soul.subtitle, soul.defaultContent, true),
    makeFile(
      "MEMORY.md",
      "记忆总纲",
      "核心观影画像、口味避雷、选源免打扰规则与专题索引",
      DEFAULT_MEMORY,
      true,
    ),
    ...CUE_SKILL_SLUGS.map((slug) => {
      const s = CUE_SKILL_SPECS[slug];
      return makeFile(`skills/${slug}.md`, s.title, s.subtitle, s.defaultContent, true);
    }),
  ];
}
function byPath(a: Meta, b: Meta) {
  const rank = (f: Meta) =>
    f.path === "SOUL.md" ? 0 : f.path === "MEMORY.md" ? 1 : f.kind === "memory" ? 2 : 3;
  return rank(a) - rank(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
function unpack(raw: string | null): { content: string; locked: boolean; updatedAt: string | null } {
  if (!raw) return { content: "", locked: false, updatedAt: null };
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === "object")
      return {
        content: typeof data.content === "string" ? data.content : "",
        locked: data.locked === true,
        updatedAt: typeof data.updatedAt === "string" ? (data.updatedAt as string) : null,
      };
  } catch {
    /* v1 also stored plain Markdown */
  }
  return { content: raw, locked: false, updatedAt: null };
}
function withContent(file: File, content: string, updatedAt: string | null) {
  return { ...file, content, updatedAt, readToken: readTokenFor(content) };
}
const unauthenticated = (id: string) => !id || id === "acct_unauthenticated";

async function importLegacy(repo: WorkspaceRepo, id: string, demo: boolean) {
  const files = defaultWorkspace();
  if (unauthenticated(id)) return files;
  const get = (key: string) => (demo ? Promise.resolve(null) : repo.getAccountSetting(id, key));
  async function inherited(key: string) {
    const own = await get(key);
    if (own || (own === "" && key === "selection_preference")) return own;
    return !demo && repo.getSetting ? await repo.getSetting(key) : null;
  }
  const [soul, user, proactive, tools, lang, selection, quality, memories, skills] = await Promise.all([
    get("muse:brain:soul").then(unpack),
    get("muse:brain:user").then(unpack),
    get("muse:brain:proactive").then(unpack),
    get("muse:brain:tools").then(unpack),
    inherited("preferred_language"),
    inherited("selection_preference"),
    inherited("quality_preference"),
    repo.listUserMemories?.(id) ?? [],
    Promise.all(CUE_SKILL_SLUGS.map((s) => get(`cue:skill:${s}`).then(unpack))),
  ]);
  if (soul.content.trim()) files[0] = withContent(files[0]!, soul.content, soul.updatedAt);
  skills.forEach((s, i) => {
    const file = files[i + 2]!;
    files[i + 2] = { ...withContent(file, s.content || file.content, s.updatedAt), locked: s.locked };
  });
  let md = applyAcquisitionChange(DEFAULT_MEMORY, {
    preferredLanguage: lang || undefined,
    selectionPreference: selection || undefined,
    qualityWatchMode: quality === "high" ? "4k" : quality === "medium" ? "1080p" : undefined,
  });
  if (proactive.content.trim() && proactive.content !== MUSE_BRAIN_DOC_SPECS.proactive.defaultContent) {
    md =
      md.replace(/\n- 免打扰与安静时段：[^\n]+/, "") +
      `\n\n${demoteEmbeddedHeadings(proactive.content.trim())}`;
  }
  const chunks: Array<[string, string]> = [];
  if (user.content.trim() && user.content !== MUSE_BRAIN_DOC_SPECS.user.defaultContent)
    chunks.push([PROFILE, demoteEmbeddedHeadings(user.content.trim())]);
  const defaultToolLines = new Set(
    MUSE_BRAIN_DOC_SPECS.tools.defaultContent.split("\n").map((l) => l.trim()),
  );
  const customToolRules = tools.content
    .split("\n")
    .filter((l) => l.trim() && !defaultToolLines.has(l.trim()) && !/^#/.test(l.trim()))
    .flatMap((l) => l.split(/[；;]/))
    .map((l) => l.replace(/^\s*[-*•·]\s*/, "").trim())
    .filter(
      (l) =>
        l &&
        !/主力观影设备|日常桌面观影|观影设备|待补充|\bMac\b|\biPad\b|电视|投影|Apple\s*TV|Infuse|IINA|PotPlayer|\bmpv\b|播放器/i.test(
          l,
        ),
    );
  if (customToolRules.length)
    chunks.push([RULES, customToolRules.map((l) => `- ${l}`).join("\n")]);
  for (const m of memories)
    if (!/^device:/i.test(m.key) && m.content.trim())
      chunks.push([
        m.key.startsWith("avoid:") ? AVOID : m.key.startsWith("language:") ? RULES : PROFILE,
        `- ${m.content}`,
      ]);
  // Large v1 profiles spill into topic files; never silently truncate a preference to fit MEMORY.md.
  let overflow = "";
  let page = 0;
  function finishPage() {
    if (!overflow) return;
    if (++page > 32) throw new Error("旧记忆超出工作区容量；已保留全部原始数据");
    files.push(
      makeFile(
        `memories/imported-${page}.md`,
        `迁移的观影笔记 ${page}`,
        "原档案中的常驻偏好与避雷",
        overflow.trim(),
        false,
      ),
    );
    overflow = "";
  }
  for (const [heading, text] of chunks) {
    const next = addSectionText(md, heading, text);
    if (next.length <= 5000 && !overflow) md = next;
    else {
      const entry = `\n## ${heading}\n${text}\n`;
      if (overflow.length + entry.length > 6000) finishPage();
      overflow += entry;
    }
  }
  finishPage();
  if (page)
    md +=
      "\n\n## 专题索引\n" +
      files
        .filter((f) => f.kind === "memory")
        .map((f) => `- ${f.path}`)
        .join("\n");
  files[1] = withContent(
    files[1]!,
    md,
    md === DEFAULT_MEMORY ? null : user.updatedAt || proactive.updatedAt || memories[0]?.updatedAt || null,
  );
  if (files.some((f) => f.content.length > f.maxChars)) throw new Error("迁移文件超过容量；原始数据未改动");
  return files.sort(byPath);
}

// Serialize local reads/imports/mutations. The index CAS also fences other web processes.
const pending = new Map<string, Promise<unknown>>();
async function serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const next = (pending.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
  pending.set(id, next);
  try {
    return await next;
  } finally {
    if (pending.get(id) === next) pending.delete(id);
  }
}
type Entries = Record<string, string>;
export class UnsafeLegacyWorkspaceError extends Error {
  constructor(path: string) {
    super(`旧档案 ${path} 含有不允许的控制指令或故障记录；已保留原始数据，未执行迁移。`);
  }
}
async function commit(
  repo: WorkspaceRepo,
  id: string,
  before: string | null,
  entries: Entries,
  files: Meta[],
) {
  // Legacy rows predate the guards. Never promote a poisoned v1 document into
  // the system prefix (or mark a partial import as complete). Fail loudly; the
  // original records stay intact, and a user replacement can repair that path.
  if (before === null)
    for (const file of files) {
      const body = entries[storageKey(file)] ?? "";
      if (detectProfileInjectionPatterns(body) || detectDefeatistSkillCapture(body))
        throw new UnsafeLegacyWorkspaceError(file.path);
    }
  const index = JSON.stringify(files.sort(byPath));
  const batch = Object.entries({ ...entries, [INDEX]: index }).map(([key, value]) => ({ key, value }));
  if (!repo.compareAndSetAccountSettingsBatch) throw new Error("工作区需要支持原子写入的仓库");
  return repo.compareAndSetAccountSettingsBatch(id, INDEX, before, batch);
}
async function state(repo: WorkspaceRepo, id: string) {
  const demo = isDemoMode();
  const readonly = demo || unauthenticated(id);
  const marker = readonly ? null : await repo.getAccountSetting(id, MIGRATED);
  const before = marker ? await repo.getAccountSetting(id, INDEX) : null;
  if (marker && !before) throw new Error("工作区索引缺失");
  const initial = before ? [] : await importLegacy(repo, id, demo);
  const meta: Meta[] = before ? JSON.parse(before) : initial.map(metadata);
  const entries: Entries = {};
  if (!before && !readonly) {
    for (const f of initial) entries[storageKey(f)] = f.content;
    entries["muse:brain:proactive"] = syncRuntimeSettingsFromMemoryMd(
      initial.find((f) => f.path === "MEMORY.md")!.content,
    )["muse:brain:proactive"];
    entries[MIGRATED] = "1";
  }
  return {
    before,
    meta,
    entries,
    readonly,
    async materialize(f: Meta): Promise<File> {
      const content = !before
        ? initial.find((r) => r.path === f.path)!.content
        : await repo.getAccountSetting(id, storageKey(f));
      if (content === null || readTokenFor(content) !== f.readToken)
        throw new Error("工作区版本已变化，请重试");
      return { ...f, content };
    },
  };
}
async function readWorkspace(
  repo: WorkspaceRepo,
  id: string,
  include: (f: Meta) => boolean,
): Promise<File[]> {
  return serial(id, async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const s = await state(repo, id);
        if (!s.before && !s.readonly && !(await commit(repo, id, null, s.entries, s.meta))) {
          const migrated = await state(repo, id);
          return await Promise.all(
            migrated.meta.map((f) => (include(f) ? migrated.materialize(f) : { ...f, content: "" })),
          );
        }
        return await Promise.all(s.meta.map((f) => (include(f) ? s.materialize(f) : { ...f, content: "" })));
      } catch (err) {
        if (attempt < 2 && err instanceof Error && err.message === "工作区版本已变化，请重试") {
          continue;
        }
        throw err;
      }
    }
    throw new Error("工作区版本已变化，请重试");
  });
}
export function legacyMemoryRecords(files: File[], accountId: string) {
  return workspaceMemoryLines(files).map(({ key: prefix, file, content, rawLine }) => {
    const key = `${prefix}:${readTokenFor(file.path + "\n" + rawLine)}`;
    return {
      accountId,
      id: `${accountId}:${key}`,
      key,
      content,
      rawLine,
      path: file.path,
      readToken: file.readToken,
      updatedAt: file.updatedAt ?? "",
    };
  });
}
export const loadCueWorkspace = (repo: WorkspaceRepo, id: string) => readWorkspace(repo, id, () => true);
export const loadCueWorkspaceMemories = (repo: WorkspaceRepo, id: string) =>
  readWorkspace(repo, id, (f) => f.path === "MEMORY.md" || f.kind === "memory");
export async function clearWorkspaceMemories(repo: WorkspaceRepo, id: string) {
  return serial(id, async () => {
    if (isDemoMode() || unauthenticated(id)) throw new Error("工作区只读");
    const s = await state(repo, id);
    const defaultRoot = defaultWorkspace().find((f) => f.path === "MEMORY.md")!;
    const existingMeta = s.meta.find((f) => f.path === "MEMORY.md");
    const existingRoot = existingMeta ? await s.materialize(existingMeta) : defaultRoot;
    const preservedContent = preserveRulesOnMemoryReset(existingRoot.content);
    const root = withContent(
      defaultRoot,
      preservedContent,
      preservedContent === DEFAULT_MEMORY ? null : existingRoot.updatedAt,
    );
    const entries: Entries = {
      ...s.entries,
      ...syncRuntimeSettingsFromMemoryMd(root.content),
      [storageKey(root)]: root.content,
    };
    for (const f of s.meta.filter((f) => f.kind === "memory")) entries[storageKey(f)] = "";
    const keep = s.meta.filter((f) => f.path !== root.path && f.kind !== "memory");
    if (!(await commit(repo, id, s.before, entries, [...keep, metadata(root)])))
      throw new Error("工作区版本已变化，请重试");
  });
}
export const loadCueWorkspacePrefix = (repo: WorkspaceRepo, id: string) =>
  readWorkspace(repo, id, (f) => f.kind === "root");
export const ensureCueWorkspaceMigrated = async (repo: WorkspaceRepo, id: string) => {
  await readWorkspace(repo, id, () => false);
};
export async function viewCueFile(repo: WorkspaceRepo, id: string, path: string) {
  const hint = path.trim();
  const bare = BARE.test(hint);
  const matches = (f: Meta) => f.path === hint || (bare && f.slug === hint.replace(/\.md$/, ""));
  const files = await readWorkspace(repo, id, matches);
  const found = files.filter(matches);
  if (found.length === 1) return { ok: true as const, ...found[0]! };
  return {
    ok: false as const,
    reason: validPath(hint) || (bare && !found.length) ? "not_found" : "invalid_path",
    availablePaths: files.map((f) => f.path),
  };
}

export const ManageCueFileSchema = z.object({
  path: z.string().max(64),
  op: z.enum(["create", "patch", "write", "delete"]),
  readToken: z.string().optional(),
  title: z.string().optional(),
  subtitle: z.string().optional(),
  content: z.string().optional(),
  oldString: z.string().optional(),
  newString: z.string().optional(),
});
type Input = z.infer<typeof ManageCueFileSchema>;
interface Context {
  expectedThreadEpoch?: string | null | undefined;
  user?: boolean;
  allowSoul?: boolean;
  allowDelete?: boolean;
  tainted?: () => boolean;
  signal?: AbortSignal;
  nowIso?: string | undefined;
}
type Action = Omit<Input, "op"> & {
  op: Input["op"] | "reset" | "lock";
  locked?: boolean;
  transform?: (content: string) => string;
};
const failure = (reason: string) => ({ ok: false as const, blocked: true as const, reason });
async function mutate(repo: WorkspaceRepo, id: string, input: Action, ctx: Context) {
  const check = () => (ctx.tainted?.() ? TAINTED_WRITE_BLOCK_REASON : ctx.signal?.aborted ? "aborted" : null);
  return serial(id, async () => {
    const blocked = check();
    if (blocked) return failure(blocked);
    if (unauthenticated(id) || isDemoMode()) return failure("read_only");
    const { path, op } = input;
    if (!validPath(path)) return failure("invalid_path");
    if (path === "SOUL.md" && !(ctx.user || ctx.allowSoul)) return failure("forbidden_doc");
    const s = await state(repo, id);
    const existing = s.meta.find((f) => f.path === path);
    const old = existing && (await s.materialize(existing));
    if (op === "create" && old) return failure("already_exists");
    if (!old && input.readToken !== undefined) return failure("stale_token");
    if (!old && op !== "create" && !(ctx.user && op === "write")) return failure("not_found");
    if (old?.locked && op !== "lock") return failure("locked");
    if (
      old &&
      !input.transform &&
      (!ctx.user || input.readToken !== undefined) &&
      old.readToken !== input.readToken
    )
      return failure("stale_token");
    const base = old ?? makeFile(path, input.title ?? PATH.exec(path)![2]!, input.subtitle ?? "", "", false);
    if (!old && s.meta.filter((f) => f.kind === base.kind).length >= (base.kind === "skill" ? 24 : 32))
      return failure("file_limit");
    let next = { ...base };
    if (
      (op === "delete" && (base.builtin || ctx.allowDelete === false)) ||
      (op === "reset" && !base.builtin) ||
      (op === "lock" && base.kind !== "skill")
    )
      return failure("forbidden_op");
    if (op === "reset") next = defaultWorkspace().find((f) => f.path === path)!;
    else if (op === "lock") next.locked = Boolean(input.locked);
    else if (op !== "delete") {
      let content = input.transform ? input.transform(base.content) : input.content;
      if (op === "patch") {
        const { oldString, newString } = input;
        if (!oldString?.trim() || typeof newString !== "string") return failure("invalid_patch");
        const i = base.content.indexOf(oldString);
        if (i < 0) return failure("patch_not_found");
        if (i !== base.content.lastIndexOf(oldString)) return failure("patch_not_unique");
        content = base.content.slice(0, i) + newString + base.content.slice(i + oldString.length);
      }
      content = sanitizeProfileMarkdown((content ?? "").replace(/\r\n?/g, "\n"));
      if (!content) return failure("too_short");
      if (content.length > base.maxChars) return failure("too_long");
      if (
        base.kind === "root" &&
        op === "write" &&
        !ctx.user &&
        base.content.length >= 120 &&
        content.length < 0.3 * base.content.length &&
        base.content !== defaultWorkspace().find((f) => f.path === path)?.content
      )
        return failure("excessive_shrinkage");
      if (base.kind !== "root") {
        next.title = input.title?.trim() ?? next.title;
        next.subtitle = next.summary = input.subtitle?.trim() ?? next.subtitle;
        if (
          !next.title ||
          next.title.length > 80 ||
          next.subtitle.length > 100 ||
          /[\r\n\p{Cc}\p{Cf}]/u.test(next.title + next.subtitle)
        )
          return failure("invalid_metadata");
      }
      const inspected = [next.title, next.subtitle, content].join("\n");
      if (detectProfileInjectionPatterns(inspected)) return failure("injection_blocked");
      if (detectDefeatistSkillCapture(inspected)) return failure("do_not_capture");
      next = withContent(next, content, ctx.nowIso ?? new Date().toISOString());
    }
    const topicPaths = s.meta.filter((f) => f.kind === "memory" && f.path !== path).map((f) => f.path);
    if (next.kind === "memory" && op !== "delete") topicPaths.push(path);
    if (path === "MEMORY.md") {
      next = withContent(next, reconcileTopicIndex(next.content, topicPaths), next.updatedAt);
      if (next.content.length > next.maxChars) return failure("too_long");
      if (!validAcquisitionFields(next.content)) return failure("invalid_selection_preference");
    }
    const entries = { ...s.entries, [storageKey(next)]: op === "delete" ? "" : next.content };
    if (path === "MEMORY.md") Object.assign(entries, syncRuntimeSettingsFromMemoryMd(next.content));
    const after = s.meta.filter((f) => f.path !== path);
    if (op !== "delete") after.push(metadata(next));
    if (next.kind === "memory" && (!old || op === "delete")) {
      const i = after.findIndex((f) => f.path === "MEMORY.md");
      const root = await s.materialize(after[i]!);
      const content = reconcileTopicIndex(root.content, topicPaths, op === "delete" ? path : undefined);
      if (content.length > root.maxChars) return failure("index_full");
      after[i] = metadata(withContent(root, content, ctx.nowIso ?? new Date().toISOString()));
      Object.assign(entries, syncRuntimeSettingsFromMemoryMd(content), { [storageKey(root)]: content });
    }
    if (
      ctx.expectedThreadEpoch !== undefined &&
      (await repo.getAccountSetting(id, "muse:thread_epoch")) !== ctx.expectedThreadEpoch
    )
      return failure("thread_changed");
    const finalBlock = check();
    if (finalBlock) return failure(finalBlock);
    if (!(await commit(repo, id, s.before, entries, after))) return failure("stale_token");
    const verb = {
      create: "已新建",
      patch: "已更新",
      write: "已保存",
      delete: "已删除",
      reset: "已重置",
      lock: next.locked ? "已锁定" : "已解锁",
    }[op];
    const changedLine =
      path === "SOUL.md" && (op === "write" || op === "patch")
        ? next.content
            .split("\n")
            .find((line) => line.trim() && !line.startsWith("#") && !old?.content.includes(line))
            ?.replace(/^[-*]\s*/, "")
            .slice(0, 100)
        : undefined;
    return {
      ok: true as const,
      path,
      kind: next.kind,
      op,
      title: next.title,
      changeSummary: `${verb} ${path}${changedLine ? `：${changedLine}` : ""}`,
      readToken: next.readToken,
      updatedAt: next.updatedAt,
      file: next,
    };
  });
}
export const manageCueFile = (
  repo: WorkspaceRepo,
  id: string,
  input: Input,
  ctx: Omit<Context, "user"> = {},
) => mutate(repo, id, input, ctx);
export const editWorkspaceFromUser = (repo: WorkspaceRepo, id: string, input: Action, nowIso?: string) =>
  mutate(repo, id, input, { user: true, nowIso });
export const updateWorkspacePreferences = (
  repo: WorkspaceRepo,
  id: string,
  change: AcquisitionChange,
  tainted?: () => boolean,
) =>
  mutate(
    repo,
    id,
    { path: "MEMORY.md", op: "write", transform: (md) => applyAcquisitionChange(md, change) },
    { ...(tainted ? { tainted } : {}) },
  );
export async function mergeWorkspaceNotes(
  repo: WorkspaceRepo,
  id: string,
  notes: Array<{ key: string; content: string }>,
  expectedThreadEpoch?: string | null,
) {
  let insertedCount = 0;
  const result = await mutate(
    repo,
    id,
    {
      path: "MEMORY.md",
      op: "write",
      transform: (md) => {
        insertedCount = 0;
        const existingBullets = new Set(
          md
            .split("\n")
            .map((l) => l.replace(/^\s*[-*•·]\s*/, "").trim().toLowerCase())
            .filter(Boolean),
        );
        return notes.reduce((out, n) => {
          if (/^device:/i.test(n.key)) return out;
          const singleLine = n.content
            .replace(/[\r\n]+/g, " ")
            .replace(/^\s*[-*•·]\s*/, "")
            .trim()
            .slice(0, 240);
          if (
            !singleLine ||
            /^(?:字幕与语言偏好|默认画质偏好|画质与选源策略|自定义选源规则|免打扰与安静时段)[：:]/.test(
              singleLine,
            )
          ) {
            return out;
          }
          const normalized = singleLine.toLowerCase();
          if (existingBullets.has(normalized)) return out;
          existingBullets.add(normalized);
          insertedCount += 1;
          return addSectionText(
            out,
            n.key.startsWith("avoid:") ? AVOID : n.key.startsWith("language:") ? RULES : PROFILE,
            `- ${singleLine}`,
          );
        }, md);
      },
    },
    { expectedThreadEpoch },
  );
  return result.ok ? { ...result, insertedCount } : result;
}
