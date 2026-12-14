import {
  queueReplaceRequest,
  USER_MESSAGE_LIMITS,
  validateUserMessageInput,
  WorkspaceNotFoundError,
  type MediaType,
  type UserMessage,
} from "@media-track/workflow";
import {
  keepMustWait,
  parsePendingRows,
  pendingRowsFitWork,
  pickWorkForMessage,
  resolveMessageWorksWithStates,
} from "../user-message-server";
import { KEEP_BUSY_HINT } from "../user-message-state";
import {
  acquireLlmPreflightError,
  getActiveWorkspaceScope,
  getWorkflowRepository,
} from "../workflow-runtime";
import {
  assertWritable,
  fail,
  isWorkspaceNotFoundError,
  normalizeAcquisitionMediaType,
  normalizeStorageIdParam,
  ok,
  parsePositiveIntId,
  type ServiceResult,
} from "./types";

const OLD_FILES_RETENTION_REMINDER =
  "注意：系统不会自动删除网盘上的旧文件，换源完成后旧文件路径会随回复返回，供你手动确认删除。";

export interface RequestReplacementInput {
  tmdbId: number;
  mediaType: MediaType;
  body: string;
  episodeTags?: string[];
  storageId?: string;
  processNow?: boolean;
}

export interface RequestReplacementResult {
  message: UserMessage;
  processNow: boolean;
  queueStatus: "queued" | "already_running" | "patrol_pending";
  workflowRunId?: string | null;
}

export async function requestReplacementService(
  accountId: string,
  input: RequestReplacementInput,
): Promise<ServiceResult<RequestReplacementResult>> {
  const writable = assertWritable();
  if (!writable.ok) return writable;

  const tmdbId = parsePositiveIntId(input.tmdbId);
  if (!tmdbId) {
    return fail("VALIDATION_ERROR", "tmdbId 必须是正整数。");
  }
  const normalizedType = normalizeAcquisitionMediaType(input.mediaType);
  if (!normalizedType) {
    return fail("VALIDATION_ERROR", "mediaType 仅支持 movie、tv 或 anime。");
  }

  const trimmedBody = typeof input.body === "string" ? input.body.trim() : input.body;
  const episodeTags = input.episodeTags ?? [];
  const validationError = validateUserMessageInput({ body: trimmedBody, episodeTags });
  if (validationError) {
    return fail("VALIDATION_ERROR", validationError);
  }

  const processNow = input.processNow !== false;
  const storageId = normalizeStorageIdParam(input.storageId);

  try {
    const repo = getWorkflowRepository();
    const scope = await getActiveWorkspaceScope(storageId, accountId);
    const { works, states } = await resolveMessageWorksWithStates({
      repo,
      scope,
      tmdbId,
      mediaType: normalizedType,
    });
    const firstWork = works[0] ?? null;
    if (!firstWork) {
      return fail("NOT_TRACKED", "这部作品没有在当前网盘上追踪。");
    }

    const targetWork =
      (await pickWorkForMessage({ repo, scope, works, states, episodeTags })) ?? firstWork;

    const storages = await repo.listConnectedStorages(accountId);
    if (targetWork.drive) {
      const drive = storages.find((s) => s.id === targetWork.drive);
      if (drive?.status === "frozen") {
        return fail("DRIVE_FROZEN", "这块网盘登录已失效，请重新绑定后再发起换源。", {
          remediation: "请到设置 → 网盘连接重新绑定该网盘。",
        });
      }
    }

    if (processNow) {
      const llmError = await acquireLlmPreflightError(accountId);
      if (llmError) {
        return fail("LLM_NOT_CONFIGURED", llmError, {
          remediation: "请在设置中补全 AI 模型的 Base URL 与 Model ID，或传 processNow: false 留待巡检处理。",
        });
      }
    }

    const nowIso = new Date().toISOString();
    const message = await repo.createUserMessage({
      ...targetWork,
      body: trimmedBody,
      episodeTags,
      now: nowIso,
    });

    if (!processNow) {
      return ok(
        {
          message,
          processNow: false,
          queueStatus: "patrol_pending",
        },
        `已记录换源留言，将在下次巡检时处理。${OLD_FILES_RETENTION_REMINDER}`,
      );
    }

    await repo.markUserMessagesUrgent({ ...targetWork, now: nowIso });
    const queued = await queueReplaceRequest({
      repository: repo,
      work: targetWork,
      origin: "user",
    });
    if (queued.status === "not_tracked") {
      return fail("NOT_TRACKED", "这部作品已不在当前网盘追踪。");
    }
    const queueStatus = queued.status === "queued" ? "queued" : "already_running";
    const statusText =
      queueStatus === "queued"
        ? "已立即加入换源队列。"
        : "已有任务正在运行，换源请求将在当前任务完成后立即排队处理。";
    return ok(
      {
        message: { ...message, urgent: true },
        processNow: true,
        queueStatus,
        workflowRunId: queued.workflowRunId ?? null,
      },
      `${statusText}${OLD_FILES_RETENTION_REMINDER}`,
    );
  } catch (error) {
    if (error instanceof WorkspaceNotFoundError || isWorkspaceNotFoundError(error)) {
      return fail("NOT_FOUND", `未找到工作区网盘：${storageId ?? ""}`);
    }
    return fail("INTERNAL_ERROR", `发起换源留言失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface PendingEpisodeRowInput {
  episode: string;
  messageId: string;
  requestedAt: string;
}

export type ManageReplacementInput =
  | {
      action: "edit";
      messageId: string;
      body: string;
      episodeTags?: string[];
    }
  | {
      action: "withdraw";
      messageId: string;
    }
  | {
      action: "process_now";
      tmdbId: number;
      mediaType: MediaType;
      storageId?: string;
    }
  | {
      action: "keep_as_is";
      tmdbId: number;
      mediaType: MediaType;
      episodes: string[];
      storageId?: string;
    }
  | {
      action: "restore";
      tmdbId: number;
      mediaType: MediaType;
      rows: PendingEpisodeRowInput[];
      storageId?: string;
    };

export async function manageReplacementService(
  accountId: string,
  input: ManageReplacementInput,
): Promise<ServiceResult<Record<string, unknown>>> {
  const writable = assertWritable();
  if (!writable.ok) return writable;

  const repo = getWorkflowRepository();

  if (input.action === "edit") {
    const messageId = typeof input.messageId === "string" ? input.messageId.trim() : "";
    if (!messageId) {
      return fail("VALIDATION_ERROR", "messageId 不能为空。");
    }
    const trimmedBody = typeof input.body === "string" ? input.body.trim() : input.body;
    const episodeTags = input.episodeTags ?? [];
    const validationError = validateUserMessageInput({ body: trimmedBody, episodeTags });
    if (validationError) {
      return fail("VALIDATION_ERROR", validationError);
    }
    const edited = await repo.editUserMessage({
      accountId,
      id: messageId,
      body: trimmedBody,
      episodeTags,
      now: new Date().toISOString(),
    });
    if (!edited) {
      return fail("MESSAGE_ALREADY_CLAIMED", "agent 已经开始处理或撤回了这条留言，无法修改。");
    }
    return ok({ action: "edit", message: edited }, "已修改待处理换源留言。");
  }

  if (input.action === "withdraw") {
    const messageId = typeof input.messageId === "string" ? input.messageId.trim() : "";
    if (!messageId) {
      return fail("VALIDATION_ERROR", "messageId 不能为空。");
    }
    const withdrawn = await repo.withdrawUserMessage({
      accountId,
      id: messageId,
      now: new Date().toISOString(),
    });
    if (!withdrawn) {
      return fail("MESSAGE_ALREADY_CLAIMED", "agent 已经开始处理或已不存在该留言，无法撤回。");
    }
    return ok({ action: "withdraw", messageId, withdrawn: true }, "已撤回换源留言。");
  }

  const tmdbId = parsePositiveIntId(input.tmdbId);
  if (!tmdbId) {
    return fail("VALIDATION_ERROR", "tmdbId 必须是正整数。");
  }
  const normalizedType = normalizeAcquisitionMediaType(input.mediaType);
  if (!normalizedType) {
    return fail("VALIDATION_ERROR", "mediaType 仅支持 movie、tv 或 anime。");
  }
  const storageId = normalizeStorageIdParam(input.storageId);

  try {
    const scope = await getActiveWorkspaceScope(storageId, accountId);
    const { works, states } = await resolveMessageWorksWithStates({
      repo,
      scope,
      tmdbId,
      mediaType: normalizedType,
    });
    const work = works[0] ?? null;
    if (!work) {
      return fail("NOT_TRACKED", "这部作品没有在当前网盘上追踪。");
    }

    if (input.action === "process_now") {
      const llmError = await acquireLlmPreflightError(accountId);
      if (llmError) {
        return fail("LLM_NOT_CONFIGURED", llmError, {
          remediation: "请在设置中补全 AI 模型的 Base URL 与 Model ID。",
        });
      }
      const [storages, messageLists] = await Promise.all([
        repo.listConnectedStorages(work.accountId),
        Promise.all(works.map((candidateWork) => repo.listUserMessages(candidateWork))),
      ]);
      const worksWithPending = works.filter((_, index) =>
        messageLists[index]?.some((m) => m.status === "pending"),
      );
      const checkWorks = worksWithPending.length > 0 ? worksWithPending : [work];
      for (const candidateWork of checkWorks) {
        const drive = storages.find((s) => s.id === candidateWork.drive);
        if (drive?.status === "frozen") {
          return fail("DRIVE_FROZEN", "这块网盘登录已失效，重新绑定后再处理。");
        }
      }

      const nowIso = new Date().toISOString();
      const markedCounts = await Promise.all(
        checkWorks.map((candidateWork) => repo.markUserMessagesUrgent({ ...candidateWork, now: nowIso })),
      );
      const targetWorks = checkWorks.filter((_, index) => (markedCounts[index] ?? 0) > 0);
      if (targetWorks.length === 0) {
        return ok(
          { action: "process_now", status: "nothing_waiting" },
          "当前没有等待处理的换源留言。",
        );
      }
      const results = await Promise.all(
        targetWorks.map((targetWork) => queueReplaceRequest({ repository: repo, work: targetWork, origin: "user" })),
      );
      if (results.every((r) => r.status === "not_tracked")) {
        return fail("NOT_TRACKED", "这部作品没有在当前网盘上追踪。");
      }
      const status = results.some((r) => r.status === "queued") ? "queued" : "already_running";
      return ok(
        { action: "process_now", status },
        status === "queued"
          ? `已立即排队处理换源留言。${OLD_FILES_RETENTION_REMINDER}`
          : `已有任务运行中，换源留言将在随后接着处理。${OLD_FILES_RETENTION_REMINDER}`,
      );
    }

    if (input.action === "keep_as_is") {
      const { episodes } = input;
      if (
        !Array.isArray(episodes) ||
        episodes.length === 0 ||
        episodes.length > USER_MESSAGE_LIMITS.tagsMax ||
        episodes.some((e) => typeof e !== "string" || e.trim() === "")
      ) {
        return fail("VALIDATION_ERROR", "集数列表格式不正确或为空。");
      }
      if (await keepMustWait({ repo, scope, work, works })) {
        return fail("REPLACE_IN_FLIGHT", KEEP_BUSY_HINT, {
          remediation: "当前有换源任务正在执行，请等待本次处理完成后再标记「不换了」。",
        });
      }
      const removedCounts = await Promise.all(
        works.map((w) => repo.removePendingReplacements({ ...w, episodes })),
      );
      const removed = removedCounts.reduce((acc, n) => acc + n, 0);
      return ok(
        { action: "keep_as_is", episodes, removed },
        `已将 ${episodes.length} 项标记为「不换了」（移除 ${removed} 条待换记录）。`,
      );
    }

    if (input.action === "restore") {
      const rows = parsePendingRows(input.rows, normalizedType, USER_MESSAGE_LIMITS.tagsMax);
      if (!rows) {
        return fail("VALIDATION_ERROR", "要恢复的待换集数行格式无效。");
      }
      const workByMessageId = new Map<string, typeof work>();
      const fits = await pendingRowsFitWork({
        repo,
        scope,
        work,
        works,
        states,
        workByMessageId,
        mediaType: normalizedType,
        rows,
        now: new Date(),
      });
      if (!fits) {
        return fail("VALIDATION_ERROR", "要恢复的集数与该作品的留言记录不匹配。");
      }
      const groups = new Map<
        string,
        { targetWork: typeof work; messageId: string; requestedAt: string; episodes: string[] }
      >();
      for (const row of rows) {
        const targetWork = workByMessageId.get(row.messageId) ?? work;
        const key = `${targetWork.drive} ${row.messageId} ${row.requestedAt}`;
        const group = groups.get(key) ?? {
          targetWork,
          messageId: row.messageId,
          requestedAt: row.requestedAt,
          episodes: [],
        };
        group.episodes.push(row.episode);
        groups.set(key, group);
      }
      await Promise.all(
        [...groups.values()].map((group) =>
          repo.addPendingReplacements({
            ...group.targetWork,
            episodes: group.episodes,
            messageId: group.messageId,
            now: group.requestedAt,
          }),
        ),
      );
      return ok(
        { action: "restore", restoredCount: rows.length },
        `已恢复 ${rows.length} 条待换集数，后续巡检将继续为其寻找新片源。`,
      );
    }

    return fail("VALIDATION_ERROR", `不支持的换源管理动作：${String((input as { action?: unknown }).action)}`);
  } catch (error) {
    if (error instanceof WorkspaceNotFoundError || isWorkspaceNotFoundError(error)) {
      return fail("NOT_FOUND", `未找到工作区网盘：${storageId ?? ""}`);
    }
    return fail("INTERNAL_ERROR", `换源操作失败：${error instanceof Error ? error.message : String(error)}`);
  }
}
