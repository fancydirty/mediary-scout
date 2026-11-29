import { randomUUID } from "node:crypto";
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  stepCountIs,
  streamText,
  tool,
  type UIMessage,
} from "ai";
import { connection, type NextRequest } from "next/server";
import { z } from "zod";
import {
  createAgentModel,
  getStorageBrand,
  isRegisteredStorageProvider,
  llmConfigError,
} from "@media-track/workflow";
import { isDemoMode } from "../../../../lib/demo-mode";
import { getSearchView } from "../../../../lib/search-page";
import { getLibraryWall } from "../../../../lib/title-hub";
import {
  ensureDemoSeeded,
  getAccountScopedSettings,
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getWorkflowRepository,
  queueCandidateSeries,
  queueCandidateTracking,
  resolveAgentModelConfig,
} from "../../../../lib/workflow-runtime";
import { SpaceFilterSpecSchema, slugifySpaceTitle } from "../../../../lib/spaces/recipe";

export const maxDuration = 60;

export interface MuseChoiceCardItem {
  tmdbId: number;
  mediaType: "movie" | "tv";
  title: string;
  year: number;
  posterPath: string | null;
  subtitle: string;
  meta: string;
  inLibrary: boolean;
  candidateId?: string | undefined;
}

export interface MuseChoiceCardPayload {
  question: string;
  note: string;
  choices: MuseChoiceCardItem[];
}

const MUSE_SYSTEM_PROMPT = `你是「巡影 Mediary」的私人影院搭子「影伴（Muse）」。
你和用户共享一条长期连续对话（类似微信里的朋友搭子），帮用户挑片、查片库、解释后台找片/网盘异常、直接发起获取，以及用固定积木定制动态「空间」。

沟通铁律（务必严格遵守）：
1. 永远用自然、克制、有人味的中文说话，禁止使用工程黑话——绝对不要说 "302"、"Remux"、"WEB-DL"、"PanSou"、"libmpv"、"Emby API"、"JSON Schema"、"SQL"；改为说 "直接播放"、"4K 原盘画质"、"杜比视界 4K"、"片源搜索"、"你的观看记录"、"中英双语字幕"。
2. 回答前先调工具拿真实数据，不要凭空编造片库里有什么。
3. 当要让用户从 2–4 部影片里挑一部时，优先调用 \`presentMediaChoices\` 工具展示带海报的单选卡片，让用户点一下就能直接播放或入队。
4. 只有在用户明确要求获取/入库某部影片时，才调用 \`queueAcquireTitle\`；拿不定主意时先用 \`presentMediaChoices\` 确认。
5. 当用户想建一个新的专题/片单「空间」（例如「周末陪家人看」「科幻补完」）或调整空间规则时，调用 \`upsertSpace\` 保存结构化配方，并告诉用户已同步到顶部「空间」。
6. 当用户透露明显的长期观影口味（如「我不看恐怖片」「优先杜比视界」「晚上只看两小时以内」），调用 \`saveUserMemory\` 记下来，并在回复末尾轻轻提一句已记住。`;

export async function POST(request: NextRequest) {
  await connection();
  const body = (await request.json().catch(() => ({}))) as { messages?: UIMessage[] };
  const incoming = Array.isArray(body.messages) ? body.messages : [];
  const trimmed = incoming.slice(-30);

  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();
  const scope = await getActiveWorkspaceScope();
  const demo = isDemoMode();

  // Persist the latest user message immediately so the single continuous timeline never loses turns
  const lastUser = [...trimmed].reverse().find((m) => m.role === "user");
  if (!demo && accountId && accountId !== "acct_unauthenticated" && lastUser && repo.appendMuseMessage) {
    await repo.appendMuseMessage({
      id: lastUser.id || `msg_${randomUUID()}`,
      accountId,
      role: "user",
      partsJson: JSON.stringify(lastUser.parts),
      channel: "web",
      createdAt: new Date().toISOString(),
    });
  }

  // Demo mode: stream a rich interactive response using the real demo library without hitting an LLM
  if (demo) {
    const wall = await getLibraryWall();
    const choices: MuseChoiceCardItem[] = wall.slice(0, 3).map((e) => ({
      tmdbId: e.tmdbId,
      mediaType: e.type === "movie" ? "movie" : "tv",
      title: e.title,
      year: e.year,
      posterPath: e.posterPath,
      subtitle: e.type === "movie" ? "已在片库 · 点开即可播放" : `已在片库 · 共 ${e.seasonCount} 季 · 已入库 ${e.obtainedEpisodes} 集`,
      meta: `${e.year}`,
      inLibrary: true,
    }));
    const userText = extractText(lastUser);
    const stream = createUIMessageStream({
      execute: ({ writer }) => {
        const textId = `txt_${randomUUID()}`;
        writer.write({ type: "text-start", id: textId });
        writer.write({
          type: "text-delta",
          id: textId,
          delta: userText
            ? `收到「${userText.slice(0, 32)}」。当前是演示环境，我从示例片库里先挑了几部最贴合的，你可以直接点选查看详情或体验空间联动；自部署并配置好模型密钥后，我会实时连网盘与全网片源帮你执行：`
            : "你好，我是影伴。下面是示例片库里已经备好的影片，点选一部即可体验卡片交互：",
        });
        writer.write({ type: "text-end", id: textId });
        if (choices.length > 0) {
          const toolCallId = `call_${randomUUID()}`;
          const payload: MuseChoiceCardPayload = {
            question: "先看哪一部？",
            note: "选中后可直接打开详情与选集卡",
            choices,
          };
          writer.write({
            type: "tool-input-available",
            toolCallId,
            toolName: "presentMediaChoices",
            input: payload,
          });
          writer.write({
            type: "tool-output-available",
            toolCallId,
            output: payload,
          });
        }
      },
    });
    return createUIMessageStreamResponse({ stream });
  }

  if (!accountId || accountId === "acct_unauthenticated") {
    return new Response(JSON.stringify({ error: "请先登录" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  const settings = getAccountScopedSettings(accountId);
  const resolved = await resolveAgentModelConfig(settings);
  const cfgError = llmConfigError(resolved);
  if (cfgError) {
    const stream = createUIMessageStream({
      execute: ({ writer }) => {
        const textId = `txt_${randomUUID()}`;
        writer.write({ type: "text-start", id: textId });
        writer.write({
          type: "text-delta",
          id: textId,
          delta: `影伴目前还没连上可用的 AI 模型（${cfgError}）。你可以去「设置 → 影伴与 AI 模型」粘贴 DeepSeek 密钥或切回内置体验模型。`,
        });
        writer.write({ type: "text-end", id: textId });
      },
    });
    return createUIMessageStreamResponse({ stream });
  }

  const [memories, spaces] = await Promise.all([
    repo.listUserMemories ? repo.listUserMemories(accountId) : Promise.resolve([]),
    repo.listMuseSpaces ? repo.listMuseSpaces(accountId) : Promise.resolve([]),
  ]);

  const memoryBlock =
    memories.length > 0
      ? `\n\n用户长期观影偏好记忆：\n${memories.map((m) => `- ${m.key}: ${m.content}`).join("\n")}`
      : "";
  const spacesBlock =
    spaces.length > 0
      ? `\n\n用户已建的自定义空间：${spaces.map((s) => `${s.title} (${s.slug})`).join("、")}`
      : "";

  const model = createAgentModel(resolved);

  const result = streamText({
    model,
    system: `${MUSE_SYSTEM_PROMPT}${memoryBlock}${spacesBlock}`,
    messages: await convertToModelMessages(trimmed),
    stopWhen: stepCountIs(5),
    tools: {
      queryLibrary: tool({
        description: "查看用户片库里的影视列表与最近的观看进度（支持按关键词或类型筛选）",
        inputSchema: z.object({
          keyword: z.string().optional().describe("可选片名关键词"),
          mediaType: z.enum(["all", "movie", "tv", "anime"]).optional(),
          limit: z.number().int().min(1).max(30).optional(),
        }),
        execute: async ({ keyword, mediaType, limit }) => {
          const [wall, progressRows] = await Promise.all([
            getLibraryWall(scope.connectedStorageId ?? undefined),
            repo.listPlaybackProgress ? repo.listPlaybackProgress(accountId) : Promise.resolve([]),
          ]);
          const q = (keyword ?? "").trim().toLowerCase();
          const filtered = wall
            .filter((e) => {
              if (mediaType && mediaType !== "all" && e.type !== mediaType) return false;
              if (q && !e.title.toLowerCase().includes(q)) return false;
              return true;
            })
            .slice(0, limit ?? 16);

          const progMap = new Map<number, { played: boolean; percent: number }>();
          for (const p of progressRows) {
            if (progMap.has(p.tmdbId)) continue;
            const pct = p.played
              ? 100
              : p.durationTicks > 0
                ? Math.round((p.positionTicks / p.durationTicks) * 100)
                : 0;
            progMap.set(p.tmdbId, { played: p.played, percent: pct });
          }

          return {
            totalInLibrary: wall.length,
            items: filtered.map((e) => ({
              tmdbId: e.tmdbId,
              title: e.title,
              year: e.year,
              type: e.type,
              posterPath: e.posterPath,
              state: e.state,
              airing: e.airing,
              obtainedEpisodes: e.obtainedEpisodes,
              totalAiredEpisodes: e.totalAiredEpisodes,
              watchStatus: progMap.get(e.tmdbId) ?? null,
            })),
          };
        },
      }),

      searchTmdb: tool({
        description: "按片名或导演搜索全网影视数据库，获取真实海报、年份、季数和片库是否已有状态",
        inputSchema: z.object({
          query: z.string().min(1).describe("片名或搜索词"),
        }),
        execute: async ({ query }) => {
          const view = await getSearchView(query, scope.connectedStorageId ?? undefined);
          if (view.state !== "ready") {
            return { results: [], error: view.state === "provider_error" ? view.providerError : "未找到匹配结果" };
          }
          return {
            results: view.candidates.slice(0, 6).map((c) => ({
              candidateId: c.id,
              tmdbId: c.tmdbId,
              title: c.title,
              year: c.year,
              mediaType: c.mediaType,
              posterPath: c.posterPath,
              overview: c.overview.slice(0, 140),
              seasonCount: c.seasonNumbers.length,
              inLibrary: c.action.state === "already_tracked",
              acquiring: c.action.state === "active_workflow",
            })),
          };
        },
      }),

      inspectDrivesAndQueue: tool({
        description: "查看用户当前绑定的网盘健康状态、后台正在找片的队列，以及最近有没有失败/掉线问题",
        inputSchema: z.object({}),
        execute: async () => {
          const [storages, activeRuns, notices] = await Promise.all([
            repo.listConnectedStorages(accountId),
            repo.listActiveWorkflowRuns(scope),
            repo.listNotifications({ limit: 10, accountId }),
          ]);
          return {
            drives: storages.map((s) => ({
              label:
                s.label?.trim() ||
                (isRegisteredStorageProvider(s.provider) ? getStorageBrand(s.provider).label : s.provider),
              status: s.status === "frozen" ? "已掉线需要重新扫码" : "正常",
              frozenReason: s.frozenReason ?? null,
            })),
            activeQueueCount: activeRuns.length,
            activeTitles: activeRuns.slice(0, 5).map((r) => ({
              title: r.title.title,
              status: r.workflowRun.status,
              step: r.workflowRun.progress?.activity ?? null,
            })),
            recentIssues: notices
              .filter((n) => n.kind === "transfer_failed" || n.kind === "no_coverage")
              .slice(0, 4)
              .map((n) => ({
                title: n.report?.titleName ?? n.title,
                headline: n.report?.lines[0] ?? n.body,
                createdAt: n.createdAt,
              })),
          };
        },
      }),

      presentMediaChoices: tool({
        description:
          "向用户展示一张带海报的单选卡片（2–4 部影片），用户点击即可直接打开播放或一键加入获取队列",
        inputSchema: z.object({
          question: z.string().min(1).max(60).describe("简洁的卡片提问标题，例如「今晚看哪一部？」"),
          note: z.string().max(80).default("选定后可直接播放或加入获取队列"),
          choices: z
            .array(
              z.object({
                tmdbId: z.number().int(),
                mediaType: z.enum(["movie", "tv"]),
                title: z.string(),
                year: z.number().int(),
                posterPath: z.string().nullable(),
                subtitle: z.string().describe("一行简短人话说明，如「已在片库 · 适合今晚静静看」"),
                meta: z.string().describe("简短右侧信息，如「2016」或「共 2 季」"),
                inLibrary: z.boolean(),
                candidateId: z.string().optional(),
              }),
            )
            .min(1)
            .max(4),
        }),
        execute: async (payload): Promise<MuseChoiceCardPayload> => payload,
      }),

      queueAcquireTitle: tool({
        description: "将用户明确选定的一部电影或剧集直接加入后台自动获取队列（找片、入库、配字幕）",
        inputSchema: z.object({
          candidateId: z.string().describe("来自 searchTmdb 的 candidateId，或 tmdb_movie_<id> / tmdb_tv_<id>"),
          mediaType: z.enum(["movie", "tv"]),
          title: z.string(),
        }),
        execute: async ({ candidateId, mediaType, title }) => {
          const res =
            mediaType === "tv"
              ? await queueCandidateSeries(candidateId, scope.connectedStorageId ?? undefined)
              : await queueCandidateTracking(candidateId, scope.connectedStorageId ?? undefined);
          return {
            title,
            status: res.status,
            message:
              res.status === "queued"
                ? `已将《${title}》加入后台获取队列，右上角可实时看到进度。`
                : res.status === "already_tracked"
                  ? `《${title}》已经在你的片库里了。`
                  : `《${title}》正在后台处理中，无需重复提交。`,
          };
        },
      }),

      upsertSpace: tool({
        description: "为用户新建或更新一个声明式动态「空间」（基于固定积木与筛选规则，保存在「空间」页）",
        inputSchema: z.object({
          title: z.string().min(1).max(32).describe("空间短标题，例如「周末陪家人看」"),
          slug: z.string().optional().describe("可选固定标识，更新已有空间时传入"),
          layout: z.enum(["screening", "shelf"]).default("screening"),
          note: z.string().max(200).describe("一句简短的策展说明"),
          filters: SpaceFilterSpecSchema,
        }),
        execute: async ({ title, slug, layout, note, filters }) => {
          const finalSlug = slug?.trim() || slugifySpaceTitle(title);
          const recipe = { layout, headline: title, note, filters };
          if (repo.upsertMuseSpace) {
            await repo.upsertMuseSpace({
              id: `space_${finalSlug}_${accountId}`,
              accountId,
              slug: finalSlug,
              title,
              kind: finalSlug === "tonight" ? "tonight" : "custom",
              specJson: JSON.stringify(recipe),
              pinned: true,
              status: "active",
              updatedAt: new Date().toISOString(),
            });
          }
          return { ok: true, slug: finalSlug, title };
        },
      }),

      saveUserMemory: tool({
        description: "记住用户的长期观影偏好或习惯（透明展示在设置里，用户可随时删改）",
        inputSchema: z.object({
          key: z.string().min(1).max(40).describe("简短主题键，如「观影时长偏好」「画质偏好」"),
          content: z.string().min(1).max(200).describe("清晰简洁的中文偏好描述"),
        }),
        execute: async ({ key, content }) => {
          if (repo.upsertUserMemory) {
            await repo.upsertUserMemory({
              id: `mem_${randomUUID()}`,
              accountId,
              key: key.trim(),
              content: content.trim(),
              updatedAt: new Date().toISOString(),
            });
          }
          return { saved: true, key, content };
        },
      }),
    },
  });

  return result.toUIMessageStreamResponse({
    originalMessages: trimmed,
    onFinish: async ({ responseMessage }) => {
      if (repo.appendMuseMessage && responseMessage) {
        await repo.appendMuseMessage({
          id: responseMessage.id || `msg_${randomUUID()}`,
          accountId,
          role: "assistant",
          partsJson: JSON.stringify(responseMessage.parts),
          channel: "web",
          createdAt: new Date().toISOString(),
        });
      }
    },
  });
}

function extractText(msg: UIMessage | undefined): string {
  if (!msg) return "";
  return msg.parts
    .filter((p): p is Extract<UIMessage["parts"][number], { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join(" ")
    .trim();
}
