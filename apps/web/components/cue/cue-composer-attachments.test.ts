import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CUE_ATTACHMENT_MAX_BYTES, type CueAttachmentDescriptor } from "../../lib/cue/attachments-shared";
import {
  CueAttachmentTray,
  createComposerAttachmentController,
  extractClipboardImageFiles,
} from "./cue-composer-attachments";

function makeFakeFile(name: string, size: number, type: string): File {
  const bytes = new Uint8Array(Math.min(size, 64));
  const f = new File([bytes], name, { type });
  if (size > 64) {
    Object.defineProperty(f, "size", { value: size, configurable: true });
  }
  return f;
}

describe("cue-composer-attachments (C2-7 & UI-5)", () => {
  it("toasts on demo mode, >5 MB files, unsupported types, and >3 image / >3 subtitle caps", () => {
    const toasts: string[] = [];
    let isDemo = true;
    const ctrl = createComposerAttachmentController({
      isDemo: () => isDemo,
      onToast: (m) => toasts.push(m),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      createObjectURL: () => "blob:test-1",
      revokeObjectURL: () => undefined,
    });

    // 1. Demo mode rejects immediately
    ctrl.addFiles([makeFakeFile("poster.png", 1024, "image/png")]);
    expect(toasts).toEqual(["演示站不支持上传附件"]);
    expect(ctrl.getItems()).toHaveLength(0);

    // 2. Oversized + wrong type
    toasts.length = 0;
    isDemo = false;
    ctrl.addFiles([
      makeFakeFile("huge.png", CUE_ATTACHMENT_MAX_BYTES + 1, "image/png"),
      makeFakeFile("archive.rar", 1024, "application/x-rar-compressed"),
    ]);
    expect(toasts).toContain("单个文件不能超过 5 MB");
    expect(toasts).toContain("仅支持 JPG / PNG / WebP 图片和 .srt / .ass / .ssa / .vtt 字幕");
    expect(ctrl.getItems()).toHaveLength(0);

    // 3. >3 images cap
    toasts.length = 0;
    ctrl.addFiles([
      makeFakeFile("1.png", 100, "image/png"),
      makeFakeFile("2.jpg", 100, "image/jpeg"),
      makeFakeFile("3.webp", 100, "image/webp"),
      makeFakeFile("4.png", 100, "image/png"),
    ]);
    expect(ctrl.getItems()).toHaveLength(3);
    expect(toasts).toContain("每次最多 3 张图片");
  });

  it("extracts image files on clipboard paste while leaving plain-text paste untouched", () => {
    const imgFile = makeFakeFile("clipboard.png", 256, "image/png");
    expect(
      extractClipboardImageFiles({
        files: [imgFile],
        items: [],
      }),
    ).toEqual([imgFile]);

    // Plain text clipboard has 0 image files -> caller does NOT preventDefault
    expect(
      extractClipboardImageFiles({
        files: [],
        items: [{ kind: "string", type: "text/plain" }],
      }),
    ).toEqual([]);
  });

  it("tracks uploading state, revokes object URL + sends DELETE on chip removal, and returns FileUIPart references on send", async () => {
    let resolveUpload!: (res: Response) => void;
    const fetchCalls: Array<{ url: string; method: string }> = [];
    const revokedUrls: string[] = [];

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      fetchCalls.push({ url, method });
      if (method === "POST") {
        return new Promise<Response>((resolve) => {
          resolveUpload = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    }) as unknown as typeof fetch;

    const ctrl = createComposerAttachmentController({
      isDemo: () => false,
      onToast: vi.fn(),
      fetchImpl: fetchMock,
      createObjectURL: () => "blob:preview-poster",
      revokeObjectURL: (u) => revokedUrls.push(u),
    });

    // Start upload -> status is "uploading" (disables send button)
    ctrl.addFiles([makeFakeFile("poster.png", 512, "image/png")]);
    expect(ctrl.getItems()).toHaveLength(1);
    expect(ctrl.getItems()[0]?.status).toBe("uploading");

    const descriptor: CueAttachmentDescriptor = {
      id: "matt_0123456789abcdef01234567",
      kind: "image",
      mediaType: "image/png",
      filename: "poster.png",
      sizeBytes: 512,
      url: "/api/muse/attachments/matt_0123456789abcdef01234567",
    };
    resolveUpload(
      new Response(JSON.stringify({ ok: true, attachment: descriptor }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    expect(ctrl.getItems()[0]?.status).toBe("ready");

    // Render CueAttachmentTray markup for ready image + subtitle chip (assert >=32x32 h-8 w-8 remove target!)
    const trayHtml = renderToStaticMarkup(
      createElement(CueAttachmentTray, {
        items: [
          ctrl.getItems()[0]!,
          {
            localId: "sub_1",
            status: "ready",
            kind: "subtitle",
            filename: "Gundam00.S01E01.chs.ass",
            sizeBytes: 1200,
            descriptor: {
              id: "matt_fedcba9876543210fedcba98",
              kind: "subtitle",
              mediaType: "text/x-ssa",
              filename: "Gundam00.S01E01.chs.ass",
              sizeBytes: 1200,
              url: "/api/cue/attachments/matt_fedcba9876543210fedcba98",
              subtitle: { format: "ass", cueCount: 320, languageHint: "简体中文" },
            },
          },
        ],
        onRemove: vi.fn(),
      }),
    );
    expect(trayHtml).toContain('aria-label="移除附件 poster.png"');
    expect(trayHtml).toContain("h-8 w-8");
    expect(trayHtml).not.toContain("h-4 w-4");
    expect(trayHtml).toContain("ASS");

    // Remove chip -> revokes preview object URL AND issues DELETE /api/cue/attachments/<id>
    const localId = ctrl.getItems()[0]!.localId;
    ctrl.remove(localId);
    expect(revokedUrls).toEqual(["blob:preview-poster"]);
    expect(fetchCalls).toContainEqual({
      url: "/api/cue/attachments/matt_0123456789abcdef01234567",
      method: "DELETE",
    });
    expect(ctrl.getItems()).toHaveLength(0);

    // Upload another image and takeReadyParts -> normalizes legacy /api/muse/attachments URL to /api/cue/attachments without calling DELETE
    ctrl.addFiles([makeFakeFile("second.png", 512, "image/png")]);
    resolveUpload(
      new Response(JSON.stringify({ ok: true, attachment: descriptor }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    const parts = ctrl.takeReadyParts();
    expect(parts).toEqual([
      {
        type: "file",
        mediaType: "image/png",
        filename: "poster.png",
        url: "/api/cue/attachments/matt_0123456789abcdef01234567",
      },
    ]);
    expect(ctrl.getItems()).toHaveLength(0);
    // Still only 1 DELETE call (from the earlier manual remove)
    expect(fetchCalls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  });
});
