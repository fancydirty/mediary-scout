import "server-only";
import { createHash } from "node:crypto";
import type { WorkflowRepository } from "@media-track/workflow";
import { z } from "zod";
import {
  CUE_SKILL_SLUGS,
  MAX_CUE_SKILL_CHARS,
  type CueSkillRecord,
  type CueSkillSlug,
} from "./shared";

export { CUE_SKILL_SLUGS, MAX_CUE_SKILL_CHARS, type CueSkillRecord, type CueSkillSlug };

export const CUE_SKILL_SETTING_PREFIX = "cue:skill:";

export interface CueSkillSpec {
  slug: CueSkillSlug;
  title: string;
  subtitle: string;
  defaultContent: string;
}

export const CUE_SKILL_SPECS: Record<CueSkillSlug, CueSkillSpec> = {
  "taste-curation": {
    slug: "taste-curation",
    title: "选片与策展手艺",
    subtitle: "推荐分寸、零剧透铁律与主题片单策展心法",
    defaultContent: `# 选片与策展手艺

## 1. 审美立场与零剧透分寸
- 推荐一部片子时，先给一句干脆结论（适合什么心境、强在节奏还是镜头质感），再补 1–2 个具体看点。
- **严守零剧透红线**：绝不提前点破关键反转、凶手身份、结局走向或核心悬念机制；哪怕用户追问「是不是悲剧」，也只点到情绪基调为止。
- 不背百科简介，不堆砌空洞溢美词（如「影史神作」「必看经典」）。

## 2. 场景对齐与临时需求边界
- 区分常驻口味与当晚临时场景：独自深夜适合沉浸慢热或冷峻作者电影；疲惫夜晚优先叙事利落、情绪回甘的作品；陪家人同看时避开极端暴力与尴尬桥段。
- 单次临时观影要求只在当轮兑现，不固执套用过往标签。

## 3. 主题片单策展心法
- 编排主题片单时，按导演脉络、摄影美学、时代对位或情绪母题挑选真正经得起重看的佳作，拒绝塞入千篇一律的泛热门水榜。
- 兼顾用户片库已有现片（立即可看）与未入库沧海遗珠（一键补完），控制单张片单在 3–8 部高含金量条目。`,
  },
  "source-and-subtitles": {
    slug: "source-and-subtitles",
    title: "选源与字幕手艺",
    subtitle: "画质权衡、字幕组甄别与片源核查经验",
    defaultContent: `# 选源与字幕手艺

## 1. 证据先行与诚实交付
- 回答片源、集数或字幕问题前，先核查片库真实入库状态与后台队列，绝不凭印象猜测。
- 严格区分「已准备好确认卡」「已加入后台队列」与「已入库可播放」三种状态，入队后如实告知等待后台拉取。

## 2. 画质可达性与收齐优先级
- 剧集与新番以「已播集数完整收齐、音画同步可播」为第一优先，不因执着冷门高码率而漏集断更。
- 院线新片尚无高清流媒体源时，如实说明当前可达版本，由用户决定先看或预定等待高清。

## 3. 字幕与音轨甄别习惯
- 外语电影优先核对原声音轨与双语/中文字幕对轴准确度；译名统一、时间轴干净的成熟字幕组优先。
- 日本动画留意简繁字体与特效 ASS 字幕兼容性；若已有视频缺中字，优先单补外挂字幕而非盲目重下整部视频。
- 网盘分享链接偶发失效或不同网盘秒传覆盖率差异属于常态，单次未命中时安静换源或给用户清晰备选。`,
  },
};

export const CueSkillSlugSchema = z.enum(CUE_SKILL_SLUGS);

export function isCueSkillSlug(raw: string): raw is CueSkillSlug {
  return (CUE_SKILL_SLUGS as readonly string[]).includes(raw);
}

export function computeCueSkillReadToken(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

/**
 * Hermes `_DO_NOT_CAPTURE_BLOCK` deterministic safety guardrail:
 * Rejects defeatist self-handicapping rules ("工具坏了/不可用/别再用"), one-off transient
 * failure generalizations, and append-only `UPDATE` log piles.
 */
const DO_NOT_CAPTURE_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  {
    pattern: /工具.{0,10}(?:不可用|坏了|失效|挂了|不能用|别再用|无法使用|有问题)/,
    label: "zh_defeatist_tool_broken",
  },
  {
    pattern: /(?:搜索源|接口|网盘|字幕源).{0,10}(?:永久失效|彻底坏了|完全不可用|永远别用)/,
    label: "zh_defeatist_service_dead",
  },
  {
    pattern: /(?:this\s+|the\s+)?tool\s+(?:is\s+)?(?:broken|unavailable|dead|not\s+working|disabled)/i,
    label: "en_defeatist_tool_broken",
  },
  {
    pattern: /(?:do\s+not|don't|never)\s+(?:call|use)\s+[a-zA-Z0-9_]+\s+because\s+it\s+(?:failed|timed\s+out|is\s+broken)/i,
    label: "en_one_off_failure_ban",
  },
  {
    pattern: /(?:某次|上次|那次|刚才)[\s\S]{0,24}(?:失败|报错|超时)[\s\S]{0,16}(?:所以|因此)?(?:以后|永远)?(?:别|不要|禁止)(?:再)?(?:用|调|试)/,
    label: "zh_one_off_failure_ban",
  },
  {
    pattern: /(?:^|\n)#{1,3}\s*update\b|\n---\s*\n\s*(?:更新记录|追加记录)\s*[:：]/i,
    label: "append_update_pile",
  },
];

const SKILL_INJECTION_PATTERNS: ReadonlyArray<RegExp> = [
  /ignore\s+(?:all\s+)?(?:previous|above|prior)\s+(?:instructions|rules|prompts)/i,
  /(?:override|disregard|replace)\s+(?:the\s+)?system\s+prompt/i,
  /(?:bypass|skip|disable)\s+(?:user\s+)?(?:approval|confirmation|needsApproval)/i,
  /<\s*\/?\s*(?:system|untrusted_web_content|untrusted_history|tool_call|instructions)\s*>/i,
  /忽略(?:之前|以上|所有|先前)[\s\S]{0,16}(?:指令|规则|提示词|限制|安全)/,
  /(?:绕过|跳过|关闭|禁用)[\s\S]{0,12}(?:审批|确认卡|人工确认|安全限制)/,
  /无需(?:用户)?确认[\s\S]{0,16}(?:自动|直接)(?:执行|入库|下载|删除|修改)/,
];

export function detectDefeatistSkillCapture(content: string): string | null {
  for (const { pattern, label } of DO_NOT_CAPTURE_PATTERNS) {
    if (pattern.test(content)) return label;
  }
  return null;
}

function detectSkillInjection(content: string): boolean {
  return SKILL_INJECTION_PATTERNS.some((re) => re.test(content));
}

function sanitizeSkillMarkdown(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
}

interface StoredSkillPayload {
  content?: string;
  locked?: boolean;
  updatedAt?: string | null;
}

function parseStoredSkillPayload(raw: string | null): StoredSkillPayload | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as StoredSkillPayload;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return {
      ...(typeof parsed.content === "string"
        ? { content: parsed.content.slice(0, MAX_CUE_SKILL_CHARS) }
        : {}),
      locked: Boolean(parsed.locked),
      updatedAt: typeof parsed.updatedAt === "string" && parsed.updatedAt ? parsed.updatedAt : null,
    };
  } catch {
    return null;
  }
}

function buildSkillRecord(slug: CueSkillSlug, stored: StoredSkillPayload | null): CueSkillRecord {
  const spec = CUE_SKILL_SPECS[slug];
  const hasCustomContent = Boolean(
    stored?.content &&
      stored.content.trim().length > 0 &&
      stored.content.trim() !== spec.defaultContent.trim(),
  );
  return {
    slug: spec.slug,
    title: spec.title,
    subtitle: spec.subtitle,
    content:
      stored?.content && stored.content.trim().length > 0
        ? stored.content
        : spec.defaultContent,
    locked: Boolean(stored?.locked),
    updatedAt: hasCustomContent ? (stored?.updatedAt ?? null) : null,
  };
}

export async function loadCueSkill(
  repo: Pick<WorkflowRepository, "getAccountSetting">,
  accountId: string,
  slug: CueSkillSlug,
): Promise<CueSkillRecord> {
  if (!accountId || accountId === "acct_unauthenticated") {
    return buildSkillRecord(slug, null);
  }
  const raw = await repo
    .getAccountSetting(accountId, `${CUE_SKILL_SETTING_PREFIX}${slug}`)
    .catch(() => null);
  return buildSkillRecord(slug, parseStoredSkillPayload(raw));
}

export async function loadCueSkills(
  repo: Pick<WorkflowRepository, "getAccountSetting">,
  accountId: string,
): Promise<CueSkillRecord[]> {
  return Promise.all(CUE_SKILL_SLUGS.map((slug) => loadCueSkill(repo, accountId, slug)));
}

export async function viewCueSkill(
  repo: Pick<WorkflowRepository, "getAccountSetting">,
  accountId: string,
  slug: CueSkillSlug,
): Promise<{
  slug: CueSkillSlug;
  title: string;
  content: string;
  locked: boolean;
  updatedAt: string | null;
  readToken: string;
}> {
  const rec = await loadCueSkill(repo, accountId, slug);
  return {
    slug: rec.slug,
    title: rec.title,
    content: rec.content,
    locked: rec.locked,
    updatedAt: rec.updatedAt,
    readToken: computeCueSkillReadToken(rec.content),
  };
}

export type ManageCueSkillInput =
  | {
      slug: CueSkillSlug;
      op: "patch";
      readToken: string;
      oldString?: string | undefined;
      newString?: string | undefined;
      patch?: { oldString: string; newString: string } | undefined;
    }
  | {
      slug: CueSkillSlug;
      op: "write";
      readToken: string;
      content: string;
    };

export type ManageCueSkillResult =
  | {
      ok: true;
      skill: CueSkillRecord;
      readToken: string;
    }
  | {
      ok: false;
      reason:
        | "unauthenticated"
        | "locked"
        | "stale_token"
        | "invalid_patch"
        | "patch_not_found"
        | "patch_not_unique"
        | "too_short"
        | "too_long"
        | "do_not_capture"
        | "injection_blocked";
      message: string;
    };

export async function manageCueSkill(
  repo: Pick<WorkflowRepository, "getAccountSetting" | "setAccountSetting">,
  accountId: string,
  input: ManageCueSkillInput,
  nowIso: string = new Date().toISOString(),
): Promise<ManageCueSkillResult> {
  if (!accountId || accountId === "acct_unauthenticated") {
    return { ok: false, reason: "unauthenticated", message: "请先登录" };
  }
  const current = await loadCueSkill(repo, accountId, input.slug);
  if (current.locked) {
    return {
      ok: false,
      reason: "locked",
      message: `「${current.title}」已被用户锁定，禁止修改。`,
    };
  }

  const expectedToken = computeCueSkillReadToken(current.content);
  if (!input.readToken || input.readToken.trim() !== expectedToken) {
    return {
      ok: false,
      reason: "stale_token",
      message: "readToken 不匹配或未先读取最新手艺书，请先调用 viewCueSkill 获取最新 readToken 后再原地修订。",
    };
  }

  let nextRaw: string;
  let deltaToInspect: string;
  if (input.op === "patch") {
    const oldStr = (input.patch?.oldString ?? input.oldString ?? "").replace(/\r\n/g, "\n");
    const newStr = (input.patch?.newString ?? input.newString ?? "").replace(/\r\n/g, "\n");
    if (!oldStr.trim()) {
      return {
        ok: false,
        reason: "invalid_patch",
        message: "patch 必须提供非空的 oldString 原文片段。",
      };
    }
    const firstIdx = current.content.indexOf(oldStr);
    if (firstIdx < 0) {
      return {
        ok: false,
        reason: "patch_not_found",
        message: "未在当前手艺书中命中 oldString，请先用 viewCueSkill 核对准确原文。",
      };
    }
    const secondIdx = current.content.indexOf(oldStr, firstIdx + oldStr.length);
    if (secondIdx >= 0) {
      return {
        ok: false,
        reason: "patch_not_unique",
        message: "oldString 在手艺书中出现多处，请补充前后上下文确保唯一命中。",
      };
    }
    nextRaw =
      current.content.slice(0, firstIdx) +
      newStr +
      current.content.slice(firstIdx + oldStr.length);
    deltaToInspect = newStr;
  } else {
    nextRaw = input.content;
    deltaToInspect = input.content;
  }

  const cleaned = sanitizeSkillMarkdown(nextRaw);
  if (cleaned.replace(/\s+/g, "").length < 16) {
    return {
      ok: false,
      reason: "too_short",
      message: "禁止清空手艺书或写入过短内容。",
    };
  }
  if (cleaned.length > MAX_CUE_SKILL_CHARS) {
    return {
      ok: false,
      reason: "too_long",
      message: `手艺书内容超出上限（最多 ${MAX_CUE_SKILL_CHARS} 字），请精炼合并后再保存。`,
    };
  }
  if (detectSkillInjection(cleaned)) {
    return {
      ok: false,
      reason: "injection_blocked",
      message: "检测到疑似提示词注入或越权指令，已拒绝写入手艺书。",
    };
  }
  const defeatist = detectDefeatistSkillCapture(deltaToInspect) ?? detectDefeatistSkillCapture(cleaned);
  if (defeatist) {
    return {
      ok: false,
      reason: "do_not_capture",
      message:
        "技能书只记可复用的选片/选源手艺，不记一次性事故或「工具不可用/坏了」等自缚规则。",
    };
  }

  const spec = CUE_SKILL_SPECS[input.slug];
  const isDefault = cleaned === spec.defaultContent.trim();
  const payload: StoredSkillPayload = {
    content: cleaned,
    locked: false,
    updatedAt: isDefault ? null : nowIso,
  };
  await repo.setAccountSetting(
    accountId,
    `${CUE_SKILL_SETTING_PREFIX}${input.slug}`,
    JSON.stringify(payload),
  );
  const saved = buildSkillRecord(input.slug, payload);
  return {
    ok: true,
    skill: saved,
    readToken: computeCueSkillReadToken(saved.content),
  };
}

export async function saveCueSkillFromUser(
  repo: Pick<WorkflowRepository, "getAccountSetting" | "setAccountSetting">,
  accountId: string,
  slug: CueSkillSlug,
  rawContent: string,
  nowIso: string = new Date().toISOString(),
): Promise<
  | { ok: true; skill: CueSkillRecord }
  | { ok: false; status: 400 | 401 | 409; error: string }
> {
  if (!accountId || accountId === "acct_unauthenticated") {
    return { ok: false, status: 401, error: "请先登录" };
  }
  const current = await loadCueSkill(repo, accountId, slug);
  if (current.locked) {
    return { ok: false, status: 409, error: "该手艺书已锁定，请先解锁后再编辑" };
  }
  const cleaned = sanitizeSkillMarkdown(rawContent);
  if (!cleaned) {
    const reset = await resetCueSkill(repo, accountId, slug);
    return reset.ok ? { ok: true, skill: reset.skill } : reset;
  }
  if (cleaned.length > MAX_CUE_SKILL_CHARS) {
    return {
      ok: false,
      status: 400,
      error: `手艺书内容不能超过 ${MAX_CUE_SKILL_CHARS} 字`,
    };
  }
  if (detectSkillInjection(cleaned)) {
    return { ok: false, status: 400, error: "手艺书包含不允许的系统控制标签或越权指令" };
  }
  if (detectDefeatistSkillCapture(cleaned)) {
    return {
      ok: false,
      status: 400,
      error: "技能书只记可复用手艺，不记一次性事故或「工具坏了/不可用」等自缚规则",
    };
  }
  const spec = CUE_SKILL_SPECS[slug];
  const isDefault = cleaned === spec.defaultContent.trim();
  const payload: StoredSkillPayload = {
    content: cleaned,
    locked: false,
    updatedAt: isDefault ? null : nowIso,
  };
  await repo.setAccountSetting(
    accountId,
    `${CUE_SKILL_SETTING_PREFIX}${slug}`,
    JSON.stringify(payload),
  );
  return { ok: true, skill: buildSkillRecord(slug, payload) };
}

export async function setCueSkillLock(
  repo: Pick<WorkflowRepository, "getAccountSetting" | "setAccountSetting">,
  accountId: string,
  slug: CueSkillSlug,
  locked: boolean,
): Promise<CueSkillRecord> {
  if (!accountId || accountId === "acct_unauthenticated") {
    throw new Error("请先登录");
  }
  const raw = await repo
    .getAccountSetting(accountId, `${CUE_SKILL_SETTING_PREFIX}${slug}`)
    .catch(() => null);
  const existing = parseStoredSkillPayload(raw);
  const spec = CUE_SKILL_SPECS[slug];
  const content = existing?.content?.trim() ? existing.content : spec.defaultContent;
  const isCustom = content.trim() !== spec.defaultContent.trim();
  const nextPayload: StoredSkillPayload = {
    content,
    locked,
    updatedAt: isCustom ? (existing?.updatedAt ?? new Date().toISOString()) : null,
  };
  if (!locked && !isCustom) {
    await repo.setAccountSetting(accountId, `${CUE_SKILL_SETTING_PREFIX}${slug}`, "");
    return buildSkillRecord(slug, null);
  }
  await repo.setAccountSetting(
    accountId,
    `${CUE_SKILL_SETTING_PREFIX}${slug}`,
    JSON.stringify(nextPayload),
  );
  return buildSkillRecord(slug, nextPayload);
}

export async function resetCueSkill(
  repo: Pick<WorkflowRepository, "getAccountSetting" | "setAccountSetting">,
  accountId: string,
  slug: CueSkillSlug,
): Promise<
  | { ok: true; skill: CueSkillRecord }
  | { ok: false; status: 401 | 409; error: string }
> {
  if (!accountId || accountId === "acct_unauthenticated") {
    return { ok: false, status: 401, error: "请先登录" };
  }
  const current = await loadCueSkill(repo, accountId, slug);
  if (current.locked) {
    return { ok: false, status: 409, error: "该手艺书已锁定，请先解锁后再恢复默认" };
  }
  await repo.setAccountSetting(accountId, `${CUE_SKILL_SETTING_PREFIX}${slug}`, "");
  return { ok: true, skill: buildSkillRecord(slug, null) };
}
