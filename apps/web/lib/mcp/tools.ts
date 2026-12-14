import { z } from "zod";
import {
  acquireMediaService,
  adminDestructiveActionService,
  adminManageEndpointsService,
  cancelRunService,
  deleteAgentMemoryService,
  deleteSubtitleService,
  getActivityService,
  getConfigAndMemoryService,
  getMcpAdminStatus,
  getSystemStatusService,
  importForeignWorkService,
  inspectTitleService,
  installSubtitleService,
  listLibraryService,
  manageReplacementService,
  requestReplacementService,
  runWorkflowActionService,
  searchMediaService,
  searchSubtitlesService,
  updatePreferencesService,
  type AcquireMediaServiceInput,
  type AdminDestructiveActionInput,
  type AdminManageEndpointsInput,
  type DeleteAgentMemoryInput,
  type GetActivityInput,
  type GetConfigAndMemoryInput,
  type InspectTitleInput,
  type InstallSubtitleInput,
  type ListLibraryInput,
  type ManageReplacementInput,
  type RequestReplacementInput,
  type RunWorkflowActionInput,
  type SearchMediaInput,
  type SearchSubtitlesInput,
  type ServiceResult,
  type UpdatePreferencesInput,
} from "../agent-services";
import { getWorkflowRepository } from "../workflow-runtime";
import { McpRpcError, type McpToolCallResult, type McpToolDefinition } from "./protocol";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
} as const;

const SAFE_WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
} as const;

const DESTRUCTIVE_WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
} as const;

const mediaTypeSchema = z.enum(["movie", "tv", "anime"]);
const positiveIntSchema = z.number().int().positive();

function zodToMcpInputSchema(schema: z.ZodType): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  delete jsonSchema.$schema;
  return jsonSchema;
}

function formatServiceResult<T>(result: ServiceResult<T>): McpToolCallResult {
  if (result.ok) {
    return {
      content: [
        {
          type: "text",
          text: `${result.summary}\n\n${JSON.stringify(result.data, null, 2)}`,
        },
      ],
      structuredContent: result.data,
    };
  }

  const structuredFailure: Record<string, unknown> = {
    code: result.code,
    message: result.message,
    ...(result.remediation !== undefined ? { remediation: result.remediation } : {}),
    ...(result.details !== undefined ? { details: result.details } : {}),
  };

  const lines = [`[${result.code}] ${result.message}`];
  if (result.remediation) {
    lines.push(`Remediation: ${result.remediation}`);
  }
  if (result.details !== undefined) {
    lines.push(`Details: ${JSON.stringify(result.details)}`);
  }

  return {
    isError: true,
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: structuredFailure,
  };
}

interface RegisteredTool<TSchema extends z.ZodObject<z.ZodRawShape>> {
  name: string;
  description: string;
  adminOnly?: boolean;
  annotations: NonNullable<McpToolDefinition["annotations"]>;
  schema: TSchema;
  handler: (accountId: string, args: z.infer<TSchema>) => Promise<ServiceResult<unknown>>;
}

function stripUndefinedDeep<T>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value as T;
}

function defineTool<TSchema extends z.ZodObject<z.ZodRawShape>>(
  tool: RegisteredTool<TSchema>,
): RegisteredTool<z.ZodObject<z.ZodRawShape>> {
  return tool as unknown as RegisteredTool<z.ZodObject<z.ZodRawShape>>;
}

// ── 1-7: Read-Only Tools ─────────────────────────────────────────────────────

const searchMediaSchema = z.object({
  query: z.string().min(1).max(200).describe("Movie, TV series, or anime title, alias, or natural-language description (1-200 chars)."),
  mediaType: z.enum(["movie", "tv", "anime", "all"]).default("all").describe("Filter candidates by media type."),
  storageId: z.string().optional().describe("Optional workspace cloud drive ID."),
  limit: z.number().int().min(1).max(10).default(6).describe("Maximum candidates to return (1-10)."),
});

const listLibrarySchema = z.object({
  storageId: z.string().optional().describe("Optional workspace cloud drive ID."),
  filter: z
    .enum(["all", "missing", "airing", "pending_replace", "complete"])
    .default("all")
    .describe("Filter tracked titles by status."),
  query: z.string().optional().describe("Optional title/originalTitle/TMDB ID substring filter."),
  limit: z.number().int().min(1).max(100).default(30).describe("Maximum titles to return (1-100)."),
});

const inspectTitleSchema = z.object({
  tmdbId: positiveIntSchema.describe("Positive TMDB ID."),
  mediaType: mediaTypeSchema.describe("Media type: movie, tv, or anime."),
  storageId: z.string().optional().describe("Optional workspace cloud drive ID."),
});

const searchSubtitlesSchema = z
  .object({
    source: z.enum(["assrt", "local"]).describe("Subtitle source: 'assrt' (online search) or 'local' (installed local subtitles)."),
    query: z.string().min(1).max(120).optional().describe("Search query (required when source='assrt', 1-120 chars)."),
    tmdbId: positiveIntSchema.optional().describe("TMDB ID (required when source='local')."),
    mediaType: mediaTypeSchema.optional().describe("Media type for local subtitles (defaults to tv)."),
    seasonNumber: z.number().int().min(0).optional().describe("Optional season number filter for local subtitles."),
  })
  .superRefine((val, ctx) => {
    if (val.source === "assrt" && !val.query?.trim()) {
      ctx.addIssue({
        code: "custom",
        path: ["query"],
        message: "query is required when source='assrt'.",
      });
    }
    if (val.source === "local" && !val.tmdbId) {
      ctx.addIssue({
        code: "custom",
        path: ["tmdbId"],
        message: "tmdbId is required when source='local'.",
      });
    }
  });

const getActivitySchema = z.object({
  runId: z.string().optional().describe("Optional workflow run ID for detailed run diagnostics and foreign-work findings."),
  limit: z.number().int().min(1).max(50).default(20).describe("Maximum notifications in summary mode (1-50)."),
});

const getSystemStatusSchema = z.object({});

const getConfigAndMemorySchema = z
  .object({
    scope: z.enum(["global", "title"]).optional().describe("Read global config & memories ('global') or title-specific memories ('title')."),
    tmdbId: positiveIntSchema.optional().describe("TMDB ID (required when scope='title')."),
    mediaType: mediaTypeSchema.optional().describe("Media type (required when scope='title')."),
  })
  .superRefine((val, ctx) => {
    const effectiveScope = val.scope ?? (val.tmdbId !== undefined ? "title" : "global");
    if (effectiveScope === "title") {
      if (!val.tmdbId) {
        ctx.addIssue({
          code: "custom",
          path: ["tmdbId"],
          message: "tmdbId is required when scope='title'.",
        });
      }
      if (!val.mediaType) {
        ctx.addIssue({
          code: "custom",
          path: ["mediaType"],
          message: "mediaType is required when scope='title'.",
        });
      }
    }
  });

// ── 8-14: Safe Write Tools ───────────────────────────────────────────────────

const acquireMediaSchema = z
  .object({
    mode: z
      .enum(["auto", "movie", "season", "remaining", "series", "reserve"])
      .default("auto")
      .describe("Acquisition mode: auto (resolve query/tmdbId), movie, season, remaining, series, or reserve (unreleased movie)."),
    query: z.string().optional().describe("Movie/show title or description (used in mode='auto')."),
    tmdbId: positiveIntSchema.optional().describe("TMDB ID (required for all modes except auto with query)."),
    mediaType: mediaTypeSchema.optional().describe("Media type hint: movie, tv, or anime."),
    season: z.number().int().min(1).optional().describe("Season number (>= 1) for mode='season' or mode='auto'."),
    storageId: z.string().optional().describe("Optional target cloud drive workspace ID."),
  })
  .superRefine((val, ctx) => {
    if (val.mode === "auto") {
      if (!val.tmdbId && !val.query?.trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["query"],
          message: "mode='auto' requires either query or tmdbId.",
        });
      }
    } else if (!val.tmdbId) {
      ctx.addIssue({
        code: "custom",
        path: ["tmdbId"],
        message: `mode='${val.mode}' requires tmdbId.`,
      });
    }
  });

const importForeignWorkSchema = z.object({
  workflowRunId: z.string().min(1).describe("Workflow run ID that reported foreign_work_detected findings."),
  providerFileIds: z.array(z.string().min(1)).min(1).describe("Cloud drive file IDs from the foreign-work findings to import."),
  movieTitle: z.string().min(1).describe("Confirmed movie title for the imported files."),
  year: z.number().int().min(1880).max(2100).describe("Release year (1880-2100)."),
});

const requestReplacementSchema = z.object({
  tmdbId: positiveIntSchema.describe("Positive TMDB ID of a tracked title."),
  mediaType: mediaTypeSchema.describe("Media type: movie, tv, or anime."),
  body: z.string().min(1).describe("Natural-language description of what is wrong and what replacement traits to prefer."),
  episodeTags: z.array(z.string().min(1)).optional().describe("Optional episode tags (e.g. ['S01E03']) for TV/anime."),
  storageId: z.string().optional().describe("Optional workspace cloud drive ID."),
  processNow: z.boolean().default(true).describe("Whether to queue immediate replacement processing (default true)."),
});

const manageReplacementSchema = z
  .object({
    action: z
      .enum(["edit", "withdraw", "process_now", "keep_as_is", "restore"])
      .describe("Replacement management action."),
    messageId: z.string().min(1).optional().describe("User message ID (required for 'edit' and 'withdraw')."),
    body: z.string().min(1).optional().describe("Updated replacement message text (required for 'edit')."),
    episodeTags: z.array(z.string().min(1)).optional().describe("Updated episode tags (optional for 'edit')."),
    tmdbId: positiveIntSchema.optional().describe("TMDB ID (required for 'process_now', 'keep_as_is', 'restore')."),
    mediaType: mediaTypeSchema.optional().describe("Media type (required for 'process_now', 'keep_as_is', 'restore')."),
    episodes: z.array(z.string().min(1)).min(1).optional().describe("Episode codes to mark as keep-as-is (required for 'keep_as_is')."),
    rows: z
      .array(
        z.object({
          episode: z.string().min(1),
          messageId: z.string().min(1),
          requestedAt: z.string().min(1),
        }),
      )
      .min(1)
      .optional()
      .describe("Pending replacement rows to restore (required for 'restore')."),
    storageId: z.string().optional().describe("Optional workspace cloud drive ID."),
  })
  .superRefine((val, ctx) => {
    if (val.action === "edit") {
      if (!val.messageId) ctx.addIssue({ code: "custom", path: ["messageId"], message: "messageId is required for edit." });
      if (!val.body) ctx.addIssue({ code: "custom", path: ["body"], message: "body is required for edit." });
      return;
    }
    if (val.action === "withdraw") {
      if (!val.messageId) ctx.addIssue({ code: "custom", path: ["messageId"], message: "messageId is required for withdraw." });
      return;
    }
    if (!val.tmdbId) ctx.addIssue({ code: "custom", path: ["tmdbId"], message: `tmdbId is required for ${val.action}.` });
    if (!val.mediaType) ctx.addIssue({ code: "custom", path: ["mediaType"], message: `mediaType is required for ${val.action}.` });
    if (val.action === "keep_as_is" && (!val.episodes || val.episodes.length === 0)) {
      ctx.addIssue({ code: "custom", path: ["episodes"], message: "episodes is required for keep_as_is." });
    }
    if (val.action === "restore" && (!val.rows || val.rows.length === 0)) {
      ctx.addIssue({ code: "custom", path: ["rows"], message: "rows is required for restore." });
    }
  });

const installSubtitleSchema = z
  .object({
    source: z.enum(["assrt", "text"]).describe("Subtitle source: 'assrt' (candidateId) or 'text' (inline UTF-8 or Base64)."),
    tmdbId: positiveIntSchema.describe("Positive TMDB ID."),
    mediaType: mediaTypeSchema.describe("Media type: movie, tv, or anime."),
    candidateId: positiveIntSchema.optional().describe("assrt.net subtitle candidate ID (required when source='assrt')."),
    fileName: z.string().min(1).optional().describe("Subtitle file name e.g. 'S01E01.srt' (required when source='text')."),
    contentText: z.string().optional().describe("UTF-8 subtitle text content (mutually exclusive with contentBase64)."),
    contentBase64: z.string().optional().describe("Base64-encoded subtitle file content (mutually exclusive with contentText)."),
    seasonNumber: z.number().int().min(0).optional().describe("Target/default season number."),
    allowedSeasons: z.array(z.number().int().min(0)).optional().describe("Allowed season numbers for archive matching."),
    episodeCode: z.string().optional().describe("Optional target episode code (e.g. 'S01E01' or 'auto')."),
  })
  .superRefine((val, ctx) => {
    if (val.source === "assrt") {
      if (!val.candidateId) {
        ctx.addIssue({ code: "custom", path: ["candidateId"], message: "candidateId is required when source='assrt'." });
      }
      return;
    }
    if (!val.fileName?.trim()) {
      ctx.addIssue({ code: "custom", path: ["fileName"], message: "fileName is required when source='text'." });
    }
    const hasText = val.contentText !== undefined;
    const hasBase64 = val.contentBase64 !== undefined;
    if (hasText === hasBase64) {
      ctx.addIssue({
        code: "custom",
        path: ["contentText"],
        message: "Provide exactly one of contentText or contentBase64 when source='text'.",
      });
    }
  });

const runWorkflowActionSchema = z
  .object({
    action: z.enum(["patrol_now", "retry_run"]).describe("Workflow control action: 'patrol_now' or 'retry_run'."),
    runId: z.string().min(1).optional().describe("Failed workflow run ID (required when action='retry_run')."),
  })
  .superRefine((val, ctx) => {
    if (val.action === "retry_run" && !val.runId?.trim()) {
      ctx.addIssue({
        code: "custom",
        path: ["runId"],
        message: "runId is required when action='retry_run'.",
      });
    }
  });

const updatePreferencesSchema = z
  .object({
    qualityPreference: z.enum(["high", "medium"]).optional().describe("Legacy quality preference ('high' or 'medium')."),
    selectionPreference: z.string().max(500).optional().describe("Natural-language resource selection preference (<= 500 chars)."),
    preferredLanguage: z.string().optional().describe("Preferred subtitle/audio language (e.g. '中文')."),
    dailySweepTimes: z
      .array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/))
      .min(1)
      .max(6)
      .optional()
      .describe("Daily sweep HH:MM times in Beijing time (1-6 entries)."),
    patrolConcurrency: z.number().int().min(1).max(5).optional().describe("Patrol concurrency (1-5)."),
    action: z
      .enum([
        "set_agent_memory_enabled",
        "dismiss_attention",
        "drive_test",
        "drive_set_order",
        "set_virtual_emby_enabled",
        "start_virtual_emby_backfill",
        "test_llm",
        "test_push",
        "test_media_server_refresh",
        "check_updates",
        "set_auto_update",
        "restore_free_llm",
      ])
      .optional()
      .describe("Optional safe preference or diagnostic action."),
    enabled: z.boolean().optional().describe("Boolean toggle for set_agent_memory_enabled, set_virtual_emby_enabled, or set_auto_update."),
    attentionId: z.string().optional().describe("Attention item ID for dismiss_attention."),
    storageId: z.string().optional().describe("Cloud drive ID for drive_test."),
    driveOrder: z.array(z.string().min(1)).optional().describe("Ordered list of cloud drive IDs for drive_set_order."),
    autoUpdateTime: z.string().optional().describe("Hourly auto-update time HH:00 for set_auto_update."),
    time: z.string().optional().describe("Alias for autoUpdateTime."),
  })
  .superRefine((val, ctx) => {
    const hasPref =
      val.qualityPreference !== undefined ||
      val.selectionPreference !== undefined ||
      val.preferredLanguage !== undefined ||
      val.dailySweepTimes !== undefined ||
      val.patrolConcurrency !== undefined;
    if (!hasPref && !val.action) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: "Provide at least one preference field or action.",
      });
    }
    if (
      (val.action === "set_agent_memory_enabled" ||
        val.action === "set_virtual_emby_enabled" ||
        val.action === "set_auto_update") &&
      typeof val.enabled !== "boolean"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["enabled"],
        message: `enabled (boolean) is required for action='${val.action}'.`,
      });
    }
    if (val.action === "set_auto_update" && !(val.autoUpdateTime?.trim() || val.time?.trim())) {
      ctx.addIssue({
        code: "custom",
        path: ["autoUpdateTime"],
        message: "autoUpdateTime is required for action='set_auto_update'.",
      });
    }
    if (val.action === "dismiss_attention" && !val.attentionId?.trim()) {
      ctx.addIssue({
        code: "custom",
        path: ["attentionId"],
        message: "attentionId is required for action='dismiss_attention'.",
      });
    }
    if (val.action === "drive_test" && !val.storageId?.trim()) {
      ctx.addIssue({
        code: "custom",
        path: ["storageId"],
        message: "storageId is required for action='drive_test'.",
      });
    }
    if (val.action === "drive_set_order" && (!val.driveOrder || val.driveOrder.length === 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["driveOrder"],
        message: "driveOrder is required for action='drive_set_order'.",
      });
    }
  });

// ── 15-17: Media Destructive Write Tools ─────────────────────────────────────

const cancelRunSchema = z.object({
  runId: z.string().min(1).describe("Queued workflow run ID to cancel."),
});

const deleteSubtitleSchema = z.object({
  subtitleId: z
    .string()
    .regex(/^lsub_[a-f0-9]{16,64}$/i, "subtitleId must match lsub_<hex>.")
    .describe("Local subtitle ID (lsub_<hex>)."),
});

const deleteAgentMemorySchema = z
  .object({
    scope: z.enum(["global", "title"]).describe("Memory scope: 'global' or 'title'."),
    name: z.string().min(1).describe("Exact memory entry name/key to delete."),
    mediaType: mediaTypeSchema.optional().describe("Media type (required when scope='title')."),
    tmdbId: positiveIntSchema.optional().describe("TMDB ID (required when scope='title')."),
  })
  .superRefine((val, ctx) => {
    if (val.scope === "title") {
      if (!val.tmdbId) {
        ctx.addIssue({ code: "custom", path: ["tmdbId"], message: "tmdbId is required when scope='title'." });
      }
      if (!val.mediaType) {
        ctx.addIssue({ code: "custom", path: ["mediaType"], message: "mediaType is required when scope='title'." });
      }
    }
  });

// ── 18-19: Opt-In Admin Tools (mcp:admin) ────────────────────────────────────

const adminManageEndpointsSchema = z.object({
  llm: z
    .object({
      baseURL: z.string().optional(),
      modelId: z.string().optional(),
      apiKey: z.string().optional(),
    })
    .optional()
    .describe("Main LLM endpoint/model/key configuration."),
  pansouBaseUrl: z.string().optional().describe("Custom PanSou base URL."),
  prowlarr: z
    .object({
      baseURL: z.string().optional(),
      apiKey: z.string().optional(),
    })
    .optional()
    .describe("Prowlarr indexer aggregator configuration."),
  haisou: z
    .object({
      apiKey: z.string().optional(),
    })
    .optional()
    .describe("Haisou API key configuration."),
  jev: z
    .object({
      baseUrl: z.string().optional(),
      apiKey: z.string().optional(),
      prefilterEnabled: z.boolean().optional(),
    })
    .optional()
    .describe("Jev prefilter model configuration."),
  tmdbApiKey: z.string().optional().describe("Personal TMDB Read Token / API key."),
  assrtToken: z.string().optional().describe("assrt.net subtitle API token."),
  push: z
    .object({
      bark: z.string().optional(),
      serverchan: z.string().optional(),
      wecom: z.string().optional(),
      webhook: z.string().optional(),
    })
    .optional()
    .describe("Push notification channel credentials & webhook settings."),
  mediaServers: z
    .object({
      embyUrl: z.string().optional(),
      embyApiKey: z.string().optional(),
      jellyfinUrl: z.string().optional(),
      jellyfinApiKey: z.string().optional(),
      plexUrl: z.string().optional(),
      plexToken: z.string().optional(),
      webhookUrl: z.string().optional(),
      delaySeconds: z.number().int().min(0).optional(),
    })
    .optional()
    .describe("External media server refresh endpoints & credentials."),
  overwriteExisting: z
    .boolean()
    .default(false)
    .describe("Must be true (alongside confirm=true) when overwriting or clearing already-configured services."),
  confirm: z
    .boolean()
    .default(false)
    .describe("Explicit user confirmation flag required when overwriting existing services."),
});

const adminDestructiveActionSchema = z
  .object({
    action: z
      .enum([
        "untrack_title",
        "unbind_drive",
        "regenerate_virtual_emby_token",
        "start_docker_update",
      ])
      .describe("High-risk administrative action."),
    confirm: z
      .boolean()
      .default(false)
      .describe("Explicit confirmation (must be true after user confirms)."),
    tmdbId: positiveIntSchema.optional().describe("TMDB ID (required for untrack_title)."),
    mediaType: mediaTypeSchema.optional().describe("Media type (required for untrack_title)."),
    seasonNumber: z.number().int().min(1).optional().describe("Optional season number for untrack_title."),
    storageId: z.string().optional().describe("Cloud drive ID (required for unbind_drive; optional workspace for untrack_title)."),
    tag: z.string().optional().describe("Target release tag (optional for start_docker_update)."),
  })
  .superRefine((val, ctx) => {
    if (val.action === "untrack_title") {
      if (!val.tmdbId) {
        ctx.addIssue({ code: "custom", path: ["tmdbId"], message: "tmdbId is required for untrack_title." });
      }
      if (!val.mediaType) {
        ctx.addIssue({ code: "custom", path: ["mediaType"], message: "mediaType is required for untrack_title." });
      }
    }
    if (val.action === "unbind_drive" && !val.storageId?.trim()) {
      ctx.addIssue({ code: "custom", path: ["storageId"], message: "storageId is required for unbind_drive." });
    }
  });

const TOOL_REGISTRY: RegisteredTool<z.ZodObject<z.ZodRawShape>>[] = [
  // Read-only (7)
  defineTool({
    name: "search_media",
    description: "Search TMDB for movies, TV shows, or anime by title, alias, or natural-language description, including library tracking status.",
    annotations: READ_ONLY_ANNOTATIONS,
    schema: searchMediaSchema,
    handler: (accountId, args) => searchMediaService(accountId, stripUndefinedDeep<SearchMediaInput>(args)),
  }),
  defineTool({
    name: "list_library",
    description: "List tracked titles in the library with season progress, missing aired episode counts, pending replacements, and connected cloud drives.",
    annotations: READ_ONLY_ANNOTATIONS,
    schema: listLibrarySchema,
    handler: (accountId, args) => listLibraryService(accountId, stripUndefinedDeep<ListLibraryInput>(args)),
  }),
  defineTool({
    name: "inspect_title",
    description: "Inspect full details for a title by TMDB ID and mediaType: seasons, episodes, drive copies, user replacement messages, rejected sources, local subtitles, and memories.",
    annotations: READ_ONLY_ANNOTATIONS,
    schema: inspectTitleSchema,
    handler: (accountId, args) => inspectTitleService(accountId, stripUndefinedDeep<InspectTitleInput>(args)),
  }),
  defineTool({
    name: "search_subtitles",
    description: "Search subtitles either online via assrt.net (source='assrt') or locally installed external subtitles for a title (source='local').",
    annotations: READ_ONLY_ANNOTATIONS,
    schema: searchSubtitlesSchema,
    handler: (accountId, args) => {
      const payload: SearchSubtitlesInput =
        args.source === "assrt"
          ? { source: "assrt", query: args.query ?? "" }
          : {
              source: "local",
              tmdbId: args.tmdbId!,
              ...(args.mediaType !== undefined ? { mediaType: args.mediaType } : {}),
              ...(args.seasonNumber !== undefined ? { seasonNumber: args.seasonNumber } : {}),
            };
      return searchSubtitlesService(accountId, payload);
    },
  }),
  defineTool({
    name: "get_activity",
    description: "Get active/queued workflow runs, recent completed acquisitions, and notifications, or pass runId to diagnose a specific run including foreign-work findings.",
    annotations: READ_ONLY_ANNOTATIONS,
    schema: getActivitySchema,
    handler: (accountId, args) => getActivityService(accountId, stripUndefinedDeep<GetActivityInput>(args)),
  }),
  defineTool({
    name: "get_system_status",
    description: "Read overall system health: deployment mode, remote access, drive status, masked media server config, Virtual Emby status, attention items, service pills, updates, and mcp:admin state.",
    annotations: READ_ONLY_ANNOTATIONS,
    schema: getSystemStatusSchema,
    handler: (accountId) => getSystemStatusService(accountId),
  }),
  defineTool({
    name: "get_config_and_memory",
    description: "Read masked user configuration/preferences, agent memory stats, and global or title-scoped agent memories.",
    annotations: READ_ONLY_ANNOTATIONS,
    schema: getConfigAndMemorySchema,
    handler: (accountId, args) => getConfigAndMemoryService(accountId, stripUndefinedDeep<GetConfigAndMemoryInput>(args)),
  }),

  // Safe Writes (7)
  defineTool({
    name: "acquire_media",
    description: "Search/resolve and queue a movie, TV season, remaining seasons, full series, or unreleased movie reservation to cloud drive.",
    annotations: SAFE_WRITE_ANNOTATIONS,
    schema: acquireMediaSchema,
    handler: (accountId, args) => acquireMediaService(accountId, stripUndefinedDeep<AcquireMediaServiceInput>(args)),
  }),
  defineTool({
    name: "import_foreign_work",
    description: "Import confirmed foreign-work files discovered during a workflow run into a specified movie title and year directory.",
    annotations: SAFE_WRITE_ANNOTATIONS,
    schema: importForeignWorkSchema,
    handler: (accountId, args) => importForeignWorkService(accountId, args),
  }),
  defineTool({
    name: "request_replacement",
    description: "Submit a conversational replacement request for a tracked title or specific episodes. Note: old cloud-drive files are preserved safely for manual deletion.",
    annotations: SAFE_WRITE_ANNOTATIONS,
    schema: requestReplacementSchema,
    handler: (accountId, args) => requestReplacementService(accountId, stripUndefinedDeep<RequestReplacementInput>(args)),
  }),
  defineTool({
    name: "manage_replacement",
    description: "Manage existing replacement requests: edit or withdraw a pending message, process_now, mark episodes keep_as_is, or restore kept episodes back to pending.",
    annotations: SAFE_WRITE_ANNOTATIONS,
    schema: manageReplacementSchema,
    handler: (accountId, args) => manageReplacementService(accountId, stripUndefinedDeep<ManageReplacementInput>(args)),
  }),
  defineTool({
    name: "install_subtitle",
    description: "Install external Chinese/other subtitles for a title either from an assrt.net candidateId or inline UTF-8/Base64 subtitle content (subject to the 128 KiB /api/mcp request limit; use source='assrt' for larger files).",
    annotations: SAFE_WRITE_ANNOTATIONS,
    schema: installSubtitleSchema,
    handler: (accountId, args) => installSubtitleService(accountId, stripUndefinedDeep<InstallSubtitleInput>(args)),
  }),
  defineTool({
    name: "run_workflow_action",
    description: "Trigger an immediate full patrol sweep ('patrol_now') or retry a failed workflow run ('retry_run').",
    annotations: SAFE_WRITE_ANNOTATIONS,
    schema: runWorkflowActionSchema,
    handler: (accountId, args) => runWorkflowActionService(accountId, stripUndefinedDeep<RunWorkflowActionInput>(args)),
  }),
  defineTool({
    name: "update_preferences",
    description: "Update safe user preferences (quality/selection/language/sweep times/patrol concurrency) or run safe actions (memory toggle, drive test/order, Virtual Emby toggle/backfill, test LLM/push/media refresh, check updates, auto-update, restore free LLM).",
    annotations: SAFE_WRITE_ANNOTATIONS,
    schema: updatePreferencesSchema,
    handler: (accountId, args) => updatePreferencesService(accountId, stripUndefinedDeep<UpdatePreferencesInput>(args)),
  }),

  // Media Destructive Writes (3)
  defineTool({
    name: "cancel_run",
    description: "Cancel a queued workflow run. WARNING: cancelling a queued initial acquisition run also removes tracking for that title; cancelling a replacement run returns its user message to pending patrol.",
    annotations: DESTRUCTIVE_WRITE_ANNOTATIONS,
    schema: cancelRunSchema,
    handler: (accountId, args) => cancelRunService(accountId, args),
  }),
  defineTool({
    name: "delete_subtitle",
    description: "Delete a locally stored external subtitle file and record by subtitleId (lsub_<hex>).",
    annotations: DESTRUCTIVE_WRITE_ANNOTATIONS,
    schema: deleteSubtitleSchema,
    handler: (accountId, args) => deleteSubtitleService(accountId, args),
  }),
  defineTool({
    name: "delete_agent_memory",
    description: "Delete a global or title-scoped agent memory note by exact name.",
    annotations: DESTRUCTIVE_WRITE_ANNOTATIONS,
    schema: deleteAgentMemorySchema,
    handler: (accountId, args) => deleteAgentMemoryService(accountId, stripUndefinedDeep<DeleteAgentMemoryInput>(args)),
  }),

  // Opt-In Admin (2, gated by mcp:admin)
  defineTool({
    name: "admin_manage_endpoints",
    description: "[mcp:admin] Modify or clear service endpoints and secrets (LLM, PanSou, Prowlarr, Haisou, Jev, TMDB, assrt, push webhooks, media servers). Enforces masked-secret rejection, URL-swap secret guard, and overwrite confirmation.",
    adminOnly: true,
    annotations: DESTRUCTIVE_WRITE_ANNOTATIONS,
    schema: adminManageEndpointsSchema,
    handler: (accountId, args) => adminManageEndpointsService(accountId, stripUndefinedDeep<AdminManageEndpointsInput>(args)),
  }),
  defineTool({
    name: "admin_destructive_action",
    description: "[mcp:admin] Execute high-risk admin actions (untrack_title, unbind_drive, regenerate_virtual_emby_token, start_docker_update). Always requires confirm=true.",
    adminOnly: true,
    annotations: DESTRUCTIVE_WRITE_ANNOTATIONS,
    schema: adminDestructiveActionSchema,
    handler: (accountId, args) =>
      adminDestructiveActionService(accountId, stripUndefinedDeep<AdminDestructiveActionInput>(args)),
  }),
];

const TOOL_BY_NAME = new Map<string, RegisteredTool<z.ZodObject<z.ZodRawShape>>>(
  TOOL_REGISTRY.map((t) => [t.name, t]),
);

const CACHED_TOOL_DEFINITIONS = new Map<string, McpToolDefinition>(
  TOOL_REGISTRY.map((t) => [
    t.name,
    {
      name: t.name,
      description: t.description,
      inputSchema: zodToMcpInputSchema(t.schema),
      annotations: t.annotations,
    },
  ]),
);

export function createMcpToolsHandler(accountId: string): {
  listTools: () => Promise<McpToolDefinition[]>;
  callTool: (name: string, args: unknown) => Promise<McpToolCallResult>;
} {
  return {
    listTools: async () => {
      const repo = getWorkflowRepository();
      const adminStatus = await getMcpAdminStatus(repo);
      return TOOL_REGISTRY.filter((t) => !t.adminOnly || adminStatus.enabled).map(
        (t) => CACHED_TOOL_DEFINITIONS.get(t.name)!,
      );
    },
    callTool: async (name: string, args: unknown) => {
      const tool = TOOL_BY_NAME.get(name);
      if (!tool) {
        throw new McpRpcError(-32602, `Unknown tool: ${name}`);
      }

      const rawInput = args && typeof args === "object" && !Array.isArray(args) ? args : {};
      const parsed = tool.schema.safeParse(rawInput);
      if (!parsed.success) {
        const summary = parsed.error.issues
          .map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`)
          .join("; ");
        return {
          isError: true,
          content: [{ type: "text", text: `[VALIDATION_ERROR] ${summary}` }],
          structuredContent: {
            code: "VALIDATION_ERROR",
            message: summary || "Invalid tool arguments.",
            details: {
              issues: parsed.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
              })),
            },
          },
        };
      }

      try {
        const result = await tool.handler(accountId, parsed.data);
        return formatServiceResult(result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [{ type: "text", text: `[INTERNAL_ERROR] ${message}` }],
          structuredContent: {
            code: "INTERNAL_ERROR",
            message,
          },
        };
      }
    },
  };
}
