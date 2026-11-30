/**
 * Universal (Server + Client safe) Vercel `@json-render` Studio Cinema Catalog.
 *
 * Imports `schema` strictly from `@json-render/react/schema` (zero React imports!)
 * so Next.js Route Handlers can call `mediarySpaceCatalog.prompt()` and
 * `validateAndRepairSpaceSpec()` while Client Components call `defineRegistry(mediarySpaceCatalog, ...)`.
 */

import {
  autoFixSpec,
  defineCatalog,
  validateSpec,
  type Spec,
} from "@json-render/core";
import { schema } from "@json-render/react/schema";
import { z } from "zod";
import {
  SpaceRecipeSchema,
  deriveRuleSummary,
  parseSpaceRecipe,
  type SpaceRecipe,
} from "./recipe";

const SAFE_NAVIGATE_PATHNAME_RE =
  /^\/(?:settings|notifications|muse|spaces|foreign-work\/[a-zA-Z0-9_-]+|show\/\d+)$/;

export const MAX_SPACE_SPEC_BYTES = 64 * 1024;

export const PROTECTED_SPACE_STATE_KEYS = new Set<string>([
  "datasets",
  "stats",
  "filters",
  "derived",
  "playedKeys",
  "inProgressKeys",
  "scheduleSettings",
  "pausedChaseKeys",
]);

export function stripProtectedSpaceState(
  state: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!state || typeof state !== "object" || Array.isArray(state)) return {};
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state)) {
    if (!PROTECTED_SPACE_STATE_KEYS.has(key)) {
      safe[key] = value;
    }
  }
  return safe;
}

export function isSafeSpaceNavigatePath(path: string): boolean {
  const trimmed = path.trim();
  if (
    !trimmed ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    trimmed.includes("@") ||
    /[\u0000-\u001f\u007f\s]/.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return false;
  }
  // Reject dot-segments (`..` / `.`) before URL normalization so traversal attempts like
  // `/settings/../../api/auth/logout` or `/settings/../evil` are blocked explicitly.
  const rawPathname = trimmed.split(/[?#]/, 1)[0] ?? "";
  const rawSegments = rawPathname.split("/");
  if (rawSegments.some((seg) => seg === "." || seg === ".." || decodeDotSegment(seg))) {
    return false;
  }
  try {
    const parsed = new URL(trimmed, "https://mediary.invalid");
    if (parsed.origin !== "https://mediary.invalid") return false;
    if (parsed.username || parsed.password) return false;
    return SAFE_NAVIGATE_PATHNAME_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

function decodeDotSegment(seg: string): boolean {
  if (!seg.includes("%")) return false;
  try {
    const decoded = decodeURIComponent(seg);
    return decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\");
  } catch {
    return true;
  }
}

const BuiltInActionNames = new Set(["setState", "pushState", "removeState", "validateForm"]);

export const mediarySpaceCatalog = defineCatalog(schema, {
  components: {
    SpaceStack: {
      props: z.object({
        direction: z.enum(["vertical", "horizontal"]).default("vertical"),
        gap: z.enum(["sm", "md", "lg"]).default("lg"),
      }),
      slots: ["default"],
      description: "影院空间主垂直/水平排版容器，用来组合标题、指标条、筛选项、放映推荐位、海报墙、追更栏或巡检面板。",
      example: { direction: "vertical", gap: "lg" },
    },
    SpaceGrid: {
      props: z.object({
        columns: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2),
        ratio: z.enum(["equal", "wide-left", "wide-right"]).default("equal"),
        gap: z.enum(["md", "lg"]).default("lg"),
      }),
      slots: ["default"],
      description: "响应式多栏画布网格，适合把追更日历与片源巡检并排、或把两个筛选片单并列展示。",
      example: { columns: 2, ratio: "wide-left", gap: "lg" },
    },
    SpaceHeader: {
      props: z.object({
        headline: z.string().min(1).max(80),
        note: z.string().max(240).nullable().optional(),
        eyebrow: z.string().max(40).nullable().optional(),
      }),
      slots: ["actions"],
      description: "空间顶部编辑级标题区，可选 `actions` 插槽放置 1–2 个操作按钮（如「立即巡检」）。",
      example: { headline: "今晚片单", note: "优先挑片库里现成能看的好片", eyebrow: "私人影院" },
    },
    MetricStrip: {
      props: z.object({
        items: z
          .array(
            z.object({
              label: z.string().min(1).max(24),
              value: z.union([z.string(), z.number()]),
              tone: z.enum(["neutral", "accent", "warn", "ok"]).optional(),
            }),
          )
          .min(1)
          .max(5),
      }),
      description: "紧凑等宽数字指标条，绑定 `/stats/*` 展示匹配片数、未看数、追更数或在线网盘数。",
      example: { items: [{ label: "片库匹配", value: { $state: "/stats/matchedCount" }, tone: "accent" }] },
    },
    FilterDial: {
      props: z.object({
        showMediaType: z.boolean().default(true),
        showUnwatched: z.boolean().default(true),
        showMood: z.boolean().default(true),
        showRuntime: z.boolean().default(true),
        showSort: z.boolean().default(true),
        showRules: z.boolean().default(true),
      }),
      description: "交互式实时筛选拨盘（类型/未看/气氛/时长/排序）与可点击规则标签条，直接双向绑定 `/filters/*` 并提供一键清除。",
      example: { showMediaType: true, showUnwatched: true, showMood: true, showRuntime: true, showSort: true, showRules: true },
    },
    ScreeningSpotlight: {
      props: z.object({
        dataset: z.enum(["matched", "inProgress", "airing"]).default("matched"),
        showQueue: z.boolean().default(true),
        emptyHint: z.string().max(160).nullable().optional(),
      }),
      description: "7:5 影院级主推放映位 + 右侧备选队列，实时读取 `/datasets/<dataset>`，支持立即播放、标记已看与切换候选。",
      example: { dataset: "matched", showQueue: true, emptyHint: "当前条件下暂无现片，让影伴帮你挑几部。" },
    },
    PosterShelf: {
      props: z.object({
        title: z.string().max(60).nullable().optional(),
        dataset: z.enum(["matched", "inProgress", "airing", "partial", "reserved"]).default("matched"),
        columns: z.union([z.literal(4), z.literal(6)]).default(6),
        limit: z.number().int().min(1).max(36).default(18),
        emptyHint: z.string().max(160).nullable().optional(),
      }),
      description: "带容器自适应列数的 2:3 干净海报墙，展示 `title`、悬浮播放按钮与观看状态条。",
      example: { title: "片库精选", dataset: "matched", columns: 6, limit: 18 },
    },
    AiringRail: {
      props: z.object({
        showWeekStrip: z.boolean().default(true),
        showAiring: z.boolean().default(true),
        showPending: z.boolean().default(true),
      }),
      description: "真实播出日历（来自 EpisodeState.airDate 与电影上映日）+ 追更列表 + 缺集待补一键补齐队列。",
      example: { showWeekStrip: true, showAiring: true, showPending: true },
    },
    HealthPanel: {
      props: z.object({
        showNotices: z.boolean().default(true),
        showDrives: z.boolean().default(true),
        onlyActionable: z.boolean().default(false),
      }),
      description: "片源巡检与网盘状态面板：支持一键重试失败任务、核对异片、测试网盘连接、立即巡检与让影伴换源。",
      example: { showNotices: true, showDrives: true, onlyActionable: false },
    },
    CalloutCard: {
      props: z.object({
        tone: z.enum(["info", "warn", "accent"]).default("info"),
        title: z.string().min(1).max(80),
        body: z.string().min(1).max(240),
      }),
      slots: ["actions"],
      description: "轻量提示/行动引导卡片，常配 `visible` 条件（如匹配为 0 时出现）和 `actions` 按钮插槽。",
      example: { tone: "accent", title: "换一批片单？", body: "可以让影伴从全网按你口味补几部新片。" },
    },
    ActionButton: {
      props: z.object({
        label: z.string().min(1).max(32),
        variant: z.enum(["primary", "secondary", "ghost"]).default("secondary"),
        icon: z.enum(["play", "sparkles", "refresh", "plus", "rotate", "arrow"]).optional(),
      }),
      description: "通用操作按钮，通过 `on.press` 绑定任意目录动作或 `setState`。",
      example: { label: "立即巡检", variant: "secondary", icon: "refresh" },
    },
  },
  actions: {
    openMedia: {
      params: z.object({
        tmdbId: z.number().int().positive(),
        mediaType: z.enum(["movie", "tv", "anime"]),
        autoPlay: z.boolean().optional(),
      }),
      description: "打开影片详情与播放抽屉（可传 autoPlay: true 直接开播）",
    },
    askMuse: {
      params: z.object({
        prompt: z.string().min(1).max(300),
      }),
      description: "带着上下文跳转到影伴主对话继续沟通",
    },
    fillMissing: {
      params: z.object({
        tmdbId: z.number().int().positive(),
        mediaType: z.enum(["movie", "tv", "anime"]),
        title: z.string().min(1).max(160),
      }),
      description: "为缺集或未追踪完的剧集/电影一键发起补齐",
    },
    retryRun: {
      params: z.object({
        runId: z.string().min(1).max(120),
        title: z.string().max(160).optional(),
      }),
      description: "一键重试失败的后台获取任务",
    },
    runPatrol: {
      params: z.object({}),
      description: "立即触发一次全库追更与片源巡检",
    },
    testDrive: {
      params: z.object({
        storageId: z.string().min(1).max(120),
      }),
      description: "立即检测指定网盘的连接与凭证状态",
    },
    markWatched: {
      params: z.object({
        tmdbId: z.number().int().positive(),
        mediaType: z.enum(["movie", "tv", "anime"]),
        played: z.boolean(),
      }),
      description: "一键标记影片已看或未看并实时更新空间",
    },
    resetFilters: {
      params: z.object({
        mode: z.enum(["preset", "clear"]).optional(),
      }),
      description: "还原空间预设筛选（preset）或清空全部临时与预设条件（clear）并回到首位推荐",
    },
    setQualityPreference: {
      params: z.object({
        quality: z.enum(["any", "high", "medium"]),
      }),
      description: "切换账号的高清守候画质偏好（high=4K优先 / medium=1080p优先 / any=不限覆盖优先）",
    },
    toggleAutoChase: {
      params: z.object({
        tmdbId: z.number().int().positive(),
        mediaType: z.enum(["tv", "anime"]),
        title: z.string().min(1).max(160),
        enabled: z.boolean(),
      }),
      description: "开启或暂停单部剧集/动画的自动追更状态（暂停时保留网盘已有文件）",
    },
    navigate: {
      params: z.object({
        path: z.string().min(1).max(200),
      }),
      description: "跳转到站内受控页面（仅允许相对路径如 /settings?tab=drives、/foreign-work/<id>、/muse）",
    },
  },
});

export interface SpaceDocumentV2 {
  version: 2;
  query: SpaceRecipe;
  spec: Spec;
}

const SINGLE_KEY_DYNAMIC_EXPR = new Set([
  "$state",
  "$bindState",
  "$bindItem",
  "$item",
  "$index",
  "$template",
  "$computed",
]);

const STRICT_LITERAL_PROPS = new Set([
  "items",
  "direction",
  "gap",
  "columns",
  "ratio",
  "dataset",
  "tone",
  "variant",
  "icon",
  "limit",
  "showMediaType",
  "showUnwatched",
  "showMood",
  "showRuntime",
  "showSort",
  "showRules",
  "showQueue",
  "showWeekStrip",
  "showAiring",
  "showPending",
  "showNotices",
  "showDrives",
  "onlyActionable",
]);

const MAX_SPEC_DEPTH = 4;

function isDynamicExpressionObject(val: unknown): boolean {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && SINGLE_KEY_DYNAMIC_EXPR.has(keys[0]!)) {
    const inner = obj[keys[0]!];
    if (keys[0] === "$state" || keys[0] === "$bindState" || keys[0] === "$template") {
      return typeof inner === "string" && inner.length > 0;
    }
    return true;
  }
  if ("$cond" in obj && keys.every((k) => k === "$cond" || k === "$then" || k === "$else")) {
    return true;
  }
  return false;
}

export interface SpaceSpecIssue {
  code: string;
  severity: "error" | "warning";
  elementKey?: string | undefined;
  message: string;
}

function formatSpaceSpecIssues(issues: readonly SpaceSpecIssue[]): string {
  if (issues.length === 0) return "";
  return `The generated UI spec has the following issues:\n${issues
    .map((i) => `- ${i.elementKey ? `[${i.elementKey}] ` : ""}${i.message}`)
    .join("\n")}`;
}

function collectElementChildKeys(el: Record<string, unknown>): string[] {
  const keys: string[] = [];
  if (Array.isArray(el.children)) {
    for (const c of el.children) {
      if (typeof c === "string") keys.push(c);
    }
  }
  if (el.slots && typeof el.slots === "object" && !Array.isArray(el.slots)) {
    for (const slotVal of Object.values(el.slots as Record<string, unknown>)) {
      if (Array.isArray(slotVal)) {
        for (const c of slotVal) {
          if (typeof c === "string") keys.push(c);
        }
      }
    }
  }
  return keys;
}

/**
 * Strict validator & repairer closing `@json-render/core@0.23.2`'s verified runtime gaps:
 *  1. Guards against missing/null/malformed `elements` before `autoFixSpec` (zero uncaught TypeError).
 *  2. Runs `autoFixSpec(spec, { lossy: false })`, `validateSpec(fixed)`, and `mediarySpaceCatalog.validate(fixed)`.
 *  3. Enforces tree cycle detection, max depth <= 4, max 24 elements, and dangling `slots` checks.
 *  4. Explicitly validates EVERY element's props against its per-component Zod schema
 *     (forbidding dynamic-expression bypasses on strict structural/enum props).
 *  5. Validates BOTH `el.on` AND `el.watch` action bindings: registered action name, full Zod `params`
 *     schema check, and static safe-path allowlist on `navigate` (blocking `$template`/`$state` bypasses).
 *  6. Blocks `spec.state` from overwriting protected runtime namespaces (`/datasets`, `/stats`, etc.).
 */
export function validateAndRepairSpaceSpec(rawSpec: unknown): {
  valid: boolean;
  spec: Spec | null;
  issues: SpaceSpecIssue[];
  formattedIssues: string;
} {
  if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
    const issue: SpaceSpecIssue = { code: "missing_root", severity: "error", message: "Spec 必须是非空对象" };
    return { valid: false, spec: null, issues: [issue], formattedIssues: formatSpaceSpecIssues([issue]) };
  }

  const rawObj = rawSpec as Record<string, unknown>;
  if (typeof rawObj.root !== "string" || !rawObj.root.trim()) {
    const issue: SpaceSpecIssue = { code: "missing_root", severity: "error", message: "Spec 缺少有效 root 标识" };
    return { valid: false, spec: null, issues: [issue], formattedIssues: formatSpaceSpecIssues([issue]) };
  }
  if (!rawObj.elements || typeof rawObj.elements !== "object" || Array.isArray(rawObj.elements)) {
    const issue: SpaceSpecIssue = { code: "missing_elements", severity: "error", message: "Spec 缺少有效 elements 对象" };
    return { valid: false, spec: null, issues: [issue], formattedIssues: formatSpaceSpecIssues([issue]) };
  }
  const rawElementsEntries = Object.entries(rawObj.elements as Record<string, unknown>);
  if (rawElementsEntries.length === 0) {
    const issue: SpaceSpecIssue = { code: "missing_elements", severity: "error", message: "Spec elements 不能为空" };
    return { valid: false, spec: null, issues: [issue], formattedIssues: formatSpaceSpecIssues([issue]) };
  }
  for (const [k, v] of rawElementsEntries) {
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      const issue: SpaceSpecIssue = {
        code: "invalid_element",
        severity: "error",
        elementKey: k,
        message: "元素定义必须是非空对象",
      };
      return { valid: false, spec: null, issues: [issue], formattedIssues: formatSpaceSpecIssues([issue]) };
    }
  }

  const fixed = autoFixSpec(structuredClone(rawSpec) as Spec, { lossy: false }).spec;
  // `@json-render/react/schema` expects `children: string[]` on every element when running `catalog.validate`.
  if (fixed.elements && typeof fixed.elements === "object") {
    for (const el of Object.values(fixed.elements)) {
      if (el && typeof el === "object" && !Array.isArray(el.children)) {
        el.children = [];
      }
    }
  }

  const structural = validateSpec(fixed);
  const issues: SpaceSpecIssue[] = structural.issues.map((i) => ({
    code: i.code,
    severity: i.severity,
    elementKey: i.elementKey,
    message: i.message,
  }));

  const catCheck = mediarySpaceCatalog.validate(fixed);
  if (!catCheck.success && catCheck.error) {
    for (const zErr of catCheck.error.issues) {
      issues.push({
        code: "invalid_type",
        severity: "error",
        message: `${zErr.path.join(".")}: ${zErr.message}`,
      });
    }
  }

  // Block `spec.state` from clobbering protected runtime namespaces
  if (fixed.state && typeof fixed.state === "object" && !Array.isArray(fixed.state)) {
    for (const stateKey of Object.keys(fixed.state)) {
      if (PROTECTED_SPACE_STATE_KEYS.has(stateKey)) {
        issues.push({
          code: "protected_state_key",
          severity: "error",
          message: `spec.state 禁止覆写受保护运行期命名空间 "${stateKey}"`,
        });
      }
    }
  }

  const componentsMap = mediarySpaceCatalog.data.components as Record<
    string,
    { props: z.ZodTypeAny; slots?: readonly string[] }
  >;
  const actionsMap = mediarySpaceCatalog.data.actions as Record<
    string,
    { params?: z.ZodTypeAny }
  >;

  const elements = fixed.elements ?? {};
  const elementCount = Object.keys(elements).length;
  if (elementCount > 24) {
    issues.push({
      code: "max_elements",
      severity: "error",
      message: `空间积木总数不能超过 24 个（当前 ${elementCount} 个）`,
    });
  }

  // Explicit DFS cycle & depth guard traversing both `children` and named `slots`
  if (elements[fixed.root]) {
    const visiting = new Set<string>();
    const maxSeenDepth = new Map<string, number>();
    const walk = (key: string, depth: number) => {
      if (visiting.has(key)) {
        issues.push({
          code: "cycle_detected",
          severity: "error",
          elementKey: key,
          message: "空间积木树存在循环引用",
        });
        return;
      }
      if (depth > MAX_SPEC_DEPTH) {
        issues.push({
          code: "max_depth",
          severity: "error",
          elementKey: key,
          message: `空间积木树嵌套深度超过上限（${MAX_SPEC_DEPTH}）`,
        });
        return;
      }
      const prevDepth = maxSeenDepth.get(key);
      if (prevDepth !== undefined && prevDepth >= depth) {
        return;
      }
      maxSeenDepth.set(key, depth);
      const node = elements[key] as unknown as Record<string, unknown> | undefined;
      if (!node) return;
      visiting.add(key);
      for (const childKey of collectElementChildKeys(node)) {
        if (!elements[childKey]) {
          issues.push({
            code: "missing_child",
            severity: "error",
            elementKey: key,
            message: `引用了不存在的子积木 "${childKey}"`,
          });
          continue;
        }
        walk(childKey, depth + 1);
      }
      visiting.delete(key);
    };
    walk(fixed.root, 0);
  }

  const validateActionBinding = (elKey: string, sourceLabel: string, binding: unknown) => {
    if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
      issues.push({
        code: "invalid_action",
        severity: "error",
        elementKey: elKey,
        message: `${sourceLabel} 动作绑定格式无效`,
      });
      return;
    }
    const b = binding as { action?: unknown; params?: unknown };
    const actionName = b.action;
    if (typeof actionName !== "string" || (!BuiltInActionNames.has(actionName) && !actionsMap[actionName])) {
      issues.push({
        code: "unknown_action",
        severity: "error",
        elementKey: elKey,
        message: `${sourceLabel} 引用了未注册动作 "${String(actionName)}"`,
      });
      return;
    }

    if (actionName === "navigate") {
      const navPath =
        b.params && typeof b.params === "object" && !Array.isArray(b.params)
          ? (b.params as { path?: unknown }).path
          : undefined;
      if (typeof navPath !== "string" || !isSafeSpaceNavigatePath(navPath)) {
        issues.push({
          code: "unsafe_url",
          severity: "error",
          elementKey: elKey,
          message: `navigate 路径必须是受控站内静态安全路径（收到 ${JSON.stringify(navPath)}）`,
        });
      }
      return;
    }

    const customAction = actionsMap[actionName];
    if (customAction?.params) {
      const parsedParams = customAction.params.safeParse(b.params ?? {});
      if (!parsedParams.success) {
        issues.push({
          code: "invalid_action_params",
          severity: "error",
          elementKey: elKey,
          message: `${sourceLabel} 动作 "${actionName}" 参数无效：${parsedParams.error.issues[0]?.message ?? "invalid params"}`,
        });
      }
    }
  };

  for (const [elKey, el] of Object.entries(elements)) {
    const def = componentsMap[el.type];
    if (!def) {
      issues.push({
        code: "unknown_component",
        severity: "error",
        elementKey: elKey,
        message: `未知组件类型 "${el.type}"`,
      });
      continue;
    }

    // Per-element Zod prop validation for all props (blocking dynamic expressions on strict enum/structural props)
    const rawProps = (el.props && typeof el.props === "object" ? el.props : {}) as Record<string, unknown>;
    const shape =
      def.props instanceof z.ZodObject ? (def.props.shape as Record<string, z.ZodTypeAny>) : null;
    if (shape) {
      for (const [propKey, propVal] of Object.entries(rawProps)) {
        const fieldSchema = shape[propKey];
        if (!fieldSchema) continue;
        if (!STRICT_LITERAL_PROPS.has(propKey) && isDynamicExpressionObject(propVal)) {
          continue;
        }
        // For MetricStrip.items, allow valid `$state`/`$template` inside item.value
        if (el.type === "MetricStrip" && propKey === "items" && Array.isArray(propVal)) {
          const normalizedItems = propVal.map((item) => {
            if (item && typeof item === "object" && isDynamicExpressionObject((item as Record<string, unknown>).value)) {
              return { ...(item as Record<string, unknown>), value: "0" };
            }
            return item;
          });
          const check = fieldSchema.safeParse(normalizedItems);
          if (!check.success) {
            issues.push({
              code: "invalid_prop",
              severity: "error",
              elementKey: elKey,
              message: `${el.type}.${propKey}: ${check.error.issues[0]?.message ?? "invalid value"}`,
            });
          }
          continue;
        }
        const check = fieldSchema.safeParse(propVal);
        if (!check.success) {
          issues.push({
            code: "invalid_prop",
            severity: "error",
            elementKey: elKey,
            message: `${el.type}.${propKey}: ${check.error.issues[0]?.message ?? "invalid value"}`,
          });
        }
      }
      // Verify required props are present
      for (const [propKey, fieldSchema] of Object.entries(shape)) {
        if (propKey in rawProps) continue;
        if (!fieldSchema.isOptional() && !(fieldSchema instanceof z.ZodDefault)) {
          issues.push({
            code: "missing_prop",
            severity: "error",
            elementKey: elKey,
            message: `${el.type} 缺少必填属性 "${propKey}"`,
          });
        }
      }
    }

    // Validate BOTH `el.on` AND `el.watch` action bindings (closing ReactiveElementRenderer `watch` bypass!)
    if (el.on && typeof el.on === "object") {
      for (const [eventName, bindingOrList] of Object.entries(el.on)) {
        const bindings = Array.isArray(bindingOrList) ? bindingOrList : [bindingOrList];
        for (const b of bindings) {
          validateActionBinding(elKey, `${el.type}.on.${eventName}`, b);
        }
      }
    }
    const elWatch = (el as unknown as { watch?: unknown }).watch;
    if (elWatch && typeof elWatch === "object" && !Array.isArray(elWatch)) {
      for (const [watchPath, bindingOrList] of Object.entries(elWatch as Record<string, unknown>)) {
        const bindings = Array.isArray(bindingOrList) ? bindingOrList : [bindingOrList];
        for (const b of bindings) {
          validateActionBinding(elKey, `${el.type}.watch[${watchPath}]`, b);
        }
      }
    }
  }

  const hasError = issues.some((i) => i.severity === "error");
  return {
    valid: !hasError,
    spec: hasError ? null : fixed,
    issues,
    formattedIssues: formatSpaceSpecIssues(issues),
  };
}

/** Built-in preset: 今晚片单 (Calm cinema screening room OR poster shelf — straight into the film, zero KPI bloat) */
export function buildTonightSpaceSpec(recipe: SpaceRecipe): Spec {
  const isShelf = recipe.layout === "shelf";
  return {
    root: "root",
    state: {
      ui: { leadIdx: 0 },
    },
    elements: {
      root: {
        type: "SpaceStack",
        props: { direction: "vertical", gap: "md" },
        children: ["header", "dial", isShelf ? "shelf" : "spotlight", "emptyCallout"],
      },
      header: {
        type: "SpaceHeader",
        props: {
          headline: recipe.headline || "今晚片单",
          note: recipe.note || "按你的片库现片与观看进度实时排片",
        },
        children: [],
      },
      dial: {
        type: "FilterDial",
        props: {
          showMediaType: true,
          showUnwatched: true,
          showMood: true,
          showRuntime: true,
          showSort: true,
          showRules: true,
        },
      },
      ...(isShelf
        ? {
            shelf: {
              type: "PosterShelf",
              props: {
                title: "片单海报墙",
                dataset: "matched",
                columns: 6,
                limit: 24,
                emptyHint: "当前条件下暂无现片，点下方让影伴为你挑几部。",
              },
            },
          }
        : {
            spotlight: {
              type: "ScreeningSpotlight",
              props: {
                dataset: "matched",
                showQueue: true,
                emptyHint: "当前条件下暂无现片，点下方按钮让影伴从全网补几部。",
              },
            },
          }),
      emptyCallout: {
        type: "CalloutCard",
        visible: { $state: "/stats/matchedCount", eq: 0 },
        props: {
          tone: "accent",
          title: "当前筛选条件下片库暂时空空如也",
          body: "可以清空筛选条件，或者直接让影伴结合你的口味从全网挑几部高清好片入库。",
        },
        children: [],
        slots: { actions: ["btnResetFilters", "btnAskMuse"] },
      },
      btnResetFilters: {
        type: "ActionButton",
        props: { label: "清除筛选", variant: "secondary", icon: "rotate" },
        on: { press: { action: "resetFilters", params: { mode: "clear" } } },
      },
      btnAskMuse: {
        type: "ActionButton",
        props: { label: "让影伴挑几部新片", variant: "primary", icon: "sparkles" },
        on: {
          press: {
            action: "askMuse",
            params: { prompt: `帮我按「${recipe.headline || "今晚片单"}」的偏好从全网挑 3 部高分电影准备入库` },
          },
        },
      },
    },
  };
}

/** Built-in preset: 追更日历 (Real EpisodeState.airDate / MediaTitle.releaseDate calendar + 1-click fill) */
export function buildScheduleSpaceSpec(recipe?: SpaceRecipe): Spec {
  return {
    root: "root",
    elements: {
      root: {
        type: "SpaceStack",
        props: { direction: "vertical", gap: "md" },
        children: ["header", "airingRail"],
      },
      header: {
        type: "SpaceHeader",
        props: {
          headline: recipe?.headline || "追更日历",
          note: recipe?.note || "按真实剧集播出日期与电影上映排期生成，有缺集可直接一键补齐。",
        },
        children: [],
        slots: { actions: ["btnPatrolNow"] },
      },
      btnPatrolNow: {
        type: "ActionButton",
        props: { label: "立即巡检追更", variant: "secondary", icon: "refresh" },
        on: { press: { action: "runPatrol", params: {} } },
      },
      airingRail: {
        type: "AiringRail",
        props: { showWeekStrip: true, showAiring: true, showPending: true },
      },
    },
  };
}

/** Built-in preset: 片源巡检 (Actionable notices + retry + foreign-work + drive test + patrol) */
export function buildHealthSpaceSpec(recipe?: SpaceRecipe): Spec {
  return {
    root: "root",
    elements: {
      root: {
        type: "SpaceStack",
        props: { direction: "vertical", gap: "md" },
        children: ["header", "metrics", "healthPanel"],
      },
      header: {
        type: "SpaceHeader",
        props: {
          headline: recipe?.headline || "片源巡检",
          note: recipe?.note || "集中查看网盘连接、最近找片动态与需你拍板的片源事项。",
        },
        children: [],
        slots: { actions: ["btnRunPatrol", "btnDriveSettings"] },
      },
      btnRunPatrol: {
        type: "ActionButton",
        props: { label: "立即巡检", variant: "primary", icon: "refresh" },
        on: { press: { action: "runPatrol", params: {} } },
      },
      btnDriveSettings: {
        type: "ActionButton",
        props: { label: "管理网盘", variant: "secondary", icon: "arrow" },
        on: { press: { action: "navigate", params: { path: "/settings?tab=drives" } } },
      },
      metrics: {
        type: "MetricStrip",
        props: {
          items: [
            { label: "在线网盘", value: { $state: "/stats/onlineDrives" }, tone: "ok" },
            { label: "待处理事项", value: { $state: "/stats/actionableCount" }, tone: "warn" },
            { label: "片库总数", value: { $state: "/stats/libraryCount" }, tone: "neutral" },
          ],
        },
      },
      healthPanel: {
        type: "HealthPanel",
        props: { showNotices: true, showDrives: true, onlyActionable: false },
      },
    },
  };
}

/** Build a clean default `@json-render` Spec for any built-in or custom SpaceRecipe. */
export function buildDefaultSpaceSpec(recipe: SpaceRecipe, slug?: string): Spec {
  if (slug === "schedule") return buildScheduleSpaceSpec(recipe);
  if (slug === "health") return buildHealthSpaceSpec(recipe);
  return buildTonightSpaceSpec(recipe);
}

/**
 * Parse stored `spec_json` into a validated `SpaceDocumentV2`.
 * Transparently upgrades legacy v1 `SpaceRecipe` rows without requiring a DB migration.
 */
export function parseSpaceDocument(
  rawJson: string | null | undefined,
  fallbackTitle: string,
  slug?: string,
): SpaceDocumentV2 {
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      if (parsed && parsed.version === 2 && parsed.query && parsed.spec) {
        const queryCheck = SpaceRecipeSchema.safeParse(parsed.query);
        const query = queryCheck.success
          ? queryCheck.data
          : { layout: "screening" as const, headline: fallbackTitle, note: "", filters: {} };
        const specCheck = validateAndRepairSpaceSpec(parsed.spec);
        if (specCheck.valid && specCheck.spec) {
          return {
            version: 2,
            query: {
              ...query,
              filters: {
                ...query.filters,
                ruleSummary: query.filters.ruleSummary?.length
                  ? query.filters.ruleSummary
                  : deriveRuleSummary(query.filters),
              },
            },
            spec: specCheck.spec,
          };
        }
      }
    } catch {
      // fall through to v1 upgrade
    }
  }

  const v1 = parseSpaceRecipe(rawJson, fallbackTitle);
  const enrichedQuery: SpaceRecipe = {
    ...v1,
    filters: {
      ...v1.filters,
      ruleSummary: v1.filters.ruleSummary?.length ? v1.filters.ruleSummary : deriveRuleSummary(v1.filters),
    },
  };
  return {
    version: 2,
    query: enrichedQuery,
    spec: buildDefaultSpaceSpec(enrichedQuery, slug),
  };
}
