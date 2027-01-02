import { throwIfAborted, withResponseBodyTimeout } from "./fetch-with-timeout.js";
import type { DriveDownloadLink, DriveSpaceInfo } from "./ports.js";
import { PIKPAK_API, parsePikPakUid, pikPakByteSize, pikPakClaims, pikPakDownloadLink, pikPakId, pikPakLinksPath } from "./pikpak-portable.js";
import { isPikPakAuthError, refreshPikPakTokens, type PikPakOAuthOptions, type PikPakTokens } from "./pikpak-oauth.js";

export { isPikPakAuthError, PikPakAuthError, type PikPakTokens } from "./pikpak-oauth.js";

export type PikPakRotationResult = PikPakTokens & { adopted?: boolean };
export type PikPakRotation = (refreshToken: string, exchange: () => Promise<PikPakTokens>) => Promise<PikPakRotationResult>;
export interface PikPakClientOptions extends PikPakTokens, PikPakOAuthOptions {
  /** Runtime scope: serializes across independently constructed clients through the durable write. */
  rotate?: PikPakRotation;
  /** A standalone client must have a writer before it may consume a grant. */
  onTokensRefreshed?: (tokens: PikPakTokens) => void | Promise<void>;
}

export interface PikPakItem {
  id: string;
  parentId: string;
  name: string;
  kind: "drive#file" | "drive#folder";
  sizeBytes: number;
  hash?: string;
  complete: boolean;
  trashed: boolean;
}

export interface PikPakTask {
  id: string;
  phase: string;
  fileId?: string;
}

type Fields = Record<string, unknown>;
const record = (value: unknown): Fields =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
const string = (value: unknown) => typeof value === "string" ? value : "";
const COMPLETE = "PHASE_TYPE_COMPLETE";

export { parsePikPakUid } from "./pikpak-portable.js";

function quotaHeaders(headers: Headers) {
  for (const dimension of ["cloud-download", "downstream", "upload", "daily-downstream"]) {
    const read = (key: string) => pikPakByteSize(headers.get(`RateLimit-Quota-${key}-${dimension}`));
    const used = read("Used"), limit = read("Limit");
    if (used !== undefined && limit !== undefined && used >= limit) return { dimension, used, limit, reset: read("Reset") };
  }
  return undefined;
}

const descriptions: Record<string, string> = {
  permission_denied: "网盘拒绝操作，请检查文件权限或内容限制。",
  insufficient_scope: "应用缺少所需网盘权限，请检查授权范围。",
  quota_exceeded: "网盘配额已用尽，请检查容量或离线流量。",
  rate_limited: "网盘请求过于频繁，请稍后再试。",
  service_unavailable: "网盘服务暂不可用，请稍后重试。",
};

/** Never interpolate a provider message, a signed URL or an OAuth response. */
export class PikPakApiError extends Error {
  override name = "PikPakApiError";
  readonly retryAfterSeconds: number | undefined;
  readonly quota: ReturnType<typeof quotaHeaders>;
  constructor(readonly status: number, readonly code: string, readonly reason: string, headers: Headers) {
    const retry = pikPakByteSize(headers.get("Retry-After"));
    const quota = quotaHeaders(headers);
    const detail = Object.hasOwn(descriptions, code) ? descriptions[code] : "网盘操作失败。";
    super(`PIKPAK_API_FAILED: HTTP ${status} ${code} ${detail}${retry ? `请在 ${retry} 秒后重试。` : ""}${quota ? ` (${quota.dimension} ${quota.used}/${quota.limit})` : ""}`);
    this.retryAfterSeconds = retry;
    this.quota = quota;
  }
}

function item(raw: unknown): PikPakItem {
  const f = record(raw);
  const id = string(f.id), name = string(f.name);
  if (!id.trim() || !name || (f.kind !== "drive#file" && f.kind !== "drive#folder")) throw new Error("PIKPAK_FILE_INVALID");
  const audit = string(record(f.audit).status);
  return { id, name, parentId: string(f.parent_id), kind: f.kind, sizeBytes: pikPakByteSize(f.size) ?? 0,
    ...(string(f.hash) && { hash: string(f.hash) }), trashed: f.trashed === true,
    complete: (f.phase === COMPLETE || (f.kind === "drive#folder" && !f.phase)) && (!audit || audit === "STATUS_OK") };
}

function task(raw: unknown): PikPakTask {
  const t = record(raw);
  if (!string(t.id).trim()) throw new Error("PIKPAK_TASK_INVALID");
  return { id: string(t.id), phase: string(t.phase), ...(string(t.file_id) && { fileId: string(t.file_id) }) };
}

async function batches(ids: readonly string[], send: (batch: string[]) => Promise<unknown>) {
  if (ids.some(id => !id.trim())) throw new Error("PIKPAK_INVALID_ID");
  for (let i = 0; i < ids.length; i += 100) await send(ids.slice(i, i + 100));
}

export class PikPakClient {
  private tokens: PikPakTokens;
  private pending?: Promise<PikPakRotationResult>;
  private unwritten?: PikPakTokens;

  constructor(private readonly options: PikPakClientOptions) {
    this.tokens = { accessToken: options.accessToken.trim(), refreshToken: options.refreshToken.trim() };
    if (!this.tokens.accessToken || /[\r\n]/.test(this.tokens.accessToken)) throw new Error("PIKPAK_INVALID_CREDENTIAL");
  }

  private async rotate(): Promise<PikPakRotationResult> {
    const { rotate, onTokensRefreshed } = this.options;
    if (!this.tokens.refreshToken || (!rotate && !onTokensRefreshed)) throw new Error("PIKPAK_REFRESH_WRITER_REQUIRED");
    const exchange = async () => {
      const current = this.tokens;
      const next = await refreshPikPakTokens(this.options, current.refreshToken);
      const uid = parsePikPakUid(current.accessToken);
      if (uid && parsePikPakUid(next.accessToken) !== uid) throw new Error("PIKPAK_REFRESH_IDENTITY_CHANGED");
      return next;
    };
    if (rotate) return rotate(this.tokens.refreshToken, exchange);
    this.unwritten ??= await exchange();
    await onTokensRefreshed!(this.unwritten);
    const next = this.unwritten;
    delete this.unwritten;
    return next;
  }

  private stepRefresh(): Promise<PikPakRotationResult> {
    this.pending ??= this.rotate()
      .then(result => {
        this.tokens = { accessToken: result.accessToken, refreshToken: result.refreshToken };
        return result;
      })
      .finally(() => { delete this.pending; });
    return this.pending;
  }

  async refreshAccessToken(): Promise<PikPakTokens> {
    let result = await this.stepRefresh();
    if (result.adopted) {
      const exp = pikPakClaims(this.tokens.accessToken).exp;
      if (typeof exp === "number" && exp * 1000 <= Date.now() + 60_000) {
        result = await this.stepRefresh();
      }
    }
    return { accessToken: result.accessToken, refreshToken: result.refreshToken };
  }

  private async request(path: string, method = "GET", data?: unknown, signal?: AbortSignal): Promise<Fields> {
    throwIfAborted(signal);
    const canRefresh = Boolean(this.options.rotate || this.options.onTokensRefreshed);
    const exp = pikPakClaims(this.tokens.accessToken).exp;
    const expiring = typeof exp === "number" && exp * 1000 <= Date.now() + 60_000;
    let exchanged = false;
    if (this.pending || this.unwritten || (expiring && canRefresh)) {
      let step = await this.stepRefresh();
      if (step.adopted) {
        const adoptedExp = pikPakClaims(this.tokens.accessToken).exp;
        if (typeof adoptedExp === "number" && adoptedExp * 1000 <= Date.now() + 60_000) {
          step = await this.stepRefresh();
        }
      }
      exchanged = !step.adopted;
    }
    for (let attempt = 0; ; attempt++) {
      const sent = this.tokens;
      const { status, ok, headers, body } = await withResponseBodyTimeout(PIKPAK_API + path, {
        method, credentials: "omit", redirect: "manual", cache: "no-store", ...(signal && { signal }),
        headers: { Authorization: "Bearer " + sent.accessToken, ...(data !== undefined && { "Content-Type": "application/json" }) },
        ...(data !== undefined && { body: JSON.stringify(data) }),
      }, this.options.timeoutMs ?? 20_000, async response => {
        const body = response.status === 204 ? {} : await response.json().catch(() => null) as unknown;
        return { status: response.status, ok: response.ok, headers: response.headers, body };
      }, this.options.fetchImpl);
      if (status === 401 && !exchanged && attempt < 2 && canRefresh) {
        throwIfAborted(signal);
        // A delayed 401 may refer to the previous pair, or an adopted stored pair whose access token was rejected.
        if (sent === this.tokens) {
          const step = await this.stepRefresh();
          exchanged = !step.adopted;
        }
        continue;
      }
      if (!ok || record(body).error) {
        const error = record(record(body).error);
        const code = string(error.code), reason = string(error.reason);
        throw new PikPakApiError(status, /^[a-z_]{1,40}$/.test(code) ? code : "unknown",
          /^[a-z_]{1,64}$/.test(reason) ? reason : "", headers);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("PIKPAK_RESPONSE_INVALID");
      return record(body);
    }
  }

  async getProfileUid(): Promise<string> {
    const sub = string((await this.request("/user/profile")).sub);
    if (!sub || sub !== parsePikPakUid(this.tokens.accessToken)) throw new Error("PIKPAK_PROFILE_INVALID");
    return sub;
  }

  async getSpace(): Promise<DriveSpaceInfo | null> {
    try {
      const quota = record((await this.request("/about")).quota);
      const usedBytes = pikPakByteSize(quota.usage);
      const totalBytes = quota.is_unlimited === true || quota.limit === "-1" || quota.limit === -1 ? -1 : pikPakByteSize(quota.limit);
      return usedBytes === undefined || totalBytes === undefined ? null : { usedBytes, totalBytes };
    } catch (error) {
      if (isPikPakAuthError(error)) throw error;
      return null;
    }
  }

  async listFiles(parentId: string, options: { limit?: number; includeIncomplete?: boolean } = {}): Promise<PikPakItem[]> {
    const query = new URLSearchParams({ parent_id: parentId, trashed: "false", limit: String(options.limit ?? 500) });
    const visited = new Set<string>();
    const items = new Map<string, PikPakItem>();
    for (;;) {
      const page = await this.request("/files?" + query);
      if (!Array.isArray(page.items)) throw new Error("PIKPAK_PAGE_INVALID");
      for (const raw of page.items) {
        const file = item(raw);
        if (!file.trashed && (options.includeIncomplete || file.complete)) items.set(file.id, file);
      }
      const next = page.next_page_token;
      if (next === undefined || next === "") return Array.from(items.values());
      if (typeof next !== "string" || visited.has(next)) throw new Error("PIKPAK_PAGE_INVALID");
      visited.add(next);
      query.set("page_token", next);
    }
  }

  async getFile(id: string, signal?: AbortSignal): Promise<PikPakItem> {
    const file = item(await this.request(`/files/${pikPakId(id)}?usage=BASE`, "GET", undefined, signal));
    if (file.id !== id) throw new Error("PIKPAK_FILE_INVALID");
    return file;
  }

  async probeInventoryFile({ fileId, signal }: { fileId: string; signal?: AbortSignal }): Promise<"present" | "missing" | "unknown"> {
    try {
      const file = await this.getFile(fileId, signal);
      if (file.trashed) return "missing";
      return file.complete && file.kind === "drive#file" ? "present" : "unknown";
    } catch (error) {
      if (isPikPakAuthError(error) || signal?.aborted) throw error;
      return error instanceof PikPakApiError && error.status === 404 && error.code === "not_found" ? "missing" : "unknown";
    }
  }

  async createFolder(parentId: string, name: string): Promise<string> {
    const created = item(await this.request("/folders", "POST", { parent_id: parentId, name }));
    if (created.kind !== "drive#folder" || created.trashed) throw new Error("PIKPAK_FOLDER_INVALID");
    return created.id;
  }

  async renameFile(id: string, name: string): Promise<void> {
    const result = await this.request("/files/" + pikPakId(id), "PATCH", { name });
    if (result.id !== id || result.name !== name) throw new Error("PIKPAK_RENAME_UNCONFIRMED");
  }

  moveFiles(ids: string[], parentId: string) {
    return batches(ids, batch => this.request("/files/move", "POST", { ids: batch, parent_id: parentId }));
  }

  trashFiles(ids: string[]) {
    return batches(ids, batch => this.request("/files/trash", "POST", { ids: batch }));
  }

  async createCloudDownload(url: string, parentId: string): Promise<PikPakTask> {
    return task((await this.request("/cloud-downloads", "POST", { url, parent_id: parentId })).task);
  }

  async getTask(id: string): Promise<PikPakTask> {
    const current = task(await this.request("/tasks/" + pikPakId(id)));
    if (current.id !== id) throw new Error("PIKPAK_TASK_INVALID");
    return current;
  }

  deleteTasks(ids: string[], deleteFiles = false) {
    return batches(ids, batch => {
      const query = new URLSearchParams({ delete_files: String(deleteFiles) });
      for (const id of batch) query.append("task_id", id);
      return this.request("/tasks?" + query, "DELETE");
    });
  }

  async getDownloadUrl({ fileId, signal }: { fileId: string; signal?: AbortSignal }): Promise<DriveDownloadLink> {
    try {
      const result = await this.request(pikPakLinksPath(fileId), "GET", undefined, signal);
      return pikPakDownloadLink(fileId, 200, result);
    } catch (error) {
      if (error instanceof PikPakApiError && (error.status === 404 || error.status === 409)) {
        return pikPakDownloadLink(fileId, error.status, { error: { code: error.code } });
      }
      throw error;
    }
  }
}
