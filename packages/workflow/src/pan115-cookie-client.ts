import { parseFiniteMetric } from "./domain.js";
import { lixianRsaEncrypt, m115Decode, m115Encode, m115GenerateKey } from "./pan115-lixian-cipher.js";
import { withResponseBodyTimeout, throwIfAborted } from "./fetch-with-timeout.js";
import { confirmsFileAbsence, DriveFileNotFoundError, type DriveDownloadLink } from "./ports.js";
import type {
  Pan115ActionResult,
  Pan115DirectoryInfo,
  Pan115Item,
  Pan115OfflineTask,
  Pan115StorageApi,
} from "./storage-115-executor.js";

export type { Pan115OfflineTask };

const PAN115_WEBAPI_BASE_URL = "https://webapi.115.com";
const PAN115_CDN_WEBAPI_BASE_URL = "https://115cdn.com/webapi";
const PAN115_PROAPI_DOWNURL_URL = "https://proapi.115.com/app/chrome/downurl";
const PAN115_LIXIAN_SSP_URL = "https://lixian.115.com/lixianssp/";
const PAN115_LIXIAN_WEB_URL = "https://lixian.115.com/lixian/";
const PAN115_PICKCODE_CACHE_MAX = 5_000;
const PAN115_DOWNLOAD_LINK_TTL_MS = 15 * 60 * 1000;
// 115 requires its android client UA for the lixianssp offline endpoint.
const PAN115_ANDROID_USER_AGENT =
  "Mozilla/5.0 115disk/99.99.99.99 115Browser/99.99.99.99 115wangpan_android/99.99.99.99";
const DEFAULT_LIST_LIMIT = 200; // 115's per-page cap for /files
export const DEFAULT_PAN115_MAX_LIST_ITEMS = 20_000;
const DEFAULT_LIST_PAGE_DELAY_MS = 1_200; // 逆鳞 spacing between page fetches (matches the guard)
const DEFAULT_USER_AGENT = "media-track/0.1";
const DEFAULT_HTTP_TIMEOUT_MS = 20_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface Pan115HttpInit {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export type Pan115FetchJson = (url: string, init: Pan115HttpInit) => Promise<unknown>;

export interface Pan115CookieClientOptions {
  cookie: string;
  fetchJson?: Pan115FetchJson;
  listLimit?: number;
  /** Maximum total across all pages, independent of the per-request limit. */
  maxListTotal?: number;
  /** Delay between page fetches (逆鳞 spacing); 0 in tests (default 1200ms). */
  listPageDelayMs?: number;
  userAgent?: string;
}

export interface Pan115FileInfo {
  fileId: string;
  pickcode: string;
  fileName: string;
  fileSize: number;
  durationSeconds: number;
}

/** Both pagination and tree traversal must use the same identity for a row. */
export function isPan115Directory(item: Pan115Item): boolean {
  if (item.isDirectory !== undefined) return item.isDirectory;
  if (item.fc === "0" || item.fc === 0) return true;
  return item.cid !== undefined && item.fid === undefined && item.file_id === undefined;
}

export class Pan115CookieClient implements Pan115StorageApi {
  private readonly cookie: string;
  private readonly fetchJson: Pan115FetchJson;
  private readonly listLimit: number;
  private readonly maxListTotal: number;
  private readonly listPageDelayMs: number;
  private readonly userAgent: string;
  private readonly pickcodeCache = new Map<string, Pan115FileInfo>();

  constructor(options: Pan115CookieClientOptions) {
    const cookie = normalizeCookie(options.cookie);
    if (!cookie) {
      throw new Error("PAN115_COOKIE is required to create Pan115CookieClient");
    }
    this.cookie = cookie;
    this.fetchJson = options.fetchJson ?? defaultFetchJson;
    this.listLimit = Math.min(options.listLimit ?? DEFAULT_LIST_LIMIT, DEFAULT_LIST_LIMIT);
    this.maxListTotal = options.maxListTotal ?? DEFAULT_PAN115_MAX_LIST_ITEMS;
    if (!Number.isSafeInteger(this.listLimit) || this.listLimit <= 0) throw new Error("Invalid 115 listLimit");
    if (!Number.isSafeInteger(this.maxListTotal) || this.maxListTotal <= 0) throw new Error("Invalid 115 maxListTotal");
    this.listPageDelayMs = options.listPageDelayMs ?? DEFAULT_LIST_PAGE_DELAY_MS;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  }

  async createFolder(input: { name: string; parentId: string }): Promise<string> {
    const response = await this.postForm(`${PAN115_WEBAPI_BASE_URL}/files/add`, [
      ["pid", input.parentId],
      ["cname", input.name],
    ]);
    if (!responseState(response)) {
      throwResponseFailure(response, `PAN115_CREATE_FOLDER_FAILED: ${responseMessage(response)}`);
    }
    const directoryId = stringValue(
      recordValue(response, "cid") ??
        recordValue(recordValue(response, "data"), "cid") ??
        recordValue(response, "file_id"),
    );
    if (!directoryId) {
      throw new Error("PAN115_CREATE_FOLDER_FAILED: response missing cid");
    }
    return directoryId;
  }

  private async listPage(directoryId: string, offset: number): Promise<unknown> {
    const response = await this.getJson(`${PAN115_WEBAPI_BASE_URL}/files`, [
      ["aid", "1"],
      ["cid", directoryId],
      ["o", "user_ptime"],
      ["asc", "1"],
      ["offset", String(offset)],
      ["show_dir", "1"],
      ["limit", String(this.listLimit)],
      ["snap", "0"],
      ["natsort", "0"],
      ["record_open_time", "1"],
      ["format", "json"],
      ["fc_mix", "0"],
    ]);
    if (!responseState(response)) {
      throwResponseFailure(response, `PAN115_LIST_ITEMS_FAILED: ${responseMessage(response)}`);
    }
    // A directory can disappear between pages. 115 silently falls back to the
    // account root; never mix those children into a listing used for cleanup.
    if (!this.listResolvedToRequested(response, directoryId)) {
      throw new Error(
        `PAN115_DIRECTORY_NOT_FOUND: requested cid=${directoryId} but 115 resolved to ` +
          `${stringValue(recordValue(response, "cid"))}. The directory was likely deleted; ` +
          `refusing to operate on the fallback (root) directory.`,
      );
    }
    return response;
  }

  async listItems({ directoryId }: { directoryId: string }): Promise<Pan115Item[]> {
    const items: Pan115Item[] = [];
    const seen = new Set<string>();
    let offset = 0;
    let total: number | undefined;
    // Bound short-page loops while still allowing explicitly larger libraries.
    const maxPages = Math.max(100, Math.ceil(this.maxListTotal / this.listLimit));
    for (let page = 1; page <= maxPages; page++) {
      if (page > 1 && this.listPageDelayMs > 0) await sleep(this.listPageDelayMs);
      const response = await this.listPage(directoryId, offset);
      const data = recordValue(response, "data");
      const count = recordValue(response, "count");
      if (typeof count === "number" || (typeof count === "string" && count.trim())) {
        const reported = Number(count);
        if (Number.isSafeInteger(reported) && reported >= 0) total = reported;
      }
      // Count and offset describe raw rows, not our deduplicated result.
      const observed = Math.max(total ?? 0, offset + arrayValue(data).length);
      if (observed > this.maxListTotal) {
        throw new Error(`PAN115_LIST_TOO_LARGE: cid=${directoryId}; count=${observed}; limit=${this.maxListTotal}`);
      }
      if (!Array.isArray(data)) throw new Error(`PAN115_LIST_ITEMS_FAILED: missing data on page ${page}`);
      const prior = items.length;
      for (const item of data) {
        if (!isRecord(item) || Array.isArray(item)) {
          throw new Error(`PAN115_LIST_ITEMS_FAILED: malformed entry on page ${page}`);
        }
        // A file's cid is its parent. File and folder IDs have separate namespaces.
        const directory = isPan115Directory(item);
        const id = stringValue(directory ? item.cid ?? item.id : item.fid ?? item.file_id ?? item.id);
        if (id) {
          const key = directory ? `dir:${id}` : `file:${id}`;
          if (seen.has(key)) continue;
          seen.add(key);
        }
        items.push(item);
      }
      if (items.length === prior && (data.length > 0 || offset < (total ?? 0))) {
        throw new Error(`PAN115_LIST_ITEMS_FAILED: incomplete listing on page ${page} at offset ${offset}`);
      }
      offset += data.length;
      if (total === undefined ? data.length < this.listLimit : offset >= total) {
        // Overlapping pages can exhaust the raw count while hiding a sibling.
        // A partial list cannot establish that a folder is safe to create.
        if (total !== undefined && items.length < total) {
          throw new Error(`PAN115_LIST_ITEMS_FAILED: only ${items.length} distinct entries of ${total} for cid=${directoryId}`);
        }
        return items;
      }
    }
    throw new Error(`PAN115_LIST_PAGE_LIMIT: cid=${directoryId} exceeded ${maxPages} pages`);
  }

  async getDirectoryInfo(input: { directoryId: string }): Promise<Pan115DirectoryInfo | null> {
    // ONE /files call gives everything getDirectoryInfo needs: it echoes the cid
    // 115 actually resolved (a deleted cid silently resolves to the account root,
    // so a mismatch means the directory is gone) AND carries the full ancestor
    // breadcrumb in `path`, INCLUDING this directory itself as the leaf with its
    // real cid. So no category/get, no leaf synthesis, no separate existence
    // probe — it shares the same endpoint and resolution guard as listItems.
    const response = await this.getJson(`${PAN115_WEBAPI_BASE_URL}/files`, [
      ["aid", "1"],
      ["cid", input.directoryId],
      ["limit", "1"],
      ["offset", "0"],
      ["show_dir", "1"],
      ["format", "json"],
    ]);
    // A dead cookie is an auth failure, NOT "this directory is gone" — surface it
    // distinctly so callers (e.g. testConnection / the worker) can freeze the drive.
    if (isAuthFailure(response)) {
      throwResponseFailure(response, `PAN115_DIR_INFO_FAILED: ${responseMessage(response)}`);
    }
    if (!responseState(response) || !this.listResolvedToRequested(response, input.directoryId)) {
      return { state: false, path: [] };
    }
    return { state: true, path: breadcrumbFromFilesResponse(response) };
  }

  /**
   * 115 silently resolves a deleted/invalid cid to the account root and echoes
   * the cid it actually listed in the /files response. So the resolved cid
   * equalling the requested cid is the one reliable proof the directory is real
   * and is itself — used both to fail `listItems` loud and to confirm existence
   * in `getDirectoryInfo`.
   */
  private listResolvedToRequested(response: unknown, directoryId: string): boolean {
    return stringValue(recordValue(response, "cid")) === directoryId;
  }

  async receiveShare(input: {
    shareCode: string;
    receiveCode: string;
    directoryId: string;
  }): Promise<Pan115ActionResult> {
    const response = await this.postForm(
      `${PAN115_CDN_WEBAPI_BASE_URL}/share/receive`,
      [
        ["share_code", input.shareCode],
        ["receive_code", input.receiveCode],
        ["cid", input.directoryId],
      ],
      {
        Referer: buildShareReferer(input.shareCode, input.receiveCode),
        Origin: "https://115.com",
      },
    );
    return actionResultFromResponse(response);
  }

  async addOfflineTask(input: { url: string; directoryId: string }): Promise<Pan115ActionResult> {
    // 115's selling point: magnet (and http/ed2k) links land via cloud download
    // just like a 115 share receive — immediate for healthy resources. The
    // lixianssp endpoint takes an RSA-encrypted JSON body; auth is the cookie.
    const payload = JSON.stringify({
      url: input.url,
      wp_path_id: input.directoryId,
      ac: "add_task_url",
      app_ver: "99.99.99.99",
    });
    const encrypted = lixianRsaEncrypt(new TextEncoder().encode(payload));
    const response = await this.postForm(
      PAN115_LIXIAN_SSP_URL,
      [["data", encrypted]],
      { "User-Agent": PAN115_ANDROID_USER_AGENT },
    );
    // errcode 10008 ("任务已存在") is 115 REFUSING a duplicate: this infohash was
    // already submitted on a prior transfer. It is NOT a junk/dead resource — it
    // may well be in our cloud already from that earlier task. Flag it as
    // alreadyTransferred so the caller does NOT cancel it (canceling would kill
    // the prior good task) and instead just moves to the next candidate.
    if (isOfflineTaskAlreadyExists(response)) {
      return {
        ok: true,
        alreadyTransferred: true,
        message: responseMessage(response) || "任务已存在",
      };
    }
    return actionResultFromResponse(response);
  }

  async removeOfflineTask(input: { infoHashes: string[] }): Promise<Pan115ActionResult> {
    // Cancel queued cloud-download tasks (`ac=task_del`) by info_hash. Same
    // RSA-encrypted lixianssp channel as addOfflineTask. Used to drop a magnet
    // that did NOT 秒传: 115 had no cached copy and queued a real download we
    // don't want — removing it frees the offline quota and avoids junk tasks.
    const payload: Record<string, string> = { ac: "task_del", app_ver: "99.99.99.99" };
    input.infoHashes.forEach((hash, index) => {
      payload[`hash[${index}]`] = hash;
    });
    const encrypted = lixianRsaEncrypt(new TextEncoder().encode(JSON.stringify(payload)));
    const response = await this.postForm(
      PAN115_LIXIAN_SSP_URL,
      [["data", encrypted]],
      { "User-Agent": PAN115_ANDROID_USER_AGENT },
    );
    return actionResultFromResponse(response);
  }

  /** List the account's cloud-download (offline) tasks. Plain cookie-authed web
   *  GET — no sign, plaintext JSON. Used to find junk/stuck tasks to cancel. */
  async listOfflineTasks(input?: { page?: number }): Promise<Pan115OfflineTask[]> {
    const response = await this.getJson(PAN115_LIXIAN_WEB_URL, [
      ["ac", "task_lists"],
      ["page", String(input?.page ?? 1)],
    ]);
    return arrayValue(recordValue(response, "tasks"))
      .filter(isRecord)
      .map((task) => ({
        infoHash: stringValue(recordValue(task, "info_hash")),
        name: stringValue(recordValue(task, "name")),
        percentDone: numberValue(recordValue(task, "percentDone")),
        status: numberValue(recordValue(task, "status")),
        statusText: stringValue(recordValue(task, "status_text")),
        url: stringValue(recordValue(task, "url")),
      }));
  }

  async moveItems(input: { fileIds: string[]; targetDirectoryId: string }): Promise<Pan115ActionResult> {
    const fields: Array<[string, string]> = [["pid", input.targetDirectoryId]];
    input.fileIds.forEach((fileId, index) => fields.push([`fid[${index}]`, fileId]));
    const response = await this.postForm(`${PAN115_WEBAPI_BASE_URL}/files/move`, fields);
    return actionResultFromResponse(response);
  }

  async deleteItems(input: { fileIds: string[] }): Promise<Pan115ActionResult> {
    const fields = input.fileIds.map((fileId, index) => [`fid[${index}]`, fileId] as [string, string]);
    const response = await this.postForm(`${PAN115_WEBAPI_BASE_URL}/rb/delete`, fields);
    return actionResultFromResponse(response);
  }

  async renameFile(input: { fileId: string; newName: string }): Promise<Pan115ActionResult> {
    const response = await this.postForm(`${PAN115_WEBAPI_BASE_URL}/files/batch_rename`, [
      [`files_new_name[${input.fileId}]`, input.newName],
    ]);
    return actionResultFromResponse(response);
  }

  /** Query total and used storage capacity (`GET /user/space`). */
  async getSpace(): Promise<{ totalBytes: number; usedBytes: number } | null> {
    const response = await this.fetchJson(`${PAN115_WEBAPI_BASE_URL}/user/space`, {
      method: "GET",
      headers: {
        ...this.headers(),
        Referer: "https://115.com/",
      },
    });
    if (!responseState(response)) {
      throwResponseFailure(response, `PAN115_SPACE_FAILED: ${responseMessage(response)}`);
    }
    const data = recordValue(response, "data");
    const totalBytes = parseFiniteMetric(recordValue(recordValue(data, "all_total"), "size"));
    const usedBytes = parseFiniteMetric(recordValue(recordValue(data, "all_use"), "size"));
    if (!Number.isFinite(totalBytes) || !Number.isFinite(usedBytes) || totalBytes <= 0) {
      return null;
    }
    return { totalBytes, usedBytes };
  }

  /** Fetch basic file metadata + pickcode (`pc`) for a 115 `file_id`.
   *  Returns null when 115 confirms the file does not exist (deleted/trashed);
   *  throws Pan115AuthError when the cookie expired and plain Error on transient failures. */
  async getFileInfo(input: { fileId: string; signal?: AbortSignal }): Promise<Pan115FileInfo | null> {
    throwIfAborted(input.signal);
    const response = await this.fetchJson(
      `${PAN115_WEBAPI_BASE_URL}/files/get_info?${new URLSearchParams([["file_id", input.fileId]]).toString()}`,
      {
        method: "GET",
        headers: {
          ...this.headers(),
          Referer: "https://115.com/",
        },
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    throwIfAborted(input.signal);
    if (isAuthFailure(response)) {
      throwResponseFailure(response, `PAN115_FILE_INFO_FAILED: ${responseMessage(response)}`);
    }
    if (!responseState(response)) {
      if (isPan115NotFoundResponse(response)) {
        this.pickcodeCache.delete(input.fileId);
        return null;
      }
      throwResponseFailure(response, `PAN115_FILE_INFO_FAILED: ${responseMessage(response)}`);
    }
    const rawData = recordValue(response, "data");
    if (!Array.isArray(rawData) || rawData.length === 0 || !isRecord(rawData[0])) {
      throw new Error("PAN115_FILE_INFO_FAILED: unexpected empty or malformed data payload");
    }
    const first = rawData[0];
    const returnedFid = stringValue(recordValue(first, "file_id") ?? recordValue(first, "fid"));
    if (returnedFid && returnedFid !== input.fileId) throw new Error(`PAN115_FILE_INFO_FAILED: response file_id mismatch`);
    if (first["fc"] === 0 || first["fc"] === "0" || first["file_category"] === 0 || first["file_category"] === "0") {
      throw new Error("PAN115_FILE_INFO_FAILED: target is a directory");
    }
    if (first["is_delete"] === 1 || first["is_delete"] === "1") {
      if (!returnedFid) throw new Error("PAN115_FILE_INFO_FAILED: missing file_id");
      this.pickcodeCache.delete(input.fileId);
      return null;
    }
    // Live-verified 2026-11-28: /files/get_info returns pickcode in `data[0].pc`.
    const pickcode = stringValue(recordValue(first, "pc") ?? recordValue(first, "pick_code"));
    if (!pickcode) {
      throw new Error("PAN115_FILE_INFO_FAILED: file info payload missing pickcode");
    }
    const info: Pan115FileInfo = {
      fileId: input.fileId,
      pickcode,
      fileName: stringValue(recordValue(first, "n") ?? recordValue(first, "file_name")),
      fileSize: numberValue(recordValue(first, "s") ?? recordValue(first, "file_size")),
      durationSeconds: numberValue(recordValue(first, "play_long")),
    };
    this.cachePickcode(info);
    return info;
  }

  /**
   * Resolve a UA-bound 115 CDN direct download URL via `proapi.115.com/app/chrome/downurl`.
   * The caller's exact `userAgent` is forwarded so the returned CDN URL can be served as a
   * pure HTTP 302 redirect to the player without server-side traffic proxying.
   * When no caller `userAgent` is supplied, `supportsRedirect` is set to `false` so the
   * caller proxies with our bound UA header rather than redirecting to a UA-mismatched URL.
   */
  async getDownloadUrl(input: { fileId: string; userAgent?: string; signal?: AbortSignal }): Promise<DriveDownloadLink> {
    throwIfAborted(input.signal);
    const sig = input.signal ? { signal: input.signal } : {};
    const cached = this.pickcodeCache.get(input.fileId);
    let info = cached ?? (await this.getFileInfo({ fileId: input.fileId, ...sig }));
    if (!info) {
      throw new DriveFileNotFoundError("pan115", input.fileId);
    }
    const callerUA = input.userAgent?.trim() ?? "";
    const hasCallerUA = callerUA.length > 0;
    const effectiveUA = hasCallerUA ? callerUA : this.userAgent;

    const requestDownUrl = async (targetInfo: Pan115FileInfo): Promise<{ response: unknown; key: Uint8Array }> => {
      const key = m115GenerateKey();
      const encodedData = m115Encode(new TextEncoder().encode(JSON.stringify({ pickcode: targetInfo.pickcode })), key);
      const url = `${PAN115_PROAPI_DOWNURL_URL}?t=${Math.floor(Date.now() / 1000)}`;
      const response = await this.postForm(
        url,
        [["data", encodedData]],
        {
          "User-Agent": effectiveUA,
          Referer: "https://115.com/",
        },
        input.signal,
      );
      return { response, key };
    };

    let { response, key } = await requestDownUrl(info);
    if (!responseState(response)) {
      if (isAuthFailure(response)) {
        throwResponseFailure(response, `PAN115_DOWNURL_FAILED: ${responseMessage(response)}`);
      }
      if (isPan115NotFoundResponse(response)) {
        // Never trust a potentially stale cached pickcode or endpoint-specific error:
        // evict cache and re-confirm existence via live /files/get_info.
        this.pickcodeCache.delete(input.fileId);
        const rechecked = await this.getFileInfo({ fileId: input.fileId, ...sig });
        if (!rechecked) {
          throw new DriveFileNotFoundError("pan115", input.fileId, responseMessage(response));
        }
        if (rechecked.pickcode !== info.pickcode) {
          info = rechecked;
          ({ response, key } = await requestDownUrl(info));
          if (!responseState(response)) {
            throwResponseFailure(response, `PAN115_DOWNURL_FAILED: ${responseMessage(response)}`);
          }
        } else {
          throwResponseFailure(response, `PAN115_DOWNURL_FAILED: ${responseMessage(response)}`);
        }
      } else {
        throwResponseFailure(response, `PAN115_DOWNURL_FAILED: ${responseMessage(response)}`);
      }
    }
    const encryptedData = stringValue(recordValue(response, "data"));
    if (!encryptedData) {
      throw new Error("PAN115_DOWNURL_FAILED: response missing encrypted data");
    }
    const decodedText = new TextDecoder().decode(m115Decode(encryptedData, key));
    let decoded: unknown;
    try {
      decoded = parsePan115Json(decodedText);
    } catch {
      throw new Error("PAN115_DOWNURL_FAILED: decrypted payload is not valid JSON");
    }
    if (!isRecord(decoded)) {
      throw new Error("PAN115_DOWNURL_FAILED: decrypted payload is not an object");
    }
    const idValue = (v: unknown): string => {
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
      return stringValue(v);
    };
    const matchesRequestedFile = (candidate: Record<string, unknown>, requireExplicit: boolean): boolean => {
      const candidateFid = idValue(recordValue(candidate, "fid") ?? recordValue(candidate, "file_id"));
      const candidatePc = idValue(recordValue(candidate, "pick_code") ?? recordValue(candidate, "pc"));
      if (candidateFid && candidateFid !== input.fileId) return false;
      if (candidatePc && candidatePc !== info.pickcode) return false;
      return requireExplicit ? Boolean(candidateFid || candidatePc) : true;
    };
    let entry: Record<string, unknown> | undefined;
    const directEntry = recordValue(decoded, input.fileId);
    if (isRecord(directEntry) && matchesRequestedFile(directEntry, false)) {
      entry = directEntry;
    } else {
      const entries = Object.values(decoded).filter(isRecord);
      if (entries.length === 1 && matchesRequestedFile(entries[0]!, true)) {
        entry = entries[0]!;
      }
    }
    if (!entry) {
      throw new Error(`PAN115_DOWNURL_FAILED: decrypted payload missing entry for fileId=${input.fileId}`);
    }
    const urlContainer = recordValue(entry, "url");
    const downloadUrl =
      typeof urlContainer === "string"
        ? urlContainer
        : isRecord(urlContainer)
          ? stringValue(recordValue(urlContainer, "url"))
          : "";
    if (!downloadUrl) {
      // Confirm deletion via live /files/get_info before classifying as missing_on_drive
      // (a cached pickcode or 115 transient empty-url response must not falsely mark missing).
      this.pickcodeCache.delete(input.fileId);
      const rechecked = await this.getFileInfo({ fileId: input.fileId, ...sig });
      if (!rechecked) {
        throw new DriveFileNotFoundError("pan115", input.fileId, "file removed from 115 drive");
      }
      throw new Error("PAN115_DOWNURL_FAILED: 115 returned empty download URL");
    }
    const fileName = stringValue(recordValue(entry, "file_name")) || info.fileName;
    const fileSize = numberValue(recordValue(entry, "file_size")) || info.fileSize;
    return {
      url: downloadUrl,
      headers: { "User-Agent": effectiveUA },
      supportsRedirect: hasCallerUA,
      userAgentBound: true,
      ...(fileName ? { fileName } : {}),
      ...(fileSize > 0 ? { fileSize } : {}),
      ...(info.durationSeconds > 0 ? { durationSeconds: info.durationSeconds } : {}),
      ttlMs: PAN115_DOWNLOAD_LINK_TTL_MS,
    };
  }

  private cachePickcode(info: Pan115FileInfo): void {
    if (this.pickcodeCache.size >= PAN115_PICKCODE_CACHE_MAX) {
      const oldestKey = this.pickcodeCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.pickcodeCache.delete(oldestKey);
      }
    }
    this.pickcodeCache.set(info.fileId, info);
  }

  private async getJson(url: string, params: Array<[string, string]>): Promise<unknown> {
    const query = new URLSearchParams(params);
    return this.fetchJson(`${url}?${query.toString()}`, {
      method: "GET",
      headers: this.headers(),
    });
  }

  private async postForm(
    url: string,
    fields: Array<[string, string]>,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    const body = new URLSearchParams(fields).toString();
    return this.fetchJson(url, {
      method: "POST",
      headers: {
        ...this.headers(),
        ...headers,
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      },
      body,
      ...(signal ? { signal } : {}),
    });
  }

  private headers(): Record<string, string> {
    return {
      Cookie: this.cookie,
      "User-Agent": this.userAgent,
      Accept: "application/json, text/plain, */*",
    };
  }
}

const PAN115_ID_KEYS = new Set(["fid", "file_id", "fileId", "cid", "pid", "share_id", "shareId", "task_id", "taskId"]);
const JSON_STRING_OR_NUMBER_FIELD = /("(?:[^"\\]|\\[\s\S])*")(?:([ \t\r\n]*:[ \t\r\n]*)(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=\s*[,}]))?/g;

/** Match whole JSON string tokens; quoted prose cannot impersonate a key. The
 * 115 protocol permits opaque string ids or integer decimal literals only. */
export function parsePan115Json(text: string): unknown {
  return JSON.parse(text.replace(JSON_STRING_OR_NUMBER_FIELD, (token, key: string, separator?: string, number?: string) => {
    if (number === undefined || !PAN115_ID_KEYS.has(key.includes("\\") ? JSON.parse(key) as string : key.slice(1, -1))) return token;
    if (!/^-?\d+$/.test(number)) throw new TypeError("PAN115_JSON_ID_NOT_INTEGER_LITERAL");
    return number.replace(/^-/, "").length >= 16 ? `${key}${separator}"${number}"` : token;
  }));
}

function defaultFetchJson(url: string, init: Pan115HttpInit): Promise<unknown> {
  return withResponseBodyTimeout(url, init, DEFAULT_HTTP_TIMEOUT_MS, async response => {
    if (response.status === 401) throw new Pan115AuthError("PAN115_AUTH_FAILED: HTTP 401", 401);
    if (!response.ok) throw new Error(`PAN115_HTTP_FAILED: ${response.status}`);
    return parsePan115Json(await response.text());
  });
}

function actionResultFromResponse(response: unknown): Pan115ActionResult {
  return {
    ok: responseState(response),
    message: responseMessage(response),
  };
}

/** lixianssp returns errcode 10008 / error_msg "任务已存在" when the infohash is
 *  already queued. 115 recognized the resource, so we count it as accepted. */
function isOfflineTaskAlreadyExists(response: unknown): boolean {
  if (!isRecord(response)) {
    return false;
  }
  const errcode = response["errcode"] ?? response["errno"] ?? response["code"];
  if (errcode === 10008 || errcode === "10008") {
    return true;
  }
  return responseMessage(response).includes("已存在");
}

function responseState(response: unknown): boolean {
  if (!isRecord(response)) {
    return false;
  }
  const state = response["state"];
  if (typeof state === "boolean") {
    return state;
  }
  if (typeof state === "number") {
    return state === 1;
  }
  if (typeof state === "string") {
    return state === "1" || state.toLowerCase() === "true";
  }
  return false;
}

function responseMessage(response: unknown): string {
  // Prefer the human-readable fields. lixianssp failures carry the real reason
  // in `error_msg` ("任务已存在") while `errtype` is only a coarse class ("war").
  return stringValue(
    recordValue(response, "msg") ??
      recordValue(response, "message") ??
      recordValue(response, "error_msg") ??
      recordValue(response, "error") ??
      recordValue(response, "errtype"),
  );
}

/**
 * The cookie is dead (e.g. the user logged in elsewhere, changed password, or it
 * expired). 115 signals this as HTTP 200 + `{state:false, errno:990001,
 * error:"登录超时，请重新登录。"}` (captured live). Distinct from a transient
 * `state:false` jitter or a bad-param error — so the worker can FREEZE the drive
 * on this specifically, not on every failure. Detect, don't predict.
 */
export class Pan115AuthError extends Error {
  readonly errno: number | null;
  constructor(message: string, errno: number | null = null) {
    super(message);
    this.name = "Pan115AuthError";
    this.errno = errno;
  }
}

export function isPan115AuthError(error: unknown): error is Pan115AuthError {
  return error instanceof Pan115AuthError;
}

/** The 115 auth-failure errno, captured live. */
const PAN115_AUTH_ERRNO = 990001;

/** True only for a CONFIRMED authentication failure (cookie dead) — keyed on the
 *  real errno 990001, with a message fallback for robustness against API drift.
 *  NOT true for transient jitter or non-auth errors. */
function isAuthFailure(response: unknown): boolean {
  if (responseState(response)) {
    return false;
  }
  const errno = isRecord(response) ? (response["errno"] ?? response["errNo"] ?? response["errcode"]) : undefined;
  if (errno === PAN115_AUTH_ERRNO || errno === String(PAN115_AUTH_ERRNO)) {
    return true;
  }
  return /登录|登陆|未登录|重新登录|relogin|not.?login/i.test(responseMessage(response));
}

function isPan115NotFoundResponse(response: unknown): boolean {
  if (!isRecord(response) || responseState(response) || isAuthFailure(response)) return false;
  const msg = responseMessage(response);
  const errno = response["errno"] ?? response["errNo"] ?? response["errcode"];
  return [50003, 50004, 990009].includes(Number(errno)) && (!msg || confirmsFileAbsence(msg));
}

/** Throw a Pan115AuthError when the failure is a dead cookie, else the generic
 *  Error the caller specifies. Centralizes the auth-vs-other decision. */
function throwResponseFailure(response: unknown, genericMessage: string): never {
  if (isAuthFailure(response)) {
    const errnoRaw = isRecord(response) ? (response["errno"] ?? response["errNo"]) : null;
    const errno = typeof errnoRaw === "number" ? errnoRaw : null;
    throw new Pan115AuthError(`PAN115_AUTH_FAILED: ${responseMessage(response)}`, errno);
  }
  throw new Error(genericMessage);
}

// The 115 /files response carries the full ancestor breadcrumb in `path`,
// from the account root down to and INCLUDING the queried directory itself,
// each entry with its real cid. No synthesis needed (unlike category/get, which
// omits the queried dir's own id).
function breadcrumbFromFilesResponse(response: unknown): Pan115DirectoryInfo["path"] {
  return arrayValue(recordValue(response, "path"))
    .filter(isRecord)
    .map((item) => ({
      cid: stringValue(recordValue(item, "cid")),
      name: stringValue(recordValue(item, "name")),
    }))
    .filter((item) => item.cid || item.name);
}

function buildShareReferer(shareCode: string, receiveCode: string): string {
  return `https://115cdn.com/s/${shareCode}?password=${receiveCode}&`;
}

function normalizeCookie(cookie: string | undefined): string {
  const trimmed = cookie?.trim() ?? "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function recordValue(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return "";
}

function numberValue(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
