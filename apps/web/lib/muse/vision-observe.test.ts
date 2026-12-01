import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { APICallError, type LanguageModel } from "ai";
import { InMemoryWorkflowRepository } from "@media-track/workflow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareMuseAttachmentContext } from "./attachments-context";
import { saveMuseAttachment, saveMuseImageObservation } from "./attachments-store";
import {
  computeMuseVisionModelKey,
  isImageInputUnsupportedError,
  isMuseVisionMarkedUnsupported,
  markMuseVisionUnsupported,
  observeMuseImages,
  splitImagesIntoBatches,
} from "./vision-observe";

const PNG_MAGIC = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const dummyModel = {} as LanguageModel;

function makeApiError(statusCode: number, message: string, responseBody = "") {
  return new APICallError({
    message,
    url: "https://api.example.com/v1/chat/completions",
    requestBodyValues: {},
    statusCode,
    responseHeaders: {},
    responseBody,
    isRetryable: statusCode >= 500,
  });
}

describe("vision-observe", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), "muse-vision-"));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("parses fenced Markdown JSON and enforces strict array/character caps", async () => {
    const fortyFiveLines = Array.from({ length: 45 }, (_, idx) => `L${idx}-${"字".repeat(150)}`);
    const fifteenTitles = Array.from({ length: 15 }, (_, idx) => ({
      title: `候选片名_${idx}`,
      year: 2010 + idx,
      confidence: "high",
    }));

    const generateMock = vi.fn(async () => ({
      text: [
        "```json",
        JSON.stringify([
          {
            kind: "poster",
            visibleText: fortyFiveLines,
            candidateTitles: fifteenTitles,
            people: Array.from({ length: 16 }, (_, idx) => `演员_${idx}`),
            summary: "摘".repeat(420),
          },
        ]),
        "```",
      ].join("\n"),
    })) as unknown as typeof import("ai").generateText;

    const map = await observeMuseImages({
      model: dummyModel,
      modelKey: "mk_test",
      images: [
        {
          id: "matt_000000000000000000000001",
          filename: "poster.png",
          mediaType: "image/png",
          bytes: PNG_MAGIC,
        },
      ],
      userText: "这是哪部电影？",
      generateTextImpl: generateMock,
    });

    const obs = map.get("matt_000000000000000000000001");
    expect(obs?.status).toBe("ok");
    expect(obs?.kind).toBe("poster");
    expect(obs?.visibleText).toHaveLength(40);
    expect(obs?.visibleText?.[0]?.length).toBeLessThanOrEqual(120);
    expect(obs?.candidateTitles).toHaveLength(12);
    expect(obs?.people).toHaveLength(12);
    expect(obs?.summary?.length).toBe(300);
  });

  it("classifies non-JSON output and 500 errors as failed, and 400 image_url errors as unsupported", async () => {
    const nonJsonRes = await observeMuseImages({
      model: dummyModel,
      modelKey: "mk_test",
      images: [
        {
          id: "matt_000000000000000000000002",
          filename: "poster.png",
          mediaType: "image/png",
          bytes: PNG_MAGIC,
        },
      ],
      userText: "",
      generateTextImpl: (async () => ({
        text: "抱歉，我输出的不是 JSON。",
      })) as unknown as typeof import("ai").generateText,
    });
    expect(nonJsonRes.get("matt_000000000000000000000002")?.status).toBe("failed");

    const err400 = makeApiError(400, "Invalid content type: image_url is not supported by this model");
    expect(isImageInputUnsupportedError(err400)).toBe(true);

    const unsupRes = await observeMuseImages({
      model: dummyModel,
      modelKey: "mk_test",
      images: [
        {
          id: "matt_000000000000000000000003",
          filename: "poster.png",
          mediaType: "image/png",
          bytes: PNG_MAGIC,
        },
      ],
      userText: "",
      generateTextImpl: (async () => {
        throw err400;
      }) as unknown as typeof import("ai").generateText,
    });
    expect(unsupRes.get("matt_000000000000000000000003")?.status).toBe("unsupported");

    const err500 = makeApiError(500, "Internal Server Error (vision gateway overloaded)");
    expect(isImageInputUnsupportedError(err500)).toBe(false);

    const fail500Res = await observeMuseImages({
      model: dummyModel,
      modelKey: "mk_test",
      images: [
        {
          id: "matt_000000000000000000000004",
          filename: "poster.png",
          mediaType: "image/png",
          bytes: PNG_MAGIC,
        },
      ],
      userText: "",
      generateTextImpl: (async () => {
        throw err500;
      }) as unknown as typeof import("ai").generateText,
    });
    expect(fail500Res.get("matt_000000000000000000000004")?.status).toBe("failed");
  });

  it("splits batches exceeding 8 MiB and invalidates cached observations when modelKey changes or unsupported flag hits", async () => {
    const fourPointFiveMb = Buffer.alloc(4.5 * 1024 * 1024, 0x11);
    const batches = splitImagesIntoBatches([
      { id: "1", bytes: fourPointFiveMb },
      { id: "2", bytes: fourPointFiveMb },
      { id: "3", bytes: Buffer.alloc(2 * 1024 * 1024, 0x22) },
    ]);
    expect(batches).toHaveLength(2);
    expect(batches[0]?.map((x) => x.id)).toEqual(["1"]);
    expect(batches[1]?.map((x) => x.id)).toEqual(["2", "3"]);

    const repo = new InMemoryWorkflowRepository();
    const keyA = computeMuseVisionModelKey({ baseURL: "https://api.a.com/v1", modelId: "model-a" });
    const keyB = computeMuseVisionModelKey({ baseURL: "https://api.a.com/v1", modelId: "model-b" });
    expect(keyA).not.toBe(keyB);

    await markMuseVisionUnsupported(repo, "acct_1", keyA, "2026-12-02T00:00:00.000Z");
    expect(
      await isMuseVisionMarkedUnsupported(
        repo,
        "acct_1",
        keyA,
        Date.parse("2026-12-05T00:00:00.000Z"),
      ),
    ).toBe(true);
    // Expired after > 7 days
    expect(
      await isMuseVisionMarkedUnsupported(
        repo,
        "acct_1",
        keyA,
        Date.parse("2026-12-10T01:00:00.000Z"),
      ),
    ).toBe(false);

    // Sidecar cache with keyA: skipped on keyA, invalidated & re-run on keyB, and skipped without model call when visionUnsupported=true
    const saved = await saveMuseAttachment({
      accountId: "acct_1",
      fileName: "poster.png",
      bytes: PNG_MAGIC,
      rootDir,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    await saveMuseImageObservation({
      accountId: "acct_1",
      id: saved.descriptor.id,
      observation: {
        status: "ok",
        modelKey: keyA,
        at: "2026-12-02T00:00:00.000Z",
        kind: "poster",
        summary: "模型A缓存结果",
      },
      rootDir,
    });

    const observeSpy = vi.fn(async () => {
      const m = new Map();
      m.set(saved.descriptor.id, {
        status: "ok" as const,
        modelKey: keyB,
        at: "2026-12-02T01:00:00.000Z",
        kind: "poster" as const,
        summary: "模型B重新识别结果",
      });
      return m;
    });

    const messages = [
      {
        id: "u1",
        role: "user" as const,
        parts: [
          {
            type: "file" as const,
            mediaType: "image/png",
            filename: "poster.png",
            url: saved.descriptor.url,
          },
        ],
      },
    ];

    // Same modelKey -> cache hit, 0 model calls
    await prepareMuseAttachmentContext({
      messages,
      accountId: "acct_1",
      modelKey: keyA,
      visionUnsupported: false,
      observe: observeSpy,
      rootDir,
    });
    expect(observeSpy).toHaveBeenCalledTimes(0);

    // Unsupported cache hit on new modelKey -> 0 model calls, produces status="unsupported" block
    const unsupCtx = await prepareMuseAttachmentContext({
      messages,
      accountId: "acct_1",
      modelKey: keyB,
      visionUnsupported: true,
      observe: observeSpy,
      rootDir,
    });
    expect(observeSpy).toHaveBeenCalledTimes(0);
    const unsupText = (unsupCtx.messages[0]?.parts[0] as { text?: string })?.text ?? "";
    expect(unsupText).toContain('status="unsupported"');
    expect(unsupText).toContain("当前配置的 AI 模型不支持识别图片");

    // Switching to vision-capable modelKey keyB -> invalidates keyA sidecar cache and calls observeSpy!
    const freshCtx = await prepareMuseAttachmentContext({
      messages,
      accountId: "acct_1",
      modelKey: keyB,
      visionUnsupported: false,
      observe: observeSpy,
      rootDir,
    });
    expect(observeSpy).toHaveBeenCalledTimes(1);
    const freshText = (freshCtx.messages[0]?.parts[0] as { text?: string })?.text ?? "";
    expect(freshText).toContain("模型B重新识别结果");
  });
});
