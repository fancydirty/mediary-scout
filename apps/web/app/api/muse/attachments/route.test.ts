import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { MUSE_ATTACHMENT_MAX_BYTES } from "../../../../lib/muse/attachments-shared";

let currentAccountId = "acct_user_1";
let demoMode = false;

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    connection: vi.fn(async () => undefined),
  };
});

vi.mock("../../../../lib/demo-mode", () => ({
  isDemoMode: () => demoMode,
}));

vi.mock("../../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => currentAccountId,
}));

import { POST as uploadAttachment } from "./route";
import { DELETE as deleteAttachmentById, GET as getAttachmentById } from "./[id]/route";

const PNG_MAGIC = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function makeMultipartRequest(
  file: File,
  headers: Record<string, string> = {
    origin: "http://localhost:3300",
    host: "localhost:3300",
  },
): NextRequest {
  const form = new FormData();
  form.append("file", file);
  return new NextRequest("http://localhost:3300/api/muse/attachments", {
    method: "POST",
    headers,
    body: form,
  });
}

describe("/api/muse/attachments & /api/muse/attachments/[id]", () => {
  let tmpDataDir: string;
  const prevDataDir = process.env.MEDIA_TRACK_DATA_DIR;

  beforeEach(async () => {
    tmpDataDir = await mkdtemp(path.join(os.tmpdir(), "muse-att-route-"));
    process.env.MEDIA_TRACK_DATA_DIR = tmpDataDir;
    currentAccountId = "acct_user_1";
    demoMode = false;
  });

  afterEach(async () => {
    if (prevDataDir === undefined) {
      delete process.env.MEDIA_TRACK_DATA_DIR;
    } else {
      process.env.MEDIA_TRACK_DATA_DIR = prevDataDir;
    }
    await rm(tmpDataDir, { recursive: true, force: true });
  });

  it("enforces same-origin 403, unauthenticated 401, demo 403, non-multipart 415, and oversized 413 on POST", async () => {
    const validFile = new File([PNG_MAGIC], "poster.png", { type: "image/png" });

    // Cross-origin -> 403
    const crossOriginRes = await uploadAttachment(
      makeMultipartRequest(validFile, {
        origin: "https://evil.example.com",
        host: "localhost:3300",
      }),
    );
    expect(crossOriginRes.status).toBe(403);

    // Demo mode -> 403
    demoMode = true;
    const demoRes = await uploadAttachment(makeMultipartRequest(validFile));
    expect(demoRes.status).toBe(403);
    demoMode = false;

    // Unauthenticated -> 401
    currentAccountId = "acct_unauthenticated";
    const unauthRes = await uploadAttachment(makeMultipartRequest(validFile));
    expect(unauthRes.status).toBe(401);
    currentAccountId = "acct_user_1";

    // Non-multipart -> 415
    const jsonReq = new NextRequest("http://localhost:3300/api/muse/attachments", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3300",
        host: "localhost:3300",
      },
      body: JSON.stringify({ file: "nope" }),
    });
    const nonMultipartRes = await uploadAttachment(jsonReq);
    expect(nonMultipartRes.status).toBe(415);

    // Oversized (> 5 MiB) -> 413
    const bigBytes = new Uint8Array(MUSE_ATTACHMENT_MAX_BYTES + 2048);
    bigBytes.set(PNG_MAGIC, 0);
    const bigFile = new File([bigBytes], "giant.png", { type: "image/png" });
    const bigRes = await uploadAttachment(makeMultipartRequest(bigFile));
    expect(bigRes.status).toBe(413);
  });

  it("uploads image & subtitle descriptors, serves images with strict security headers, blocks subtitle GET & cross-account GET, and enforces same-origin DELETE", async () => {
    const imgFile = new File([PNG_MAGIC], "海报测试.png", { type: "image/png" });
    const postImgRes = await uploadAttachment(makeMultipartRequest(imgFile));
    expect(postImgRes.status).toBe(200);
    expect(postImgRes.headers.get("cache-control")).toBe("no-store");
    const imgJson = (await postImgRes.json()) as {
      ok: boolean;
      attachment: { id: string; kind: string; mediaType: string; url: string };
    };
    expect(imgJson.ok).toBe(true);
    expect(imgJson.attachment.kind).toBe("image");
    expect(imgJson.attachment.mediaType).toBe("image/png");

    // GET image -> 200 + strict security headers
    const getImgRes = await getAttachmentById(
      new NextRequest(`http://localhost:3300${imgJson.attachment.url}`),
      { params: Promise.resolve({ id: imgJson.attachment.id }) },
    );
    expect(getImgRes.status).toBe(200);
    expect(getImgRes.headers.get("content-type")).toBe("image/png");
    expect(getImgRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getImgRes.headers.get("content-security-policy")).toBe(
      "default-src 'none'; img-src 'self'; sandbox",
    );
    expect(getImgRes.headers.get("content-disposition")).toContain("inline; filename*=UTF-8''");
    expect(getImgRes.headers.get("cache-control")).toBe("private, max-age=86400, immutable");

    // Other account GET -> 404
    currentAccountId = "acct_stranger";
    const strangerGetRes = await getAttachmentById(
      new NextRequest(`http://localhost:3300${imgJson.attachment.url}`),
      { params: Promise.resolve({ id: imgJson.attachment.id }) },
    );
    expect(strangerGetRes.status).toBe(404);
    currentAccountId = "acct_user_1";

    // Subtitle upload -> 200, but GET subtitle -> 404
    const srtContent = "1\n00:00:01,000 --> 00:00:03,000\n高达出击！\n";
    const subFile = new File([srtContent], "Gundam00.S01E01.chs.srt", { type: "text/plain" });
    const postSubRes = await uploadAttachment(makeMultipartRequest(subFile));
    expect(postSubRes.status).toBe(200);
    const subJson = (await postSubRes.json()) as {
      ok: boolean;
      attachment: { id: string; kind: string; url: string };
    };
    expect(subJson.attachment.kind).toBe("subtitle");

    const getSubRes = await getAttachmentById(
      new NextRequest(`http://localhost:3300${subJson.attachment.url}`),
      { params: Promise.resolve({ id: subJson.attachment.id }) },
    );
    expect(getSubRes.status).toBe(404);

    // Cross-origin DELETE -> 403
    const badDeleteRes = await deleteAttachmentById(
      new NextRequest(`http://localhost:3300${imgJson.attachment.url}`, {
        method: "DELETE",
        headers: {
          origin: "https://evil.example.com",
          host: "localhost:3300",
        },
      }),
      { params: Promise.resolve({ id: imgJson.attachment.id }) },
    );
    expect(badDeleteRes.status).toBe(403);

    // Same-origin DELETE -> 200, subsequent GET -> 404
    const okDeleteRes = await deleteAttachmentById(
      new NextRequest(`http://localhost:3300${imgJson.attachment.url}`, {
        method: "DELETE",
        headers: {
          origin: "http://localhost:3300",
          host: "localhost:3300",
        },
      }),
      { params: Promise.resolve({ id: imgJson.attachment.id }) },
    );
    expect(okDeleteRes.status).toBe(200);

    const afterDeleteRes = await getAttachmentById(
      new NextRequest(`http://localhost:3300${imgJson.attachment.url}`),
      { params: Promise.resolve({ id: imgJson.attachment.id }) },
    );
    expect(afterDeleteRes.status).toBe(404);
  });
});
