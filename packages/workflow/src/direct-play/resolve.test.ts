import { describe, expect, it } from "vitest";
import { DirectPlayError, resolveDirectLink, type DirectPlayHttp } from "./index.js";

const FILE_ID = "524523266676301530";

describe("portable PikPak direct playback", () => {
  it.each([200, 401, 404, 409])("only uses a bearer for the links API and leaves refresh to the host (%i)", async status => {
    const calls: string[] = [];
    const link = resolveDirectLink({
      credential: { provider: "pikpak", accessToken: "test", credentialEpoch: 4 }, fileId: FILE_ID,
      playerUserAgent: "mpv", networkTag: "wifi", onDurableRotation: async () => { throw new Error("no local rotation"); },
      http: async request => {
        calls.push(request.url);
        expect(request.headers.Authorization).toBe("Bearer test");
        expect(request.credentials).toBe("omit");
        return { status, headers: new Headers(), text: JSON.stringify(status === 200
          ? { file_id: FILE_ID, links: [{ kind: "content", url: "https://cdn.example/file" }] }
          : { error: { code: "not_found" } }) };
      },
    });
    if (status === 200) await expect(link).resolves.toMatchObject({ headers: {}, supportsRedirect: true, url: "https://cdn.example/file" });
    else await expect(link).rejects.toMatchObject({ code: status === 401 ? "auth" : status === 404 ? "file_not_found" : "protocol" });
    expect(calls).toEqual(["https://pikpak.ai/api/v1/files/" + FILE_ID + "/links"]);
  });
});
const TIANYI_CREDENTIAL = {
  provider: "tianyi",
  credentialEpoch: 1,
  accessToken: "at",
  refreshToken: "rt",
} as const;
const TIANYI_OVERLAY = {
  durableEpoch: 1,
  tianyi: {
    networkTag: "wifi",
    mintedForAccessToken: "at",
    sessionKey: "cached-sk",
    sessionSecret: "cached-secret",
  },
} as const;

function tianyiDownloadHttp(body: Record<string, unknown>): DirectPlayHttp {
  return async (req) => {
    const url = new URL(req.url);
    if (!url.pathname.includes("getFileDownloadUrl.action")) {
      throw new Error(`unexpected direct-play request: ${url.pathname}`);
    }
    return { status: 200, headers: new Headers(), text: JSON.stringify(body) };
  };
}

describe("resolveDirectLink Tianyi file-absence classification", () => {
  it("maps live InfoSecurityErrorCode blacklist rejection to DirectPlayError(file_not_found)", async () => {
    const http = tianyiDownloadHttp({
      res_code: "InfoSecurityErrorCode",
      res_message:
        "checkInfoSecu4FileDownload() - userFileId=524523266676301530, md5=DE48BF1F65A30DDB60291BFD75E7C431, fileSize=76315188624, inBlack=true, in black list.",
    });

    await expect(
      resolveDirectLink({
        credential: TIANYI_CREDENTIAL,
        overlay: TIANYI_OVERLAY,
        fileId: FILE_ID,
        playerUserAgent: "mpv-mobile/1.0",
        networkTag: "wifi",
        http,
      }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof DirectPlayError && error.code === "file_not_found",
    );
  });

  it("keeps generic InfoSecurityErrorCode without blacklist signal as DirectPlayError(protocol)", async () => {
    const http = tianyiDownloadHttp({
      res_code: "InfoSecurityErrorCode",
      res_message: "checkInfoSecu4FileDownload() - temporary risk check error",
    });

    await expect(
      resolveDirectLink({
        credential: TIANYI_CREDENTIAL,
        overlay: TIANYI_OVERLAY,
        fileId: FILE_ID,
        playerUserAgent: "mpv-mobile/1.0",
        networkTag: "wifi",
        http,
      }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof DirectPlayError && error.code === "protocol",
    );
  });

  it("maps FileNotFound with Java diagnostic prefix to file_not_found, but preserves protocol for share/folder messages", async () => {
    const foundHttp = tianyiDownloadHttp({
      res_code: "FileNotFound",
      res_message: "getFileDownloadUrl() - userFileId=524523266676301530, file not found",
    });
    await expect(
      resolveDirectLink({
        credential: TIANYI_CREDENTIAL,
        overlay: TIANYI_OVERLAY,
        fileId: FILE_ID,
        playerUserAgent: "mpv-mobile/1.0",
        networkTag: "wifi",
        http: foundHttp,
      }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof DirectPlayError && error.code === "file_not_found",
    );

    const shareHttp = tianyiDownloadHttp({
      res_code: "FileNotFound",
      res_message: "getFileDownloadUrl() - share not found",
    });
    await expect(
      resolveDirectLink({
        credential: TIANYI_CREDENTIAL,
        overlay: TIANYI_OVERLAY,
        fileId: FILE_ID,
        playerUserAgent: "mpv-mobile/1.0",
        networkTag: "wifi",
        http: shareHttp,
      }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof DirectPlayError && error.code === "protocol",
    );
  });

  it("maps FileNotFound containing direct download + userFileId to file_not_found", async () => {
    const http = tianyiDownloadHttp({
      res_code: "FileNotFound",
      res_message: "getFileDownloadUrl() - direct download failed, userFileId=524523266676301530, file not found",
    });

    await expect(
      resolveDirectLink({
        credential: TIANYI_CREDENTIAL,
        overlay: TIANYI_OVERLAY,
        fileId: FILE_ID,
        playerUserAgent: "mpv-mobile/1.0",
        networkTag: "wifi",
        http,
      }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof DirectPlayError && error.code === "file_not_found",
    );
  });

  it.each([
    "getFileDownloadUrl() - shareId=123 not exist",
    "getFileDownloadUrl() - folderId=456 missing",
    "getFileDownloadUrl() - dirId=789 not found",
  ])("preserves protocol for FileNotFound with camelCase scope id (%s)", async (res_message) => {
    const http = tianyiDownloadHttp({
      res_code: "FileNotFound",
      res_message,
    });

    await expect(
      resolveDirectLink({
        credential: TIANYI_CREDENTIAL,
        overlay: TIANYI_OVERLAY,
        fileId: FILE_ID,
        playerUserAgent: "mpv-mobile/1.0",
        networkTag: "wifi",
        http,
      }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof DirectPlayError && error.code === "protocol",
    );
  });
});
