import { getActivityView } from "../activity-view";
import { readAgentConfig } from "../agent-api/config-io";
import { getDetailView } from "../title-hub";
import { getWorkflowRepository } from "../workflow-runtime";
import {
  McpRpcError,
  type McpPromptDefinition,
  type McpPromptMessage,
  type McpResourceContent,
  type McpResourceDefinition,
  type McpResourceTemplateDefinition,
} from "./protocol";

const STATIC_RESOURCES: McpResourceDefinition[] = [
  {
    uri: "mediary://library/summary",
    name: "Library Summary",
    description: "Read-only summary of tracked movies, TV shows, anime, and missing aired episodes.",
    mimeType: "application/json",
  },
  {
    uri: "mediary://activity/recent",
    name: "Recent Activity",
    description: "Active queue/running workflows and recent completed acquisition notifications.",
    mimeType: "application/json",
  },
  {
    uri: "mediary://config/current",
    name: "Current Configuration",
    description: "Current Mediary Scout preferences, service endpoints, and masked credentials.",
    mimeType: "application/json",
  },
];

const RESOURCE_TEMPLATES: McpResourceTemplateDefinition[] = [
  {
    uriTemplate: "mediary://title/{mediaType}/{tmdbId}",
    name: "Title Detail",
    description:
      "Read-only detail view for a movie, tv, or anime title by TMDB ID (seasons, episodes, drive copies).",
    mimeType: "application/json",
  },
];

const PROMPTS: McpPromptDefinition[] = [
  {
    name: "find-and-acquire",
    description:
      "Search for a movie, TV series, or anime by title or description, check library status, and acquire safely.",
    arguments: [
      {
        name: "query",
        description: "Movie/show title, alias, or natural-language description",
        required: false,
      },
      {
        name: "mediaType",
        description: "Optional media type hint: movie, tv, or anime",
        required: false,
      },
    ],
  },
  {
    name: "report-bad-resource",
    description:
      "Inspect a tracked title's current files/episodes and submit or manage a conversational replacement request.",
    arguments: [
      {
        name: "title",
        description: "Title name or TMDB ID",
        required: false,
      },
      {
        name: "issue",
        description: "Description of what is wrong with the current file (e.g. wrong language, hardcoded subs, corrupt)",
        required: false,
      },
    ],
  },
  {
    name: "troubleshoot-download",
    description:
      "Diagnose a slow, stalled, or failed acquisition run, check foreign-work findings and drive/service health.",
    arguments: [
      {
        name: "runId",
        description: "Optional workflow run ID to inspect",
        required: false,
      },
      {
        name: "title",
        description: "Optional title name to locate active or recent runs",
        required: false,
      },
    ],
  },
];

export function listMcpResources(): McpResourceDefinition[] {
  return STATIC_RESOURCES;
}

export function listMcpResourceTemplates(): McpResourceTemplateDefinition[] {
  return RESOURCE_TEMPLATES;
}

export async function readMcpResource(
  uri: string,
  ownerAccountId: string,
): Promise<{ contents: McpResourceContent[] }> {
  const repo = getWorkflowRepository();

  if (uri === "mediary://library/summary") {
    const states = await repo.listTrackedSeasonStates(ownerAccountId);
    const byTitle = new Map<
      string,
      {
        tmdbId: number;
        mediaType: "movie" | "tv" | "anime";
        title: string;
        year: number;
        seasons: number;
        obtainedEpisodes: number;
        airedEpisodes: number;
        missingAiredCount: number;
      }
    >();

    for (const state of states) {
      const key = `${state.title.type === "movie" ? "movie" : "tv"}:${state.title.tmdbId}`;
      const existing = byTitle.get(key) ?? {
        tmdbId: state.title.tmdbId,
        mediaType: state.title.type,
        title: state.title.title,
        year: state.title.year,
        seasons: 0,
        obtainedEpisodes: 0,
        airedEpisodes: 0,
        missingAiredCount: 0,
      };
      existing.seasons += 1;
      for (const ep of state.episodes) {
        if (ep.obtained) {
          existing.obtainedEpisodes += 1;
        }
        if (ep.airStatus === "aired") {
          existing.airedEpisodes += 1;
          if (!ep.obtained) {
            existing.missingAiredCount += 1;
          }
        }
      }
      byTitle.set(key, existing);
    }

    const titles = [...byTitle.values()];
    const payload = {
      accountId: ownerAccountId,
      totalTitles: titles.length,
      countsByType: {
        movie: titles.filter((t) => t.mediaType === "movie").length,
        tv: titles.filter((t) => t.mediaType === "tv").length,
        anime: titles.filter((t) => t.mediaType === "anime").length,
      },
      titlesWithMissingAired: titles.filter((t) => t.missingAiredCount > 0),
      titles,
    };
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  }

  if (uri === "mediary://activity/recent") {
    const activity = await getActivityView({
      repository: repo,
      accountId: ownerAccountId,
    });
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(activity, null, 2),
        },
      ],
    };
  }

  if (uri === "mediary://config/current") {
    const config = await readAgentConfig(ownerAccountId);
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(config, null, 2),
        },
      ],
    };
  }

  const titleMatch = /^mediary:\/\/title\/(movie|tv|anime)\/(\d+)$/.exec(uri);
  if (titleMatch) {
    const mediaType = titleMatch[1] as "movie" | "tv" | "anime";
    const tmdbId = Number(titleMatch[2]);
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
      throw new McpRpcError(-32602, "Invalid tmdbId in resource URI");
    }
    const detail = await getDetailView(tmdbId, undefined, mediaType, {
      accountId: ownerAccountId,
    });
    if (!detail) {
      throw new McpRpcError(-32002, `Title not found: ${mediaType}/${tmdbId}`);
    }
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(detail, null, 2),
        },
      ],
    };
  }

  throw new McpRpcError(-32002, `Resource not found: ${uri}`);
}

export function listMcpPrompts(): McpPromptDefinition[] {
  return PROMPTS;
}

export function getMcpPrompt(
  name: string,
  args: Record<string, string>,
): { description?: string; messages: McpPromptMessage[] } {
  const prompt = PROMPTS.find((p) => p.name === name);
  if (!prompt) {
    throw new McpRpcError(-32602, `Unknown prompt: ${name}`);
  }

  if (name === "find-and-acquire") {
    const queryHint = args.query ? ` for "${args.query}"` : "";
    const typeHint = args.mediaType ? ` (preferred mediaType: ${args.mediaType})` : "";
    return {
      ...(prompt.description !== undefined ? { description: prompt.description } : {}),
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Help me find and acquire media${queryHint}${typeHint} in Mediary Scout:\n` +
              `1. Call \`search_media\` first to resolve exact TMDB candidates (supports titles and natural-language descriptions).\n` +
              `2. Call \`list_library\` or \`inspect_title\` to see whether it is already tracked or partially obtained.\n` +
              `3. If multiple candidates match or \`acquire_media\` returns \`AMBIGUOUS_MATCH\`, present the top candidates with year and TMDB ID and ask me to confirm before queuing.\n` +
              `4. Once confirmed, call \`acquire_media\` with the exact \`tmdbId\`, \`mediaType\`, and desired \`mode\` (\`movie\`, \`season\`, \`remaining\`, \`series\`, or \`reserve\` for unreleased movies).`,
          },
        },
      ],
    };
  }

  if (name === "report-bad-resource") {
    const titleHint = args.title ? ` for "${args.title}"` : "";
    const issueHint = args.issue ? `\nReported issue: ${args.issue}` : "";
    return {
      ...(prompt.description !== undefined ? { description: prompt.description } : {}),
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Help me report a bad file and request a replacement${titleHint}:${issueHint}\n` +
              `1. Locate the tracked title via \`list_library\` and inspect it with \`inspect_title\`.\n` +
              `2. Confirm which season/episode tags (if TV/anime) are affected and check existing rejected sources or pending replacements.\n` +
              `3. Call \`request_replacement\` with clear guidance on what to replace and what quality/audio/subtitle traits to prefer.\n` +
              `4. Remind me that old cloud-drive files are kept safely on the drive and must be deleted manually after verifying the replacement.`,
          },
        },
      ],
    };
  }

  // troubleshoot-download
  const runHint = args.runId ? ` (runId: ${args.runId})` : "";
  const titleHint = args.title ? ` for "${args.title}"` : "";
  return {
    ...(prompt.description !== undefined ? { description: prompt.description } : {}),
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text:
            `Troubleshoot a Mediary Scout download/workflow issue${titleHint}${runHint}:\n` +
            `1. Call \`get_activity\` to list active/queued runs and recent notifications.\n` +
            `2. Call \`get_activity\` with \`runId\` on the target run to inspect stage progress, transfer attempts, audit events, and any \`foreign_work_detected\` findings.\n` +
            `3. Call \`get_system_status\` to check for frozen cloud drives, missing LLM/TMDB/PanSou configuration, or attention alerts.\n` +
            `4. Summarize the exact root cause and recommend next actions (\`run_workflow_action\` retry/patrol, \`cancel_run\`, drive reconnect in Settings, or \`import_foreign_work\`).`,
        },
      },
    ],
  };
}
