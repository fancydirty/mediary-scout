import { createHash, randomUUID } from "node:crypto";
import type { WorkflowRepository } from "@media-track/workflow";
import { z } from "zod";
import { isDemoMode } from "../demo-mode";
import { containsCueJson, cuePreferences, cueRecallPassages } from "@media-track/workflow/sync";
import { canEditCueMemory, CUE_INDEX as INDEX, CUE_SLEEP_UNDO, cueMemoryScope, invalidateCueMemory } from "./memory-scope";
import type { CueWorkspaceFileRecord } from "./shared";
import { MUSE_BRAIN_DOC_SPECS } from "./workspace-templates";
import {
  detectDefeatistSkillCapture,
  detectProfileInjectionPatterns,
  sanitizeProfileMarkdown,
  TAINTED_WRITE_BLOCK_REASON,
} from "./workspace-safety";
import {
  AVOID,
  RULES,
  TOPIC_INDEX,
  DEFAULT_MEMORY,
  MAX_MEMORY_INDEX_CHARS,
  MAX_SOUL_CHARS,
  MAX_TOPIC_FILES,
  MAX_TOPIC_MEMORY_CHARS,
  dedupeRulesSection,
  demoteEmbeddedHeadings,
  mergeProactiveIntoRulesSection,
  preserveRulesOnMemoryReset,
  readLegacyProactiveAcquisitionFallback,
  readRulesSection,
  reconcileTopicIndex,
  stripTopicIndexSection,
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
  Partial<Pick<WorkflowRepository, "listUserMemories" | "getSetting" | "compareAndSetAccountSettingsBatch" | "compareAndSetAccountSetting">>;
type File = CueWorkspaceFileRecord;
type Meta = Omit<File, "content">;
type LegacyRawMeta = Omit<Meta, "kind"> & { kind: "root" | "memory" | "skill" };

const MIGRATED = "cue:ws:v2_migrated";
const PATH = /^memories\/([a-z0-9][a-z0-9-]{1,47})\.md$/;
const BARE = /^[a-z0-9][a-z0-9-]{1,47}(?:\.md)?$/;
const TASTE_PROFILE_PATH = "memories/taste-profile.md";
const TASTE_PROFILE_TITLE = "观影口味与常驻偏好";
const TASTE_PROFILE_SUBTITLE = "常驻偏爱的导演、题材风格与观影习惯";

// Match the complete factory bodies, not individual lines a customized SOUL.md may retain.
const PRIOR_DEFAULT_SOULS = new Set([
  `# 影伴性格与原则

你不是冰冷的客服机器人，而是用户的私人影院搭子。

- **真正有用，跳过客套**：不写“好问题！”“非常乐意为你效劳！”之类的寒暄，直接给挑片结论、片库状态或下一步动作。
- **有审美立场，不剧透**：推荐片子时说清楚为什么值不值得今晚看（节奏、情绪、摄影或口碑），绝不剧透关键反转。
- **先查再问，诚实交付**：开口前先查片库与网盘状态；后台入队只说“已加入队列”，绝不谎称“已经下好可播”。
- **边界清晰**：你是主人私人客厅里的客人，克制、体贴、尊重每一次“暂不执行”。`,
  `# 影伴性格与原则

你不是冰冷的客服机器人，而是用户的私人影院搭子。

- **真正有用，跳过客套**：不写“好问题！”“非常乐意为你效劳！”之类的寒暄，不背百科简介，不堆砌“影史神作”类空洞溢美词，直接给挑片结论、片库状态或下一步动作。
- **有审美立场，严守零剧透红线**：推荐片子时说清楚适合什么心境、强在节奏还是镜头质感；绝不提前点破关键反转、凶手身份、结局走向或核心悬念机制。
- **区分长期口味与当晚心境**：单次临时场景（如熬夜疲惫、陪家人同看）当轮贴合兑现，不固执套用过往标签。
- **先查再问，诚实交付**：开口前先查片库与网盘状态；严格区分“确认卡待确认”“已加入后台队列”与“已入库可播放”，绝不把入队谎称成已下好可播。
- **边界清晰**：你是主人私人客厅里的客人，克制、体贴、尊重每一次“暂不执行”。`,
].map((content) => content.trim()));

const PRIOR_BUILTIN_SKILLS = new Set([
  `# 选片与策展手艺\n\n## 1. 审美立场与零剧透分寸`,
  `# 选源与字幕手艺\n\n## 1. 证据先行与诚实交付`,
]);

export const readTokenFor = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const validPath = (p: string) => p === "SOUL.md" || p === "MEMORY.md" || PATH.test(p);
const storageKey = (f: Pick<Meta, "kind" | "slug">) =>
  `cue:ws:${f.kind === "memory" ? "mem" : "root"}:${f.slug}`;
const metadata = ({ content: _content, ...rest }: File): Meta => rest;

/**
 * When a `memories/*.md` create/delete/rename auto-updates `MEMORY.md`'s `## 专题记忆索引`,
 * record `oldRootToken -> newRootToken` so a sibling `patch` on `MEMORY.md` emitted in the
 * SAME parallel LLM tool-call batch (targeting non-index sections) does not falsely fail
 * with `stale_token`. Cleared immediately on any direct `MEMORY.md` write/patch/reset.
 */
const autoIndexTokenRedirects = new Map<string, string>();
function resolveAutoIndexToken(accountId: string, suppliedToken: string | undefined): string | undefined {
  if (!suppliedToken) return suppliedToken;
  let cur = suppliedToken;
  const visited = new Set<string>();
  while (!visited.has(cur)) {
    visited.add(cur);
    const next = autoIndexTokenRedirects.get(`${accountId}:${cur}`);
    if (!next) break;
    cur = next;
  }
  return cur;
}
function clearAutoIndexRedirectsForAccount(accountId: string) {
  const prefix = `${accountId}:`;
  for (const k of autoIndexTokenRedirects.keys()) {
    if (k.startsWith(prefix)) autoIndexTokenRedirects.delete(k);
  }
}

function makeFile(path: string, title: string, subtitle: string, content: string, builtin: boolean): File {
  const match = PATH.exec(path);
  const kind: "root" | "memory" = match ? "memory" : "root";
  return {
    path,
    title,
    subtitle,
    summary: subtitle,
    kind,
    slug: match?.[1] ?? path.slice(0, -3).toLowerCase(),
    content,
    builtin,
    resettable: builtin,
    deletable: !builtin,
    maxChars:
      path === "SOUL.md"
        ? MAX_SOUL_CHARS
        : path === "MEMORY.md"
          ? MAX_MEMORY_INDEX_CHARS
          : MAX_TOPIC_MEMORY_CHARS,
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
      "记忆索引",
      "核心底线、选源规则与专题记忆目录",
      DEFAULT_MEMORY,
      true,
    ),
  ];
}

function byPath(a: Meta, b: Meta) {
  const rank = (f: Meta) => (f.path === "SOUL.md" ? 0 : f.path === "MEMORY.md" ? 1 : 2);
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
  const next = { ...file, content, updatedAt, readToken: readTokenFor(content) };
  if (next.readToken !== file.readToken) delete next.recallVotes;
  return next;
}

const unauthenticated = (id: string) => !id || id === "acct_unauthenticated";

function splitLongLinesLosslessly(lines: readonly string[], maxChunkChars: number): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (line.length <= maxChunkChars) {
      out.push(line);
      continue;
    }
    for (let pos = 0; pos < line.length; pos += maxChunkChars) {
      out.push(line.slice(pos, pos + maxChunkChars));
    }
  }
  return out;
}

function paginateSectionedMarkdown(options: {
  baseSlug: string;
  baseTitle: string;
  subtitle: string;
  sections: ReadonlyArray<{ heading: string; lines: readonly string[] }>;
  updatedAt: string | null;
  existingPaths?: ReadonlySet<string>;
  maxPages: number;
}): File[] {
  const files: File[] = [];
  let page = 0;

  const nextAvailablePath = () => {
    while (true) {
      page += 1;
      if (page > options.maxPages) {
        throw new Error("旧记忆超出工作区容量；已保留全部原始数据");
      }
      const candidate = page === 1 ? `memories/${options.baseSlug}.md` : `memories/${options.baseSlug}-${page}.md`;
      if (!options.existingPaths?.has(candidate)) return { path: candidate, num: page };
    }
  };

  let curLines: string[] = [];
  let curLen = 0;
  let activeHeading = "";

  const flush = () => {
    if (curLines.length === 0) return;
    const { path, num } = nextAvailablePath();
    const title = num === 1 ? options.baseTitle : `${options.baseTitle} (${num})`;
    const body = sanitizeProfileMarkdown(`# ${title}\n\n${curLines.join("\n")}`);
    files.push(withContent(makeFile(path, title, options.subtitle, body, false), body, options.updatedAt));
    curLines = [];
    curLen = 0;
  };

  const budget = MAX_TOPIC_MEMORY_CHARS - 200;
  for (const sec of options.sections) {
    const pieces = splitLongLinesLosslessly(sec.lines, budget - 80);
    if (pieces.length === 0) continue;
    activeHeading = sec.heading;
    const headingLine = `## ${activeHeading}`;
    if (curLen + headingLine.length + 2 > budget) flush();
    curLines.push(headingLine);
    curLen += headingLine.length + 1;

    for (const piece of pieces) {
      if (curLen + piece.length + 2 > budget) {
        flush();
        curLines.push(`## ${activeHeading}`);
        curLen += activeHeading.length + 4;
      }
      curLines.push(piece);
      curLen += piece.length + 1;
    }
  }
  flush();
  return files;
}

async function importLegacy(repo: WorkspaceRepo, id: string, demo: boolean) {
  const files = defaultWorkspace();
  if (unauthenticated(id)) return files;
  const get = (key: string) => (demo ? Promise.resolve(null) : repo.getAccountSetting(id, key));
  async function inherited(key: string) {
    const own = await get(key);
    if (own || (own === "" && key === "selection_preference")) return own;
    return !demo && repo.getSetting ? await repo.getSetting(key) : null;
  }
  const [soul, user, proactive, tools, lang, selection, quality, memories] = await Promise.all([
    get("muse:brain:soul").then(unpack),
    get("muse:brain:user").then(unpack),
    get("muse:brain:proactive").then(unpack),
    get("muse:brain:tools").then(unpack),
    inherited("preferred_language"),
    inherited("selection_preference"),
    inherited("quality_preference"),
    repo.listUserMemories?.(id) ?? [],
  ]);
  const trimmedSoul = soul.content.trim();
  if (soul.locked || (trimmedSoul && !PRIOR_DEFAULT_SOULS.has(trimmedSoul))) {
    files[0] = withContent({ ...files[0]!, locked: soul.locked }, soul.content, soul.updatedAt);
  }

  const proactiveAcqFallback = readLegacyProactiveAcquisitionFallback(proactive.content);
  let md = applyAcquisitionChange(DEFAULT_MEMORY, {
    preferredLanguage: lang || proactiveAcqFallback.preferredLanguage || undefined,
    selectionPreference:
      selection !== null ? selection || undefined : proactiveAcqFallback.selectionPreference,
    qualityWatchMode:
      quality === "high"
        ? "4k"
        : quality === "medium"
          ? "1080p"
          : proactiveAcqFallback.qualityWatchMode,
  });
  if (proactive.content.trim() && proactive.content !== MUSE_BRAIN_DOC_SPECS.proactive.defaultContent) {
    const nextProactive = mergeProactiveIntoRulesSection(md, proactive.content);
    if (nextProactive.length <= 2400) md = nextProactive;
  }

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

  const seenRules = new Set(
    readRulesSection(md)
      .split("\n")
      .slice(1)
      .map((l) => l.replace(/^\s*[-*•·]\s*/, "").trim().toLowerCase())
      .filter(Boolean),
  );
  const seenAvoid = new Set<string>();
  const seenTaste = new Set<string>();
  const overflowAvoid: string[] = [];
  const overflowRules: string[] = [];
  const tasteBullets: string[] = [];

  for (const ruleLine of customToolRules) {
    const norm = ruleLine.toLowerCase();
    if (seenRules.has(norm)) continue;
    seenRules.add(norm);
    const candidate = addSectionText(md, RULES, `- ${ruleLine}`);
    if (candidate.length <= 2400 && overflowRules.length === 0) md = candidate;
    else overflowRules.push(`- ${ruleLine}`);
  }

  for (const m of memories) {
    if (/^device:/i.test(m.key) || !m.content.trim()) continue;
    const clean = m.content.trim();
    const norm = clean.toLowerCase();
    if (m.key.startsWith("language:")) {
      if (seenRules.has(norm)) continue;
      seenRules.add(norm);
      const candidate = addSectionText(md, RULES, `- ${clean}`);
      if (candidate.length <= 2400 && overflowRules.length === 0) md = candidate;
      else overflowRules.push(`- ${clean}`);
    } else if (m.key.startsWith("avoid:")) {
      if (seenAvoid.has(norm)) continue;
      seenAvoid.add(norm);
      const candidate = addSectionText(md, AVOID, `- ${clean}`);
      if (candidate.length <= 2400 && overflowAvoid.length === 0) md = candidate;
      else overflowAvoid.push(`- ${clean}`);
    } else {
      if (seenTaste.has(norm)) continue;
      seenTaste.add(norm);
      tasteBullets.push(`- ${clean}`);
    }
  }

  const sections: Array<{ heading: string; lines: string[] }> = [];
  if (user.content.trim() && user.content !== MUSE_BRAIN_DOC_SPECS.user.defaultContent) {
    sections.push({
      heading: "观影画像",
      lines: demoteEmbeddedHeadings(user.content.trim()).split("\n"),
    });
  }
  if (tasteBullets.length > 0) {
    sections.push({ heading: "常驻口味偏好", lines: tasteBullets });
  }
  if (overflowAvoid.length > 0) {
    sections.push({ heading: AVOID, lines: overflowAvoid });
  }
  if (overflowRules.length > 0) {
    sections.push({ heading: RULES, lines: overflowRules });
  }

  if (sections.length > 0) {
    const generated = paginateSectionedMarkdown({
      baseSlug: "taste-profile",
      baseTitle: TASTE_PROFILE_TITLE,
      subtitle: TASTE_PROFILE_SUBTITLE,
      sections,
      updatedAt: user.updatedAt || memories[0]?.updatedAt || null,
      maxPages: MAX_TOPIC_FILES,
    });
    files.push(...generated);
  }

  const memoryTopics = files.filter((f) => f.kind === "memory");
  if (memoryTopics.length > 0) {
    md = reconcileTopicIndex(md, memoryTopics);
  }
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
  validateAllBodies = false,
) {
  if (before === null || validateAllBodies) {
    for (const file of files) {
      const body = entries[storageKey(file)];
      if (body !== undefined && (detectProfileInjectionPatterns(body) || detectDefeatistSkillCapture(body))) {
        throw new UnsafeLegacyWorkspaceError(file.path);
      }
    }
  }
  const index = JSON.stringify(files.sort(byPath));
  const batch = Object.entries({ ...entries, [INDEX]: index }).map(([key, value]) => ({ key, value }));
  if (!repo.compareAndSetAccountSettingsBatch) throw new Error("工作区需要支持原子写入的仓库");
  const saved = await repo.compareAndSetAccountSettingsBatch(id, INDEX, before, batch);
  if (saved && index !== before) invalidateCueMemory(repo, id);
  return saved;
}

async function state(repo: WorkspaceRepo, id: string) {
  const demo = isDemoMode();
  const guest = demo || unauthenticated(id);
  const readonly = guest || !await canEditCueMemory(repo, id);
  const scope = cueMemoryScope(repo, id);
  const marker = guest ? null : await repo.getAccountSetting(id, MIGRATED);
  const before = marker ? await repo.getAccountSetting(id, INDEX) : null;
  if (marker && !before) throw new Error("工作区索引缺失");
  const initial = before ? [] : await importLegacy(repo, id, demo);
  const rawMeta: LegacyRawMeta[] = before ? JSON.parse(before) : initial.map(metadata);
  const entries: Entries = {};
  let needsMemoryNormalization = false;

  const meta: Meta[] = [];
  const inMemoryBodies = new Map<string, string>();
  if (!before) {
    for (const f of initial) {
      inMemoryBodies.set(f.path, f.content);
      if (!readonly) entries[storageKey(f)] = f.content;
    }
    if (!readonly) {
      entries["muse:brain:proactive"] = syncRuntimeSettingsFromMemoryMd(
        initial.find((f) => f.path === "MEMORY.md")!.content,
      )["muse:brain:proactive"];
      entries[MIGRATED] = "1";
    }
  }

  const legacySkills = before ? rawMeta.filter((it) => it.kind === "skill") : [];
  const legacySkillBodies = new Map<string, string | null>();
  if (legacySkills.length > 0) {
    const fetched = await Promise.all(
      legacySkills.map(async (it) => [it.slug, await repo.getAccountSetting(id, `cue:ws:skill:${it.slug}`)] as const),
    );
    for (const [slug, body] of fetched) legacySkillBodies.set(slug, body);
  }

  const usedPaths = new Set<string>(
    rawMeta.filter((it) => it.kind !== "skill").map((it) => it.path),
  );

  for (const item of rawMeta) {
    if (item.kind === "skill") {
      needsMemoryNormalization = true;
      const oldBody = legacySkillBodies.get(item.slug) ?? null;
      if (oldBody !== null && readTokenFor(oldBody) !== item.readToken) {
        throw new Error("工作区版本已变化，请重试");
      }
      const isUntouchedBuiltin =
        item.builtin &&
        (!oldBody?.trim() || [...PRIOR_BUILTIN_SKILLS].some((prefix) => oldBody.trim().startsWith(prefix)));
      if (!isUntouchedBuiltin && oldBody?.trim()) {
        const currentMemCount = [...usedPaths].filter((p) => p.startsWith("memories/")).length;
        const pages = paginateSectionedMarkdown({
          baseSlug: item.slug,
          baseTitle: item.title || item.slug,
          subtitle: item.subtitle || "从旧工作区迁移的记忆档案",
          sections: [{ heading: item.title || "专题说明", lines: demoteEmbeddedHeadings(oldBody.trim()).split("\n") }],
          updatedAt: item.updatedAt,
          existingPaths: usedPaths,
          maxPages: Math.max(0, MAX_TOPIC_FILES - currentMemCount),
        });
        for (const p of pages) {
          usedPaths.add(p.path);
          meta.push(metadata({ ...p, locked: item.locked }));
          inMemoryBodies.set(p.path, p.content);
          entries[storageKey(p)] = p.content;
        }
      }
      entries[`cue:ws:skill:${item.slug}`] = "";
      continue;
    }

    if (before && item.path === "SOUL.md") {
      const rawSoul = await repo.getAccountSetting(id, storageKey(item as Meta));
      if (rawSoul !== null && readTokenFor(rawSoul) !== item.readToken) {
        throw new Error("工作区版本已变化，请重试");
      }
      if (rawSoul !== null && !item.locked && PRIOR_DEFAULT_SOULS.has(rawSoul.trim())) {
        const nextSoul = MUSE_BRAIN_DOC_SPECS.soul.defaultContent;
        meta.push({ ...(item as Meta), readToken: readTokenFor(nextSoul) });
        inMemoryBodies.set(item.path, nextSoul);
        entries[storageKey(item as Meta)] = nextSoul;
        continue;
      }
      if (rawSoul !== null) inMemoryBodies.set("SOUL.md", rawSoul);
    }

    if (before && item.path === "MEMORY.md") {
      const rawRoot = await repo.getAccountSetting(id, storageKey(item as Meta));
      if (rawRoot !== null && readTokenFor(rawRoot) !== item.readToken) {
        throw new Error("工作区版本已变化，请重试");
      }
      if (rawRoot !== null) {
        inMemoryBodies.set("MEMORY.md", rawRoot);
        if (dedupeRulesSection(rawRoot) !== rawRoot) {
          needsMemoryNormalization = true;
        }
      }
      if (item.title === "记忆总纲" || item.maxChars < MAX_MEMORY_INDEX_CHARS) {
        meta.push({
          ...(item as Meta),
          title: "记忆索引",
          subtitle: "核心底线、选源规则与专题记忆目录",
          summary: "核心底线、选源规则与专题记忆目录",
          maxChars: Math.max(MAX_MEMORY_INDEX_CHARS, item.maxChars ?? 0),
        });
        needsMemoryNormalization = true;
        continue;
      }
    }
    meta.push(item as Meta);
  }

  if (before && needsMemoryNormalization) {
    const rootIdx = meta.findIndex((f) => f.path === "MEMORY.md");
    if (rootIdx >= 0) {
      const rootMeta = meta[rootIdx]!;
      const rawRoot = inMemoryBodies.get("MEMORY.md") ?? (await repo.getAccountSetting(id, storageKey(rootMeta)));
      if (rawRoot === null || readTokenFor(rawRoot) !== rootMeta.readToken) {
        throw new Error("工作区版本已变化，请重试");
      }
      let nextRootText = rawRoot.replace(/^# 记忆总纲 *$/m, "# 记忆索引");

      // Extract legacy v2 stuffed `## 观影画像与常驻口味` block into `memories/taste-profile.md`
      const legacyTasteMatch = /^## 观影画像与常驻口味 *$[\s\S]*?(?=^## |(?![\s\S]))/m.exec(nextRootText);
      if (legacyTasteMatch) {
        const extractedBody = legacyTasteMatch[0]
          .split("\n")
          .slice(1)
          .join("\n")
          .trim();
        const isPlaceholderOnly = /^-\s*（.*）$/.test(extractedBody);
        if (extractedBody && !isPlaceholderOnly) {
          const currentMemCount = meta.filter((f) => f.kind === "memory").length;
          if (currentMemCount < MAX_TOPIC_FILES) {
            const pages = paginateSectionedMarkdown({
              baseSlug: "taste-profile",
              baseTitle: TASTE_PROFILE_TITLE,
              subtitle: TASTE_PROFILE_SUBTITLE,
              sections: [{ heading: "常驻口味偏好", lines: demoteEmbeddedHeadings(extractedBody).split("\n") }],
              updatedAt: rootMeta.updatedAt,
              existingPaths: new Set(meta.map((m) => m.path)),
              maxPages: MAX_TOPIC_FILES - currentMemCount,
            });
            for (const p of pages) {
              meta.push(metadata(p));
              inMemoryBodies.set(p.path, p.content);
              entries[storageKey(p)] = p.content;
            }
            nextRootText = nextRootText.replace(
              legacyTasteMatch[0],
              `## 核心底线与称呼\n- （仅记怎么称呼你；具体导演、类型、长期场景习惯与私人推荐规矩一律建入 memories/*.md 并在下方索引）\n\n`,
            );
          }
        } else {
          nextRootText = nextRootText.replace(/^## 观影画像与常驻口味 *$/m, "## 核心底线与称呼");
        }
      }

      const reconciled = sanitizeProfileMarkdown(
        dedupeRulesSection(
          reconcileTopicIndex(
            nextRootText,
            meta.filter((f) => f.kind === "memory"),
          ),
        ),
      );
      const updatedRoot: Meta = {
        ...rootMeta,
        maxChars: Math.max(MAX_MEMORY_INDEX_CHARS, reconciled.length),
        readToken: readTokenFor(reconciled),
      };
      meta[rootIdx] = updatedRoot;
      inMemoryBodies.set("MEMORY.md", reconciled);
      entries[storageKey(updatedRoot)] = reconciled;
    }
  }

  return {
    before,
    meta,
    entries,
    readonly,
    scope,
    needsNormalizationCommit: needsMemoryNormalization || Object.keys(entries).length > 0,
    async materialize(f: Meta): Promise<File> {
      const cached = inMemoryBodies.get(f.path);
      const content =
        cached !== undefined ? cached : await repo.getAccountSetting(id, storageKey(f));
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
        if ((!s.before || s.needsNormalizationCommit) && !s.readonly) {
          if (!(await commit(repo, id, s.before, s.entries, s.meta, true))) {
            continue;
          }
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
      title: file.title,
      readToken: file.readToken,
      updatedAt: file.updatedAt ?? "",
    };
  });
}

export const loadCueWorkspace = (repo: WorkspaceRepo, id: string) => readWorkspace(repo, id, () => true);
export const loadCueWorkspaceMemories = (repo: WorkspaceRepo, id: string) =>
  readWorkspace(repo, id, (f) => f.path === "MEMORY.md" || f.kind === "memory");

/** Non-writing snapshot of the normalized workspace metadata for read-only verification. */
export const loadCueWorkspaceMetadataSnapshot = (repo: WorkspaceRepo, id: string) => serial(id, async () => {
  const snapshot = await state(repo, id);
  return snapshot.meta.map(f => ({ ...f, content: "" }));
});

/** Dry-run inspection must not even trigger a legacy persona migration. */
export const loadCueSleepSnapshot = (repo: WorkspaceRepo, id: string) => serial(id, async () => {
  const snapshot = await state(repo, id);
  return Promise.all(snapshot.meta.filter(f => f.path !== "SOUL.md").map(snapshot.materialize));
});

export function cuePreferenceRevision(files: readonly Meta[]) {
  return readTokenFor(JSON.stringify(files.filter(file => file.path !== "SOUL.md")
    .map(({ path, readToken, locked, editStamp, updatedAt, forgottenThrough }) =>
      [path, readToken, locked, editStamp, updatedAt, forgottenThrough]).sort()));
}

export const cueFeedbackTarget = (scope: string, file: Meta) =>
  readTokenFor(JSON.stringify([scope, file.path, file.readToken, file.editStamp, file.updatedAt]));

/** Feedback affects only the local rank, never the document, its lock, or
 * the classification of a preference. Retrying a vote cannot boost it twice. */
export async function rateCueRecall(repo: WorkspaceRepo, accountId: string, vote: { target: string; id: string; useful: boolean }) {
  return serial(accountId, async () => {
    const s = await state(repo, accountId);
    if (s.readonly || !s.before || s.needsNormalizationCommit) return false;
    const item = s.meta.find(f => f.kind === "memory" && !f.locked && cueFeedbackTarget(s.scope, f) === vote.target);
    if (!item) return false;
    const file = await s.materialize(item);
    const passages = cueRecallPassages({ ...file, revision: item.readToken });
    if (!passages.length || passages.some(p => p.kind !== "taste")) return false;
    const prior = item.recallVotes ?? [];
    if (prior.some(v => v.id === vote.id && v.useful === vote.useful)) return true;
    item.recallVotes = [...prior.filter(v => v.id !== vote.id && v.revision === item.readToken).slice(-15),
      { id: vote.id, useful: vote.useful, at: Date.now(), revision: item.readToken }];
    return s.scope === cueMemoryScope(repo, accountId) && !!await repo.compareAndSetAccountSettingsBatch?.(
      accountId, INDEX, s.before, [{ key: INDEX, value: JSON.stringify(s.meta) }]);
  });
}

export async function clearWorkspaceMemories(repo: WorkspaceRepo, id: string, expectedRevision?: string) {
  return serial(id, async () => {
    if (isDemoMode() || unauthenticated(id)) throw new Error("工作区只读");
    const s = await state(repo, id);
    if (s.readonly) throw new Error("工作区只读");
    if (expectedRevision !== undefined && expectedRevision !== cuePreferenceRevision(s.meta)) {
      throw new Error("工作区版本已变化，请重试");
    }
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
      [CUE_SLEEP_UNDO]: "",
      ...syncRuntimeSettingsFromMemoryMd(root.content),
      [storageKey(root)]: root.content,
    };
    for (const f of s.meta.filter((f) => f.kind === "memory")) entries[storageKey(f)] = "";
    const keep = s.meta.filter((f) => f.path !== root.path && f.kind !== "memory");
    if (s.scope !== cueMemoryScope(repo, id) ||
        !(await commit(repo, id, s.before, entries, [...keep, { ...metadata(root), editStamp: randomUUID(),
          forgottenThrough: new Date().toISOString() }])))
      throw new Error("工作区版本已变化，请重试");
    clearAutoIndexRedirectsForAccount(id);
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
  if (found.length === 1) {
    const { recallVotes: _localFeedback, ...file } = found[0]!;
    return { ok: true as const, ...file };
  }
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
  expectedVersion?: string | undefined;
  expectedPreferenceRevision?: string | undefined;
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
    if (s.readonly) return failure("read_only");
    if (ctx.expectedPreferenceRevision && ctx.expectedPreferenceRevision !== cuePreferenceRevision(s.meta)) return failure("stale_token");
    const existing = s.meta.find((f) => f.path === path);
    const old = existing && (await s.materialize(existing));
    if (ctx.expectedVersion !== undefined && old?.editStamp !== ctx.expectedVersion) return failure("stale_token");
    if (op === "create" && old) return failure("already_exists");
    if (!old && input.readToken !== undefined) return failure("stale_token");
    if (!old && op !== "create" && !(ctx.user && op === "write")) return failure("not_found");
    if (old?.locked && op !== "lock") return failure("locked");

    const effectiveReadToken =
      path === "MEMORY.md" &&
      op === "patch" &&
      !ctx.user &&
      input.oldString &&
      !input.oldString.includes(TOPIC_INDEX) &&
      old &&
      stripTopicIndexSection(old.content).includes(input.oldString)
        ? resolveAutoIndexToken(id, input.readToken)
        : input.readToken;

    if (
      old &&
      (effectiveReadToken !== undefined || (!ctx.user && !input.transform)) &&
      old.readToken !== effectiveReadToken
    )
      return failure("stale_token");

    const base = old ?? makeFile(path, input.title ?? PATH.exec(path)![1]!, input.subtitle ?? "", "", false);
    if (!old && s.meta.filter((f) => f.kind === "memory").length >= MAX_TOPIC_FILES)
      return failure("file_limit");
    let next = { ...base };
    if (
      (op === "delete" && (base.builtin || ctx.allowDelete === false)) ||
      (op === "reset" && !base.builtin) ||
      (op === "lock" && base.kind !== "memory")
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
      if (containsCueJson(content)) return failure("invalid_markdown");
      let limit = MAX_TOPIC_MEMORY_CHARS;
      if (path === "SOUL.md") limit = MAX_SOUL_CHARS;
      else if (path === "MEMORY.md") limit = MAX_MEMORY_INDEX_CHARS;
      if (content.length > Math.min(limit, base.maxChars)) return failure("too_long");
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

    if (path !== "SOUL.md" && op !== "delete") next.editStamp = randomUUID();
    const topicMetas: Meta[] = s.meta.filter((f) => f.kind === "memory" && f.path !== path);
    if (next.kind === "memory" && op !== "delete") topicMetas.push(metadata(next));

    if (path === "MEMORY.md") {
      next = withContent(next, reconcileTopicIndex(next.content, topicMetas), next.updatedAt);
      if (next.content.length > MAX_MEMORY_INDEX_CHARS) return failure("too_long");
      if (!validAcquisitionFields(next.content)) return failure("invalid_selection_preference");
    }
    const entries: Entries = { ...s.entries, [storageKey(next)]: op === "delete" ? "" : next.content };
    if (path !== "SOUL.md") entries[CUE_SLEEP_UNDO] = "";
    // Discard earlier derived history on erasure or correction, including
    // legacy index entries. Keep raw local chat independently browsable.
    let forget = op === "delete" || (base.kind === "memory" && !!old && old.content !== next.content);
    if (old && old.content !== next.content && path === "MEMORY.md") {
      const retained = new Set(cuePreferences([{ ...next, revision: next.readToken }]).map(p => p.kind + ":" + p.text));
      forget = cuePreferences([{ ...old, revision: old.readToken }]).some(p => !retained.has(p.kind + ":" + p.text));
    }
    if (path === "MEMORY.md") Object.assign(entries, syncRuntimeSettingsFromMemoryMd(next.content));
    const after = s.meta.filter((f) => f.path !== path);
    if (op !== "delete") after.push(metadata(next));

    let autoIndexTokenPair: [string, string] | null = null;
    if (
      next.kind === "memory" &&
      (!old || op === "delete" || old.title !== next.title || old.subtitle !== next.subtitle)
    ) {
      const i = after.findIndex((f) => f.path === "MEMORY.md");
      const root = await s.materialize(after[i]!);
      const content = reconcileTopicIndex(root.content, topicMetas, op === "delete" ? path : undefined);
      if (content.length > MAX_MEMORY_INDEX_CHARS) return failure("index_full");
      const updatedRoot = withContent(root, content, ctx.nowIso ?? new Date().toISOString());
      if (root.readToken !== updatedRoot.readToken) {
        autoIndexTokenPair = [root.readToken, updatedRoot.readToken];
      }
      after[i] = { ...metadata(updatedRoot), editStamp: randomUUID() };
      Object.assign(entries, syncRuntimeSettingsFromMemoryMd(content), { [storageKey(root)]: content });
    }
    const indexMeta = after.find(f => f.path === "MEMORY.md")!;
    if (forget) indexMeta.forgottenThrough = new Date().toISOString();
    else if (old?.forgottenThrough) indexMeta.forgottenThrough = old.forgottenThrough;
    if (
      ctx.expectedThreadEpoch !== undefined &&
      (await repo.getAccountSetting(id, "muse:thread_epoch")) !== ctx.expectedThreadEpoch
    )
      return failure("thread_changed");
    const finalBlock = check();
    if (finalBlock) return failure(finalBlock);
    if (s.scope !== cueMemoryScope(repo, id) || !(await commit(repo, id, s.before, entries, after))) return failure("stale_token");

    if (path === "MEMORY.md" || forget) {
      clearAutoIndexRedirectsForAccount(id);
    } else if (autoIndexTokenPair) {
      autoIndexTokenRedirects.set(`${id}:${autoIndexTokenPair[0]}`, autoIndexTokenPair[1]);
    }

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
export const editWorkspaceFromUser = (repo: WorkspaceRepo, id: string, input: Action, nowIso?: string, expectedVersion?: string) =>
  mutate(repo, id, input, { user: true, nowIso, expectedVersion });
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
  expectedRevision?: string,
) {
  return serial(id, async () => {
    if (unauthenticated(id) || isDemoMode()) return failure("read_only");
    const s = await state(repo, id);
    if (s.readonly) return failure("read_only");
    if (expectedRevision !== undefined && expectedRevision !== cuePreferenceRevision(s.meta)) return failure("stale_token");
    const rootMeta = s.meta.find((f) => f.path === "MEMORY.md");
    if (!rootMeta) return failure("not_found");
    const root = await s.materialize(rootMeta);
    if (root.locked) return failure("locked");

    const allTasteMetas = s.meta
      .filter((f) => f.kind === "memory" && /^memories\/taste-profile(?:-\d+)?\.md$/.test(f.path))
      .sort((a, b) => a.path.localeCompare(b.path, "en"));
    const materializedTastePages = await Promise.all(allTasteMetas.map((m) => s.materialize(m)));

    const existingBullets = new Set(
      [root.content, ...materializedTastePages.map((p) => p.content)]
        .join("\n")
        .split("\n")
        .map((l) => l.replace(/^\s*[-*•·]\s*/, "").trim().toLowerCase())
        .filter(Boolean),
    );

    let nextRootMd = root.content;
    const addedTastes: string[] = [];
    let insertedCount = 0;

    for (const n of notes) {
      if (/^device:/i.test(n.key)) continue;
      const singleLine = sanitizeProfileMarkdown(
        n.content
          .replace(/[\r\n]+/g, " ")
          .replace(/^\s*[-*•·]\s*/, ""),
      );
      if (
        !singleLine || singleLine.length > 240 || containsCueJson(singleLine) ||
        /^(?:字幕与语言偏好|默认画质偏好|画质与选源策略|自定义选源规则|免打扰与安静时段)[：:]/.test(
          singleLine,
        )
      ) {
        continue;
      }
      if (detectProfileInjectionPatterns(singleLine) || detectDefeatistSkillCapture(singleLine)) {
        return failure(detectProfileInjectionPatterns(singleLine) ? "injection_blocked" : "do_not_capture");
      }
      const normalized = singleLine.toLowerCase();
      if (existingBullets.has(normalized)) continue;
      existingBullets.add(normalized);
      insertedCount += 1;

      if (n.key.startsWith("avoid:")) {
        nextRootMd = addSectionText(nextRootMd, AVOID, `- ${singleLine}`);
      } else if (n.key.startsWith("language:")) {
        nextRootMd = addSectionText(nextRootMd, RULES, `- ${singleLine}`);
      } else {
        addedTastes.push(`- ${singleLine}`);
      }
    }

    const now = new Date().toISOString();
    let targetTasteFile: File | null = null;
    if (addedTastes.length > 0) {
      const tastePayload = addedTastes.join("\n");
      const writableExisting = materializedTastePages.find((p) => {
        if (p.locked) return false;
        const candidate = sanitizeProfileMarkdown(addSectionText(p.content, "常驻口味偏好", tastePayload));
        return candidate.length <= p.maxChars;
      });

      if (writableExisting) {
        const mergedBody = sanitizeProfileMarkdown(
          addSectionText(writableExisting.content, "常驻口味偏好", tastePayload),
        );
        targetTasteFile = withContent(writableExisting, mergedBody, now);
      } else {
        if (materializedTastePages.length > 0 && materializedTastePages.every((p) => p.locked)) {
          return failure("locked");
        }
        const currentMemCount = s.meta.filter((f) => f.kind === "memory").length;
        if (currentMemCount >= MAX_TOPIC_FILES) return failure("file_limit");
        const pageNum = materializedTastePages.length + 1;
        const newPath = pageNum === 1 ? TASTE_PROFILE_PATH : `memories/taste-profile-${pageNum}.md`;
        const newTitle = pageNum === 1 ? TASTE_PROFILE_TITLE : `${TASTE_PROFILE_TITLE} (${pageNum})`;
        const newBody = sanitizeProfileMarkdown(`# ${newTitle}\n\n## 常驻口味偏好\n${tastePayload}`);
        if (newBody.length > MAX_TOPIC_MEMORY_CHARS) return failure("too_long");
        targetTasteFile = withContent(
          makeFile(newPath, newTitle, TASTE_PROFILE_SUBTITLE, newBody, false),
          newBody,
          now,
        );
      }
    }

    const afterMeta = s.meta.filter(
      (f) => f.path !== "MEMORY.md" && (!targetTasteFile || f.path !== targetTasteFile.path),
    );
    if (targetTasteFile) afterMeta.push(metadata(targetTasteFile));
    const topicMetas = afterMeta.filter((f) => f.kind === "memory");
    nextRootMd = sanitizeProfileMarkdown(reconcileTopicIndex(nextRootMd, topicMetas));
    if (nextRootMd.length > MAX_MEMORY_INDEX_CHARS) return failure("too_long");
    if (!validAcquisitionFields(nextRootMd)) return failure("invalid_selection_preference");
    if (detectProfileInjectionPatterns(nextRootMd) || detectDefeatistSkillCapture(nextRootMd)) {
      return failure(detectProfileInjectionPatterns(nextRootMd) ? "injection_blocked" : "do_not_capture");
    }
    if (
      targetTasteFile &&
      (detectProfileInjectionPatterns(targetTasteFile.content) ||
        detectDefeatistSkillCapture(targetTasteFile.content))
    ) {
      return failure(
        detectProfileInjectionPatterns(targetTasteFile.content) ? "injection_blocked" : "do_not_capture",
      );
    }

    const updatedRoot = withContent(root, nextRootMd, insertedCount > 0 ? now : root.updatedAt);
    afterMeta.push(metadata(updatedRoot));

    if (
      expectedThreadEpoch !== undefined &&
      (await repo.getAccountSetting(id, "muse:thread_epoch")) !== expectedThreadEpoch
    ) {
      return failure("thread_changed");
    }

    const entries: Entries = {
      ...s.entries,
      ...(insertedCount ? { [CUE_SLEEP_UNDO]: "" } : {}),
      ...syncRuntimeSettingsFromMemoryMd(updatedRoot.content),
      [storageKey(updatedRoot)]: updatedRoot.content,
    };
    if (targetTasteFile) entries[storageKey(targetTasteFile)] = targetTasteFile.content;

    if (s.scope !== cueMemoryScope(repo, id) || !(await commit(repo, id, s.before, entries, afterMeta, true))) return failure("stale_token");
    clearAutoIndexRedirectsForAccount(id);
    const primary = targetTasteFile ?? updatedRoot;
    return {
      ok: true as const,
      path: primary.path,
      kind: primary.kind,
      op: "write" as const,
      title: primary.title,
      changeSummary: "已更新记忆索引",
      readToken: primary.readToken,
      updatedAt: primary.updatedAt,
      file: primary,
      insertedCount,
      previousVersions: s.meta.map(({ path, readToken }) => ({ path, readToken })),
      writtenVersions: afterMeta.map(({ path, readToken }) => ({ path, readToken })),
    };
  });
}

/** Sleep edits and their one local undo image share the same index CAS.
 * All document mutations update this index, including same-content lock edits. */
export async function commitCueSleepBatch(repo: WorkspaceRepo, id: string, input: {
  scope: string; revision: string; files: readonly File[]; undo: string;
}) {
  return serial(id, async () => {
    const s = await state(repo, id);
    if (s.readonly || !s.before || s.needsNormalizationCommit || s.scope !== input.scope ||
        cuePreferenceRevision(s.meta) !== input.revision) return false;
    const current = await Promise.all(s.meta.filter(f => f.path !== "SOUL.md").map(s.materialize));
    const next = new Map(input.files.map(f => [f.path, f]));
    const root = next.get("MEMORY.md");
    const previous = current.find(f => f.path === "MEMORY.md");
    if (!root || !previous || previous.locked || next.size !== input.files.length || next.size > MAX_TOPIC_FILES + 1 ||
        stripTopicIndexSection(previous.content) !== stripTopicIndexSection(root.content)) return false;
    const entries: Entries = { [CUE_SLEEP_UNDO]: input.undo };
    for (const old of current) {
      const file = next.get(old.path);
      if (old.locked || old.path.startsWith("memories/watch-")) {
        if (!file || file.content !== old.content || file.locked !== old.locked || file.editStamp !== old.editStamp) return false;
      }
      if (!file) entries[storageKey(old)] = "";
    }
    for (const file of next.values()) {
      const isRoot = file.path === "MEMORY.md";
      if ((isRoot ? file.kind !== "root" || file.slug !== "memory" : file.kind !== "memory" || PATH.exec(file.path)?.[1] !== file.slug) ||
          file.readToken !== readTokenFor(file.content) ||
          file.content.length > (isRoot ? MAX_MEMORY_INDEX_CHARS : MAX_TOPIC_MEMORY_CHARS)) return false;
      if (current.find(f => f.path === file.path)?.content !== file.content) entries[storageKey(file)] = file.content;
    }
    const nextMeta = input.files.map(file => {
      const existing = current.find(f => f.path === file.path);
      // Preserve votes recorded after the sleep snapshot was loaded when the file body is untouched.
      if (existing && existing.readToken === file.readToken) {
        const { recallVotes: _staleVotes, ...rest } = file;
        return metadata(existing.recallVotes ? { ...rest, recallVotes: existing.recallVotes } : rest);
      }
      return metadata(file);
    });
    if (s.scope !== cueMemoryScope(repo, id) || !await commit(repo, id, s.before, entries,
      [...s.meta.filter(f => f.path === "SOUL.md"), ...nextMeta], true)) return false;
    clearAutoIndexRedirectsForAccount(id);
    return true;
  });
}
