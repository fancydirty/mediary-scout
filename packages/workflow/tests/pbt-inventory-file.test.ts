import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { drivePacer } from "../src/drive-pacer.js";
import { GuangYaAuthError, GuangYaClient } from "../src/guangya-client.js";
import { GuangYaStorageExecutor } from "../src/guangya-storage-executor.js";
import { Pan115AuthError, Pan115CookieClient } from "../src/pan115-cookie-client.js";
import { Pan123AuthError, Pan123Client } from "../src/pan123-client.js";
import { Pan123StorageExecutor } from "../src/pan123-storage-executor.js";
import { isDriveFileNotFoundError, type StorageExecutor } from "../src/ports.js";
import { QUARK_PROFILE, QuarkAuthError, QuarkCookieClient, UC_PROFILE } from "../src/quark-cookie-client.js";
import { QuarkStorageExecutor } from "../src/quark-storage-executor.js";
import { Pan115ApiGuard, Pan115RiskControlError, Storage115Executor } from "../src/storage-115-executor.js";
import { isBrandStorageAuthError } from "../src/storage-auth-error.js";
import { TianyiAuthError, TianyiClient } from "../src/tianyi-client.js";
import { TianyiStorageExecutor } from "../src/tianyi-storage-executor.js";

type BrandKey = "pan115" | "quark" | "uc" | "pan123" | "guangya" | "tianyi";
const ALL_BRANDS: readonly BrandKey[] = ["pan115", "quark", "uc", "pan123", "guangya", "tianyi"];

const bigIntIdArb = fc
  .bigInt({ min: 100_000_000_000_000_000n, max: 9_007_199_254_740_991_999n })
  .map((n) => n.toString());

function requireProbe(executor: StorageExecutor): NonNullable<StorageExecutor["probeInventoryFile"]> {
  if (typeof executor.probeInventoryFile !== "function") {
    throw new Error("executor.probeInventoryFile is not implemented");
  }
  return executor.probeInventoryFile.bind(executor);
}

describe("pbt-inventory-file: single-file inventory probe & shared deletion classification across 6 drives", () => {
  it("playback getDownloadUrl never misclassifies empty 200 payloads, gateway 404, param errors, or permission/non-file errors as DriveFileNotFoundError", async () => {
    const quarkEmpty = new QuarkCookieClient({
      cookie: "__uid=u1",
      fetchDownloadResponse: async () => ({ body: { code: 0, data: [] }, setCookies: [] }),
    });
    expect(isDriveFileNotFoundError(await quarkEmpty.getDownloadUrl({ fileId: "f1" }).catch((e) => e))).toBe(false);

    const ucParam = new QuarkCookieClient({
      cookie: "__uid=u1",
      profile: UC_PROFILE,
      fetchDownloadResponse: async () => ({ body: { code: 23000, message: "参数错误" }, setCookies: [] }),
    });
    expect(isDriveFileNotFoundError(await ucParam.getDownloadUrl({ fileId: "f1" }).catch((e) => e))).toBe(false);

    const pan123Param = new Pan123Client({
      token: "tok",
      fetchImpl: async (url) =>
        url.includes("/file/info")
          ? { status: 200, text: '{"code":0,"data":{"infoList":[{"FileId":42,"FileName":"a.mkv","Size":1,"Etag":"e","S3KeyFlag":"s","Type":0}]}}' }
          : { status: 200, text: '{"code":5050,"message":"size和etag不匹配"}' },
    });
    expect(isDriveFileNotFoundError(await pan123Param.getDownloadUrl({ fileId: "42" }).catch((e) => e))).toBe(false);

    const guangya404 = new GuangYaClient({
      accessToken: "at",
      refreshToken: "rt",
      fetchImpl: async () => new Response(JSON.stringify({ code: 404, msg: "404 Not Found" }), { status: 404 }),
    });
    expect(isDriveFileNotFoundError(await guangya404.getDownloadUrl({ fileId: "gy1" }).catch((e) => e))).toBe(false);

    const tianyi404 = new TianyiClient({
      sessionKey: "sk",
      sessionSecret: "ss",
      accessToken: "at",
      refreshToken: "rt",
      fetchImpl: async () => ({ status: 404, text: JSON.stringify({ message: "404 Not Found" }) }),
    });
    expect(isDriveFileNotFoundError(await tianyi404.getDownloadUrl({ fileId: "99" }).catch((e) => e))).toBe(false);

    const pan115GatewayMsg = new Pan115CookieClient({
      cookie: "UID=1_A_1",
      fetchJson: async () => ({ state: false, errno: 404, error: "404 Not Found" }),
    });
    expect(isDriveFileNotFoundError(await pan115GatewayMsg.getDownloadUrl({ fileId: "99" }).catch((e) => e))).toBe(false);
  });

  it("never retires another 115 file based on mismatched trash evidence", async () => {
    await fc.assert(fc.asyncProperty(bigIntIdArb, async fileId => {
      const api = new Pan115CookieClient({ cookie:"UID=1_A1_1", fetchJson:async()=>({
        state:true, data:[{fid:String(BigInt(fileId)+1n),pc:"different",is_delete:1}],
      }) });
      const executor=new Storage115Executor({api});
      expect(await executor.probeInventoryFile({fileId})).toBe("unknown");
      expect(isDriveFileNotFoundError(await api.getDownloadUrl({fileId}).catch(e=>e))).toBe(false);
    }), {numRuns:6});
  });

  it("keeps ambiguous service messages from hiding files", async () => {
    for (const msg of ["可能文件不存在或正在处理中", "This is not a file not found error", "文件不存在或无权访问"]) {
      const gy = new GuangYaClient({ accessToken:"at", refreshToken:"rt",
        fetchImpl:async()=> Response.json({code:1234,msg}) });
      expect(await gy.probeInventoryFile({fileId:"one"})).toBe("unknown");
      const family = new QuarkCookieClient({cookie:"__uid=u1",fetchJson:async()=>({code:1234,message:msg})});
      expect(await family.probeInventoryFile({fileId:"one"})).toBe("unknown");
    }
  });

  it("positively and negatively confirms bigint 18-digit fileIds across all 6 brands without downloading file bytes or touching write endpoints", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...ALL_BRANDS),
        bigIntIdArb,
        fc.constantFrom("present" as const, "missing" as const, "trashed" as const),
        async (brand, fileId, scenario) => {
          let downloadedBytes = false;
          const urlsCalled: string[] = [];

          let executor: StorageExecutor;
          if (brand === "pan115") {
            const client = new Pan115CookieClient({
              cookie: "UID=1_A1_1; CID=c; SEID=s",
              fetchJson: async (url) => {
                urlsCalled.push(url);
                if (url.includes("downurl")) downloadedBytes = true;
                if (scenario === "present") {
                  return {
                    state: true,
                    data: [{ file_id: fileId, pc: "pc_ok", n: "Ep01.mkv", s: "104857600" }],
                  };
                }
                if (scenario === "trashed") {
                  return {
                    state: true,
                    data: [{ file_id: fileId, pc: "pc_tr", n: "Ep01.mkv", is_delete: 1 }],
                  };
                }
                return { state: false, errno: 50003, error: "文件不存在" };
              },
            });
            executor = new Storage115Executor({
              api: client,
              apiGuard: new Pan115ApiGuard({ minDelayMs: 0, maxCallsPerOperation: 10 }),
            });
          } else if (brand === "quark" || brand === "uc") {
            const profile = brand === "quark" ? QUARK_PROFILE : UC_PROFILE;
            const client = new QuarkCookieClient({
              cookie: "__uid=u1; __pus=p1",
              profile,
              fetchJson: async (url) => {
                urlsCalled.push(url);
                if (url.includes("/file/download")) downloadedBytes = true;
                if (scenario === "present") {
                  return {
                    code: 0,
                    data: { fid: fileId, file_name: "Ep01.mkv", pdir_fid: "dir_1", dir: false },
                  };
                }
                if (scenario === "trashed") {
                  return {
                    code: 0,
                    data: { fid: fileId, file_name: "Ep01.mkv", pdir_fid: "dir_1", dir: false, trashed: true },
                  };
                }
                return { code: 41008, message: "file not found" };
              },
            });
            executor = new QuarkStorageExecutor({ client, profile });
          } else if (brand === "pan123") {
            const client = new Pan123Client({
              token: "tok_123",
              fetchImpl: async (url, init) => {
                urlsCalled.push(url);
                if (url.includes("/download_info")) downloadedBytes = true;
                expect(init.body).toContain(`"FileId":${fileId}`);
                if (scenario === "present") {
                  return {
                    status: 200,
                    text: `{"code":0,"data":{"infoList":[{"FileId":${fileId},"FileName":"Ep01.mkv","Size":100,"Etag":"e","S3KeyFlag":"s","Type":0,"Trashed":0}]}}`,
                  };
                }
                if (scenario === "trashed") {
                  return {
                    status: 200,
                    text: `{"code":0,"data":{"infoList":[{"FileId":${fileId},"FileName":"Ep01.mkv","Size":100,"Etag":"e","S3KeyFlag":"s","Type":0,"Trashed":1}]}}`,
                  };
                }
                return { status: 200, text: '{"code":0,"data":{"infoList":[]}}' };
              },
              resolveRedirect: async () => {
                downloadedBytes = true;
                return "https://cdn.123pan.example/v.mkv";
              },
            });
            executor = new Pan123StorageExecutor({ client });
          } else if (brand === "guangya") {
            const client = new GuangYaClient({
              accessToken: "at_1",
              refreshToken: "rt_1",
              deviceId: "did_1",
              fetchImpl: async (url) => {
                urlsCalled.push(url);
                if (!url.includes("/get_res_download_url")) downloadedBytes = true;
                if (scenario === "present") {
                  return new Response(
                    JSON.stringify({
                      msg: "success",
                      data: { signedURL: "https://cdn.guangyapan.com/Ep01.mkv", fileName: "Ep01.mkv", fileSize: 100 },
                    }),
                    { status: 200 },
                  );
                }
                return new Response(JSON.stringify({ code: 143, msg: "文件不存在" }), { status: 200 });
              },
            });
            executor = new GuangYaStorageExecutor({ client });
          } else {
            const client = new TianyiClient({
              sessionKey: "sk_1",
              sessionSecret: "ss_1",
              accessToken: "at_1",
              refreshToken: "rt_1",
              fetchImpl: async (url) => {
                urlsCalled.push(url);
                if (scenario === "present") {
                  return {
                    status: 200,
                    text: JSON.stringify({
                      res_code: 0,
                      fileDownloadUrl: "http://download.cloud.189.cn/file?sig=1&amp;k=2",
                    }),
                  };
                }
                return {
                  status: 400,
                  text: JSON.stringify({ errorCode: "FileNotFound", errorMsg: "文件不存在" }),
                };
              },
              resolveRedirect: async () => {
                downloadedBytes = true;
                return "https://cdn.189.cn/Ep01.mkv";
              },
            });
            executor = new TianyiStorageExecutor({ client });
          }

          const verdict = await requireProbe(executor)({ fileId });
          expect(downloadedBytes).toBe(false);
          expect(urlsCalled.length).toBe(1);
          expect(verdict).toBe(scenario === "present" ? "present" : "missing");
        },
      ),
      { numRuns: 36 },
    );
  });

  it("never misclassifies empty/malformed responses, gateway 404, permission/content limits, or ordinary param errors as missing in EITHER probeInventoryFile or playback getDownloadUrl", async () => {
    type NonMissingCase =
      | "empty_200_data"
      | "id_mismatch_or_dir"
      | "gateway_404_json"
      | "gateway_404_html"
      | "param_error"
      | "permission_or_content_limit"
      | "non_file_not_found_wording"
      | "transport_not_found";

    const cases: readonly NonMissingCase[] = [
      "empty_200_data",
      "id_mismatch_or_dir",
      "gateway_404_json",
      "gateway_404_html",
      "param_error",
      "permission_or_content_limit",
      "non_file_not_found_wording",
      "transport_not_found",
    ];

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...ALL_BRANDS),
        fc.constantFrom(...cases),
        bigIntIdArb,
        async (brand, fault, fileId) => {
          const expectsTransientThrow =
            fault === "gateway_404_json" ||
            fault === "gateway_404_html" ||
            fault === "transport_not_found";

          let executor: StorageExecutor;
          if (brand === "pan115") {
            const client = new Pan115CookieClient({
              cookie: "UID=1_A1_1",
              fetchJson: async () => {
                switch (fault) {
                  case "empty_200_data":
                    return { state: true, data: [] };
                  case "id_mismatch_or_dir":
                    return { state: true, data: [{ file_id: "999", pc: "pc_other", fc: 0 }] };
                  case "gateway_404_json":
                    throw new Error("PAN115_HTTP_FAILED: 404");
                  case "gateway_404_html":
                    throw new SyntaxError("Unexpected token '<'");
                  case "param_error":
                    return { state: false, errno: 50003, error: "参数错误: file_id invalid" };
                  case "permission_or_content_limit":
                    return { state: false, errno: 40301, error: "文件内容违规已限制访问" };
                  case "non_file_not_found_wording":
                    return { state: false, errno: 404, error: "目录不存在 / 404 route not found" };
                  case "transport_not_found":
                    throw new Error("getaddrinfo ENOTFOUND webapi.115.com: host not found");
                }
              },
            });
            executor = new Storage115Executor({
              api: client,
              apiGuard: new Pan115ApiGuard({ minDelayMs: 0, maxCallsPerOperation: 10 }),
            });
          } else if (brand === "quark" || brand === "uc") {
            const profile = brand === "quark" ? QUARK_PROFILE : UC_PROFILE;
            const respond = async (): Promise<unknown> => {
              switch (fault) {
                case "empty_200_data":
                  return { code: 0, data: [] };
                case "id_mismatch_or_dir":
                  return { code: 0, data: { fid: fileId, file_name: "Season 01", pdir_fid: "0", dir: true } };
                case "gateway_404_json":
                  return { status: 404, message: "file not found" };
                case "gateway_404_html":
                  throw new Error(`${profile.errorPrefix}_HTTP_FAILED: 404`);
                case "param_error":
                  return { code: 23000, message: "参数错误 invalid parameter" };
                case "permission_or_content_limit":
                  return { code: 41002, message: "permission denied / 内容违规受限" };
                case "non_file_not_found_wording":
                  return { code: 41006, message: "分享不存在" };
                case "transport_not_found":
                  throw new Error("connect ETIMEDOUT: upstream route not found");
              }
            };
            const client = new QuarkCookieClient({
              cookie: "__uid=u1",
              profile,
              fetchJson: respond,
              fetchDownloadResponse: async () => ({ body: await respond(), setCookies: [] }),
            });
            executor = new QuarkStorageExecutor({ client, profile });
          } else if (brand === "pan123") {
            const client = new Pan123Client({
              token: "tok_123",
              fetchImpl: async () => {
                switch (fault) {
                  case "empty_200_data":
                    return { status: 200, text: '{"code":0,"data":{}}' };
                  case "id_mismatch_or_dir":
                    return {
                      status: 200,
                      text: `{"code":0,"data":{"infoList":[{"FileId":${fileId},"FileName":"Dir","Type":1,"Trashed":0}]}}`,
                    };
                  case "gateway_404_json":
                    return { status: 404, text: '{"code":404,"message":"404 page not found"}' };
                  case "gateway_404_html":
                    return { status: 404, text: "<html>404 Not Found</html>" };
                  case "param_error":
                    return { status: 200, text: '{"code":5050,"message":"size和etag不匹配"}' };
                  case "permission_or_content_limit":
                    return { status: 200, text: '{"code":5100,"message":"文件违规审核受限，无权限下载"}' };
                  case "non_file_not_found_wording":
                    return { status: 200, text: '{"code":404,"message":"route not found"}' };
                  case "transport_not_found":
                    throw new Error("upstream host not found");
                }
              },
              resolveRedirect: async (u) => u,
            });
            executor = new Pan123StorageExecutor({ client });
          } else if (brand === "guangya") {
            const client = new GuangYaClient({
              accessToken: "at_1",
              refreshToken: "rt_1",
              deviceId: "did_1",
              fetchImpl: async () => {
                switch (fault) {
                  case "empty_200_data":
                    return new Response(JSON.stringify({ msg: "success", data: {} }), { status: 200 });
                  case "id_mismatch_or_dir":
                    return new Response(
                      JSON.stringify({ msg: "success", data: { fileId: "other_id", signedURL: "https://cdn.guangyapan.com/a.mkv" } }),
                      { status: 200 },
                    );
                  case "gateway_404_json":
                    return new Response(JSON.stringify({ code: 404, msg: "404 Not Found" }), { status: 404 });
                  case "gateway_404_html":
                    return new Response("<html>200 WAF HTML challenge</html>", { status: 200 });
                  case "param_error":
                    return new Response(JSON.stringify({ code: 112, msg: "参数错误" }), { status: 200 });
                  case "permission_or_content_limit":
                    return new Response(JSON.stringify({ code: 203, msg: "内容违规或无权限访问" }), { status: 200 });
                  case "non_file_not_found_wording":
                    return new Response(JSON.stringify({ code: 201, msg: "分享不存在 / 用户不存在" }), { status: 200 });
                  case "transport_not_found":
                    throw new Error("upstream host not found");
                }
              },
            });
            executor = new GuangYaStorageExecutor({ client });
          } else {
            const client = new TianyiClient({
              sessionKey: "sk_1",
              sessionSecret: "ss_1",
              accessToken: "at_1",
              refreshToken: "rt_1",
              fetchImpl: async () => {
                switch (fault) {
                  case "empty_200_data":
                    return { status: 200, text: "{}" };
                  case "id_mismatch_or_dir":
                    return { status: 200, text: JSON.stringify({ res_code: 0, fileDownloadUrl: "http://127.0.0.1/private" }) };
                  case "gateway_404_json":
                    return { status: 404, text: JSON.stringify({ message: "404 Not Found" }) };
                  case "gateway_404_html":
                    return { status: 404, text: "<html>404 Not Found</html>" };
                  case "param_error":
                    return { status: 400, text: JSON.stringify({ errorCode: "InvalidArgument", errorMsg: "参数不存在" }) };
                  case "permission_or_content_limit":
                    return { status: 200, text: JSON.stringify({ res_code: "FileTooLarge", res_message: "文件过大需客户端下载" }) };
                  case "non_file_not_found_wording":
                    return { status: 400, text: JSON.stringify({ errorCode: "UserNotFound", errorMsg: "用户不存在 / ShareNotFound" }) };
                  case "transport_not_found":
                    throw new Error("proxy route not found");
                }
              },
              resolveRedirect: async (u) => u,
            });
            executor = new TianyiStorageExecutor({ client });
          }

          // 1. probeInventoryFile: NEVER "missing", NEVER "present", NEVER BrandAuthError!
          const probe = requireProbe(executor);
          if (expectsTransientThrow) {
            const err = await probe({ fileId }).then(
              (v) => new Error(`expected transient rejection, got ${v}`),
              (e: unknown) => e,
            );
            expect(isBrandStorageAuthError(err)).toBe(false);
            expect(isDriveFileNotFoundError(err)).toBe(false);
          } else {
            await expect(probe({ fileId })).resolves.toBe("unknown");
          }

          // 2. Shared playback getDownloadUrl check (skip id_mismatch_or_dir on quark/123 where download mock differs)
          if (fault !== "id_mismatch_or_dir" && executor.getDownloadUrl) {
            const dlErr = await executor.getDownloadUrl({ fileId }).then(
              () => new Error("expected download resolution to fail"),
              (e: unknown) => e,
            );
            expect(isDriveFileNotFoundError(dlErr)).toBe(false);
            expect(isBrandStorageAuthError(dlErr)).toBe(false);
          }
        },
      ),
      { numRuns: 64 },
    );
  });

  it("strictly separates brand auth errors (rethrows isBrandStorageAuthError) from transient HTTP 5xx errors across all 6 brands, while allowing Guangya/Tianyi token self-heal", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...ALL_BRANDS),
        fc.constantFrom("auth_dead" as const, "http_502" as const),
        bigIntIdArb,
        async (brand, mode, fileId) => {
          let executor: StorageExecutor;
          if (brand === "pan115") {
            executor = new Storage115Executor({
              api: new Pan115CookieClient({
                cookie: "UID=1_A1_1",
                fetchJson: async () => {
                  if (mode === "auth_dead") return { state: false, errno: 990001, error: "登录超时，请重新登录。" };
                  throw new Error("PAN115_HTTP_FAILED: 502");
                },
              }),
              apiGuard: new Pan115ApiGuard({ minDelayMs: 0, maxCallsPerOperation: 10 }),
            });
          } else if (brand === "quark" || brand === "uc") {
            const profile = brand === "quark" ? QUARK_PROFILE : UC_PROFILE;
            executor = new QuarkStorageExecutor({
              profile,
              client: new QuarkCookieClient({
                cookie: "__uid=u1",
                profile,
                fetchJson: async () => {
                  if (mode === "auth_dead") return { code: 31001, message: "require login [guest]" };
                  throw new Error(`${profile.errorPrefix}_HTTP_FAILED: 502`);
                },
              }),
            });
          } else if (brand === "pan123") {
            executor = new Pan123StorageExecutor({
              client: new Pan123Client({
                token: "tok",
                fetchImpl: async () =>
                  mode === "auth_dead"
                    ? { status: 200, text: '{"code":20101,"message":"未登录"}' }
                    : { status: 502, text: "<html>502 Bad Gateway</html>" },
              }),
            });
          } else if (brand === "guangya") {
            executor = new GuangYaStorageExecutor({
              client: new GuangYaClient({
                accessToken: "at",
                refreshToken: "rt",
                fetchImpl: async (url) => {
                  if (mode === "auth_dead") {
                    return url.includes("/v1/auth/token")
                      ? new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })
                      : new Response(JSON.stringify({ code: 110, msg: "token expired" }), { status: 200 });
                  }
                  return new Response("502 Bad Gateway", { status: 502 });
                },
              }),
            });
          } else {
            executor = new TianyiStorageExecutor({
              client: new TianyiClient({
                sessionKey: "sk",
                sessionSecret: "ss",
                accessToken: "",
                refreshToken: "",
                fetchImpl: async () =>
                  mode === "auth_dead"
                    ? { status: 400, text: JSON.stringify({ errorCode: "InvalidSessionKey", errorMsg: "check ip error" }) }
                    : { status: 502, text: "<html>502</html>" },
              }),
            });
          }

          const caught = await requireProbe(executor)({ fileId }).then(
            (v) => new Error(`expected rejection, got ${v}`),
            (e: unknown) => e,
          );
          expect(isDriveFileNotFoundError(caught)).toBe(false);
          if (mode === "auth_dead") {
            expect(isBrandStorageAuthError(caught)).toBe(true);
            if (brand === "pan115") expect(caught).toBeInstanceOf(Pan115AuthError);
            if (brand === "quark" || brand === "uc") expect(caught).toBeInstanceOf(QuarkAuthError);
            if (brand === "pan123") expect(caught).toBeInstanceOf(Pan123AuthError);
            if (brand === "guangya") expect(caught).toBeInstanceOf(GuangYaAuthError);
            if (brand === "tianyi") expect(caught).toBeInstanceOf(TianyiAuthError);
          } else {
            expect(isBrandStorageAuthError(caught)).toBe(false);
          }
        },
      ),
      { numRuns: 24 },
    );

    // Self-heal on Guangya & Tianyi during probeInventoryFile:
    let gyCalls = 0;
    const gyExec = new GuangYaStorageExecutor({
      client: new GuangYaClient({
        accessToken: "stale",
        refreshToken: "rt",
        fetchImpl: async (url) => {
          if (url.includes("/v1/auth/token")) {
            return new Response(JSON.stringify({ access_token: "fresh", refresh_token: "rt2" }), { status: 200 });
          }
          gyCalls += 1;
          return gyCalls === 1
            ? new Response(JSON.stringify({ code: 110, msg: "expired" }), { status: 200 })
            : new Response(JSON.stringify({ msg: "success", data: { signedURL: "https://cdn.guangyapan.com/ok.mkv" } }), { status: 200 });
        },
      }),
    });
    await expect(requireProbe(gyExec)({ fileId: "gy_ok" })).resolves.toBe("present");

    let tyCalls = 0;
    const tyExec = new TianyiStorageExecutor({
      client: new TianyiClient({
        sessionKey: "stale_sk",
        accessToken: "at_ok",
        refreshToken: "rt_ok",
        fetchImpl: async (url) => {
          if (url.includes("/getSessionForPC.action")) {
            return {
              status: 200,
              text: JSON.stringify({ sessionKey: "fresh_sk", sessionSecret: "fresh_sec", accessToken: "at_ok", refreshToken: "rt_ok" }),
            };
          }
          tyCalls += 1;
          return tyCalls === 1
            ? { status: 400, text: JSON.stringify({ errorCode: "InvalidSessionKey", errorMsg: "sessionKey invalid" }) }
            : { status: 200, text: JSON.stringify({ res_code: 0, fileDownloadUrl: "https://download.cloud.189.cn/ok.mkv" }) };
        },
      }),
    });
    await expect(requireProbe(tyExec)({ fileId: "924511245739356595" })).resolves.toBe("present");
  });

  it("preserves 115 pacing/budget guard, 123 rate-limit backoff (100011), AbortSignal cancellation, non-numeric ID safety, and `this` binding", async () => {
    // 1. 115 guard: minDelayMs pacing + budget exhaustion + stateful `this` binding
    const delays: number[] = [];
    let clock = 1000;
    class Stateful115Api {
      private readonly expectedPc = "pc_stateful";
      async createFolder() { return "0"; }
      async listItems() { return []; }
      async getDirectoryInfo() { return null; }
      async receiveShare() { return { ok: true, message: "" }; }
      async addOfflineTask() { return { ok: true, message: "" }; }
      async removeOfflineTask() { return { ok: true, message: "" }; }
      async listOfflineTasks() { return []; }
      async moveItems() { return { ok: true, message: "" }; }
      async deleteItems() { return { ok: true, message: "" }; }
      async renameFile() { return { ok: true, message: "" }; }
      async getFileInfo(input: { fileId: string }) {
        if (!this.expectedPc) throw new Error("lost this binding");
        return input.fileId === "gone"
          ? null
          : { fileId: input.fileId, pickcode: this.expectedPc, fileName: "a.mkv", fileSize: 10, durationSeconds: 1 };
      }
    }
    const guard = new Pan115ApiGuard({
      minDelayMs: 1200,
      maxCallsPerOperation: 2,
      now: () => clock,
      sleep: async (ms) => {
        delays.push(ms);
        clock += ms;
      },
    });
    const exec115 = new Storage115Executor({ api: new Stateful115Api(), apiGuard: guard });
    expect(await requireProbe(exec115)({ fileId: "f1" })).toBe("present");
    clock += 200;
    expect(await requireProbe(exec115)({ fileId: "gone" })).toBe("missing");
    expect(delays).toEqual([1000]);
    expect(exec115.apiCallCount()).toBe(2);
    await expect(requireProbe(exec115)({ fileId: "f2" })).rejects.toBeInstanceOf(Pan115RiskControlError);

    // 2. 123 rate-limit (code=100011) propagates to drivePacer("pan123") and succeeds on retry
    let attempts123 = 0;
    const sleeps123: number[] = [];
    let now123 = 0;
    const exec123 = new Pan123StorageExecutor({
      client: new Pan123Client({
        token: "tok",
        fetchImpl: async () => {
          attempts123 += 1;
          if (attempts123 === 1) {
            return { status: 200, text: '{"code":100011,"message":"请勿频繁操作"}' };
          }
          return { status: 200, text: '{"code":0,"data":{"infoList":[{"FileId":42,"FileName":"a.mkv","Type":0,"Trashed":0}]}}' };
        },
      }),
    });
    const pace123 = drivePacer("pan123", {
      now: () => now123,
      sleep: async (ms) => {
        sleeps123.push(ms);
        now123 += ms;
      },
    });
    expect(await pace123(() => requireProbe(exec123)({ fileId: "42" }))).toBe("present");
    expect(attempts123).toBe(2);
    expect(sleeps123).toEqual([30_000]);

    // Non-numeric 123 fileId returns "unknown" (never throws PAN123_BAD_ID as missing)
    expect(await requireProbe(exec123)({ fileId: "not_a_number" })).toBe("unknown");

    // 3. Pre-aborted AbortSignal performs ZERO network calls across all 6 brands
    const preAborted = new AbortController();
    preAborted.abort(new Error("probe cancelled"));
    const failIfCalled = () => {
      throw new Error("network must not be called when signal is already aborted");
    };
    const executors: StorageExecutor[] = [
      new Storage115Executor({
        api: new Pan115CookieClient({ cookie: "UID=1_A_1", fetchJson: failIfCalled }),
        apiGuard: new Pan115ApiGuard({ minDelayMs: 0, maxCallsPerOperation: 5 }),
      }),
      new QuarkStorageExecutor({ client: new QuarkCookieClient({ cookie: "__uid=1", fetchJson: failIfCalled }) }),
      new QuarkStorageExecutor({
        profile: UC_PROFILE,
        client: new QuarkCookieClient({ cookie: "__uid=1", profile: UC_PROFILE, fetchJson: failIfCalled }),
      }),
      new Pan123StorageExecutor({ client: new Pan123Client({ token: "t", fetchImpl: failIfCalled }) }),
      new GuangYaStorageExecutor({ client: new GuangYaClient({ accessToken: "a", refreshToken: "r", fetchImpl: failIfCalled }) }),
      new TianyiStorageExecutor({
        client: new TianyiClient({ sessionKey: "s", sessionSecret: "ss", accessToken: "a", refreshToken: "r", fetchImpl: failIfCalled }),
      }),
    ];
    for (const ex of executors) {
      await expect(requireProbe(ex)({ fileId: "12345", signal: preAborted.signal })).rejects.toThrow(/probe cancelled/);
    }

    // 4. Mid-flight AbortSignal forwards init.signal into every brand's transport and rejects cleanly
    let activeCtrl: AbortController | undefined;
    const awaitTransportAbort = <T>(signal: AbortSignal | undefined): Promise<T> =>
      new Promise<T>((_resolve, reject) => {
        if (!signal) {
          reject(new Error("expected AbortSignal to be forwarded to transport"));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason ?? new Error("aborted"));
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
        queueMicrotask(() => activeCtrl?.abort(new Error("mid-flight abort")));
      });
    const makeInFlightExecutors = (): StorageExecutor[] => [
      new Storage115Executor({
        api: new Pan115CookieClient({ cookie: "UID=1_A_1", fetchJson: (_u, init) => awaitTransportAbort(init.signal) }),
        apiGuard: new Pan115ApiGuard({ minDelayMs: 0, maxCallsPerOperation: 5 }),
      }),
      new QuarkStorageExecutor({ client: new QuarkCookieClient({ cookie: "__uid=1", fetchJson: (_u, init) => awaitTransportAbort(init.signal) }) }),
      new QuarkStorageExecutor({
        profile: UC_PROFILE,
        client: new QuarkCookieClient({ cookie: "__uid=1", profile: UC_PROFILE, fetchJson: (_u, init) => awaitTransportAbort(init.signal) }),
      }),
      new Pan123StorageExecutor({ client: new Pan123Client({ token: "t", fetchImpl: (_u, init) => awaitTransportAbort(init.signal) }) }),
      new GuangYaStorageExecutor({ client: new GuangYaClient({ accessToken: "a", refreshToken: "r", fetchImpl: (_u, init) => awaitTransportAbort(init?.signal ?? undefined) }) }),
      new TianyiStorageExecutor({
        client: new TianyiClient({ sessionKey: "s", sessionSecret: "ss", accessToken: "a", refreshToken: "r", fetchImpl: (_u, init) => awaitTransportAbort(init.signal) }),
      }),
    ];
    for (const ex of makeInFlightExecutors()) {
      activeCtrl = new AbortController();
      const err = await requireProbe(ex)({ fileId: "12345", signal: activeCtrl.signal }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/mid-flight abort/);
      expect(isBrandStorageAuthError(err)).toBe(false);
      expect(isDriveFileNotFoundError(err)).toBe(false);
    }
    // Also verify Tianyi abort during WebCrypto HMAC signing (before fetchImpl is reached) makes ZERO transport calls:
    const hmacRaceCtrl = new AbortController();
    const tianyiNoTransportOnHmacAbort = new TianyiStorageExecutor({
      client: new TianyiClient({ sessionKey: "s", sessionSecret: "ss", accessToken: "a", refreshToken: "r", fetchImpl: failIfCalled }),
    });
    const hmacRacePending = requireProbe(tianyiNoTransportOnHmacAbort)({ fileId: "12345", signal: hmacRaceCtrl.signal });
    hmacRaceCtrl.abort(new Error("aborted during hmac"));
    await expect(hmacRacePending).rejects.toThrow(/aborted during hmac/);

    // 5. Minimal structural fakes without single-file probe/getFileInfo degrade safely to "unknown", and class `this` binding holds
    class StatefulProbeClient {
      private readonly verdict = "present" as const;
      async probeInventoryFile() {
        if (!this.verdict) throw new Error("lost this binding");
        return this.verdict;
      }
    }
    for (const ex of [
      new QuarkStorageExecutor({ client: new StatefulProbeClient() as unknown as QuarkCookieClient }),
      new Pan123StorageExecutor({ client: new StatefulProbeClient() as unknown as Pan123Client }),
      new GuangYaStorageExecutor({ client: new StatefulProbeClient() as unknown as GuangYaClient }),
      new TianyiStorageExecutor({ client: new StatefulProbeClient() as unknown as TianyiClient }),
    ]) {
      expect(await requireProbe(ex)({ fileId: "42" })).toBe("present");
    }
    expect(
      await requireProbe(
        new Storage115Executor({
          api: {
            createFolder: async () => "0",
            listItems: async () => [],
            getDirectoryInfo: async () => null,
            receiveShare: async () => ({ ok: true, message: "" }),
            addOfflineTask: async () => ({ ok: true, message: "" }),
            removeOfflineTask: async () => ({ ok: true, message: "" }),
            listOfflineTasks: async () => [],
            moveItems: async () => ({ ok: true, message: "" }),
            deleteItems: async () => ({ ok: true, message: "" }),
            renameFile: async () => ({ ok: true, message: "" }),
          },
        }),
      )({ fileId: "42" }),
    ).toBe("unknown");
    expect(await requireProbe(new QuarkStorageExecutor({ client: {} as QuarkCookieClient }))({ fileId: "42" })).toBe("unknown");
    expect(await requireProbe(new Pan123StorageExecutor({ client: {} as Pan123Client }))({ fileId: "42" })).toBe("unknown");
    expect(await requireProbe(new GuangYaStorageExecutor({ client: {} as unknown as GuangYaClient }))({ fileId: "42" })).toBe("unknown");
    expect(await requireProbe(new TianyiStorageExecutor({ client: {} as TianyiClient }))({ fileId: "42" })).toBe("unknown");

    // 6. 115 risk-control / busy error on /files/get_info rethrows rather than turning into "unknown"
    const riskExec115 = new Storage115Executor({
      api: new Pan115CookieClient({
        cookie: "UID=1_A_1",
        fetchJson: async () => ({ state: false, errno: 99, error: "当前访问请求过于频繁，暂时阻断" }),
      }),
      apiGuard: new Pan115ApiGuard({ minDelayMs: 0, maxCallsPerOperation: 5 }),
    });
    await expect(requireProbe(riskExec115)({ fileId: "42" })).rejects.toBeInstanceOf(Pan115RiskControlError);
  });
});
