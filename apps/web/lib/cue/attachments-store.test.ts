import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MUSE_ATTACHMENT_MAX_BYTES } from "./attachments-shared";
import {
  deleteAllMuseAttachments,
  deleteMuseAttachment,
  getMuseAttachmentDescriptor,
  pruneMuseAttachments,
  readMuseAttachment,
  resolveMuseAttachmentsRootDir,
  saveMuseAttachment,
  saveMuseImageObservation,
} from "./attachments-store";

const PNG_MAGIC = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const JPEG_MAGIC = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
]);
const WEBP_MAGIC = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const GIF_MAGIC = Buffer.from("GIF89a\x01\x00\x01\x00\x80\x00\x00", "binary");

describe("attachments-store", () => {
  let rootDir: string;

  it("distinguishes an empty bucket from an inaccessible attachment store when clearing chats", async () => {
    expect(await deleteAllMuseAttachments({ accountId: "acct_privacy", rootDir })).toBe(0);
    const file = path.join(rootDir, "blocked");
    await writeFile(file, "");
    await expect(deleteAllMuseAttachments({ accountId: "acct_privacy", rootDir: file })).rejects.toMatchObject({ code: "ENOTDIR" });
  });

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), "muse-att-store-"));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("resolves rootDir using 3-tier env fallback matching local-subtitles", () => {
    expect(
      resolveMuseAttachmentsRootDir({ NODE_ENV: "test", MEDIA_TRACK_DATA_DIR: "/data/mediary" }),
    ).toBe(path.resolve("/data/mediary", "muse-attachments"));
    expect(
      resolveMuseAttachmentsRootDir({
        NODE_ENV: "test",
        MEDIA_TRACK_SQLITE_PATH: "/var/db/mediary.sqlite",
      }),
    ).toBe(path.resolve("/var/db", "muse-attachments"));
    expect(resolveMuseAttachmentsRootDir({ NODE_ENV: "test" })).toBe(
      path.resolve(process.cwd(), ".mediary-data", "muse-attachments"),
    );
  });

  it("accepts genuine PNG, JPEG, and WebP magic bytes and stores sanitized filenames", async () => {
    const png = await saveMuseAttachment({
      accountId: "acct_alpha",
      fileName: "../../folder/poster.png",
      bytes: PNG_MAGIC,
      rootDir,
    });
    expect(png.ok).toBe(true);
    if (!png.ok) return;
    expect(png.descriptor.kind).toBe("image");
    expect(png.descriptor.mediaType).toBe("image/png");
    expect(png.descriptor.filename).toBe("poster.png");
    expect(png.descriptor.url).toBe(`/api/cue/attachments/${png.descriptor.id}`);

    const jpg = await saveMuseAttachment({
      accountId: "acct_alpha",
      fileName: "scene.jpeg",
      bytes: JPEG_MAGIC,
      rootDir,
    });
    expect(jpg.ok).toBe(true);
    if (jpg.ok) expect(jpg.descriptor.mediaType).toBe("image/jpeg");

    const webp = await saveMuseAttachment({
      accountId: "acct_alpha",
      fileName: "still.webp",
      bytes: WEBP_MAGIC,
      rootDir,
    });
    expect(webp.ok).toBe(true);
    if (webp.ok) expect(webp.descriptor.mediaType).toBe("image/webp");
  });

  it("rejects SVG, GIF, and HTML disguised as .png with 415", async () => {
    const svg = await saveMuseAttachment({
      accountId: "acct_alpha",
      fileName: "xss.svg",
      bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      rootDir,
    });
    expect(svg).toMatchObject({ ok: false, status: 415 });

    const gif = await saveMuseAttachment({
      accountId: "acct_alpha",
      fileName: "anim.gif",
      bytes: GIF_MAGIC,
      rootDir,
    });
    expect(gif).toMatchObject({ ok: false, status: 415 });

    const fakePng = await saveMuseAttachment({
      accountId: "acct_alpha",
      fileName: "disguised.png",
      bytes: Buffer.from("<!doctype html><html><body>not a png</body></html>", "utf8"),
      rootDir,
    });
    expect(fakePng).toMatchObject({ ok: false, status: 415 });
  });

  it("rejects .srt containing an HTML hijack page with 400 and normalizes GBK subtitles to UTF-8", async () => {
    const htmlSrt = await saveMuseAttachment({
      accountId: "acct_alpha",
      fileName: "Gundam00.S01E01.chs.srt",
      bytes: Buffer.from("<!DOCTYPE html><html><head><title>403 Forbidden</title></head></html>"),
      rootDir,
    });
    expect(htmlSrt).toMatchObject({ ok: false, status: 400 });

    // GBK bytes for "你好世界" (\xc4\xe3\xba\xc3\xca\xc0\xbd\xe7) inside a 2-cue SRT
    const gbkBytes = Buffer.concat([
      Buffer.from("1\r\n00:00:01,000 --> 00:00:03,000\r\n", "ascii"),
      Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7]),
      Buffer.from("\r\n\r\n2\r\n00:00:04,000 --> 00:00:06,500\r\n", "ascii"),
      Buffer.from([0xc4, 0xe3, 0xba, 0xc3]),
      Buffer.from("\r\n", "ascii"),
    ]);

    const savedSub = await saveMuseAttachment({
      accountId: "acct_alpha",
      fileName: "Gundam.00.S01E01.chs.srt",
      bytes: gbkBytes,
      rootDir,
    });
    expect(savedSub.ok).toBe(true);
    if (!savedSub.ok) return;
    expect(savedSub.descriptor.kind).toBe("subtitle");
    expect(savedSub.descriptor.mediaType).toBe("application/x-subrip");
    expect(savedSub.descriptor.subtitle).toEqual({
      format: "srt",
      cueCount: 2,
      languageHint: "简体中文",
    });

    const loaded = await readMuseAttachment({
      accountId: "acct_alpha",
      id: savedSub.descriptor.id,
      rootDir,
    });
    expect(loaded).not.toBeNull();
    expect(loaded!.bytes.toString("utf8")).toContain("你好世界");
  });

  it("rejects empty files with 400 and 5 MiB + 1 payloads with 413", async () => {
    const empty = await saveMuseAttachment({
      accountId: "acct_alpha",
      fileName: "empty.png",
      bytes: new Uint8Array(0),
      rootDir,
    });
    expect(empty).toMatchObject({ ok: false, status: 400 });

    const oversized = new Uint8Array(MUSE_ATTACHMENT_MAX_BYTES + 1);
    oversized.set(PNG_MAGIC, 0);
    const tooLarge = await saveMuseAttachment({
      accountId: "acct_alpha",
      fileName: "huge.png",
      bytes: oversized,
      rootDir,
    });
    expect(tooLarge).toMatchObject({ ok: false, status: 413 });
  });

  it("enforces cross-account isolation and rejects traversal or malformed IDs", async () => {
    const saved = await saveMuseAttachment({
      accountId: "acct_owner",
      fileName: "poster.png",
      bytes: PNG_MAGIC,
      rootDir,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    await saveMuseImageObservation({
      accountId: "acct_owner",
      id: saved.descriptor.id,
      observation: {
        status: "ok",
        modelKey: "mk_1",
        at: "2026-12-02T00:00:00.000Z",
        kind: "poster",
        summary: "高达海报",
      },
      rootDir,
    });

    expect(
      await readMuseAttachment({
        accountId: "acct_other",
        id: saved.descriptor.id,
        rootDir,
      }),
    ).toBeNull();
    expect(
      await getMuseAttachmentDescriptor({
        accountId: "acct_other",
        id: saved.descriptor.id,
        rootDir,
      }),
    ).toBeNull();
    expect(
      await deleteMuseAttachment({
        accountId: "acct_other",
        id: saved.descriptor.id,
        rootDir,
      }),
    ).toBe(false);

    for (const badId of [
      "../matt_0123456789abcdef01234567",
      "matt_0123456789abcdef01234567/../../x",
      "matt_short",
      "matt_0123456789ABCDEF01234567",
      "",
    ]) {
      expect(await readMuseAttachment({ accountId: "acct_owner", id: badId, rootDir })).toBeNull();
      expect(
        await getMuseAttachmentDescriptor({ accountId: "acct_owner", id: badId, rootDir }),
      ).toBeNull();
    }

    const ownerRead = await readMuseAttachment({
      accountId: "acct_owner",
      id: saved.descriptor.id,
      rootDir,
    });
    expect(ownerRead?.observation?.summary).toBe("高达海报");
  });

  it("cleans up the .bin payload when sidecar write fails so no orphaned file remains", async () => {
    await expect(
      saveMuseAttachment({
        accountId: "acct_atomic",
        fileName: "poster.png",
        bytes: PNG_MAGIC,
        rootDir,
        fsHooks: {
          writeSidecarFile: async () => {
            throw new Error("simulated_disk_full_on_sidecar");
          },
        },
      }),
    ).rejects.toThrow("simulated_disk_full_on_sidecar");

    const buckets = await readdir(rootDir);
    for (const b of buckets) {
      const files = await readdir(path.join(rootDir, b));
      expect(files).toEqual([]);
    }
  });

  it("prunes oldest attachments by age, file count, and total byte budget, and clears all on deleteAll", async () => {
    const baseMs = Date.parse("2026-12-02T00:00:00.000Z");
    const ids: string[] = [];
    const payload = Buffer.concat([PNG_MAGIC, Buffer.alloc(1024, 0xaa)]);

    for (let i = 0; i < 4; i += 1) {
      const createdAt = new Date(baseMs + i * 86_400_000).toISOString();
      const res = await saveMuseAttachment({
        accountId: "acct_prune",
        fileName: `img_${i}.png`,
        bytes: payload,
        nowIso: createdAt,
        rootDir,
      });
      expect(res.ok).toBe(true);
      if (res.ok) ids.push(res.descriptor.id);
    }

    // 1) Prune by age: items older than 2.5 days relative to day 3 -> removes ids[0]
    const prunedByAge = await pruneMuseAttachments({
      accountId: "acct_prune",
      maxAgeDays: 2.5,
      nowMs: baseMs + 3 * 86_400_000,
      rootDir,
    });
    expect(prunedByAge).toBe(1);
    expect(await getMuseAttachmentDescriptor({ accountId: "acct_prune", id: ids[0]!, rootDir })).toBeNull();
    expect(await getMuseAttachmentDescriptor({ accountId: "acct_prune", id: ids[1]!, rootDir })).not.toBeNull();

    // 2) Prune by maxFiles: cap to 2 -> removes oldest remaining ids[1]
    const prunedByCount = await pruneMuseAttachments({
      accountId: "acct_prune",
      maxAgeDays: 30,
      maxFiles: 2,
      nowMs: baseMs + 3 * 86_400_000,
      rootDir,
    });
    expect(prunedByCount).toBe(1);
    expect(await getMuseAttachmentDescriptor({ accountId: "acct_prune", id: ids[1]!, rootDir })).toBeNull();

    // 3) Prune by maxTotalBytes: cap to 1500 bytes (each file ~1040 bytes) -> removes ids[2], keeps newest ids[3]
    const prunedByBytes = await pruneMuseAttachments({
      accountId: "acct_prune",
      maxAgeDays: 30,
      maxFiles: 10,
      maxTotalBytes: 1500,
      nowMs: baseMs + 3 * 86_400_000,
      rootDir,
    });
    expect(prunedByBytes).toBe(1);
    expect(await getMuseAttachmentDescriptor({ accountId: "acct_prune", id: ids[2]!, rootDir })).toBeNull();
    expect(await getMuseAttachmentDescriptor({ accountId: "acct_prune", id: ids[3]!, rootDir })).not.toBeNull();

    const cleared = await deleteAllMuseAttachments({ accountId: "acct_prune", rootDir });
    expect(cleared).toBe(1);
    expect(await getMuseAttachmentDescriptor({ accountId: "acct_prune", id: ids[3]!, rootDir })).toBeNull();
  });

  it("accepts historical sidecars with legacy /api/muse/attachments/<id> URLs and normalizes returned descriptor.url to /api/cue/attachments/<id>", async () => {
    const saved = await saveMuseAttachment({
      accountId: "acct_legacy",
      fileName: "old-poster.png",
      bytes: PNG_MAGIC,
      rootDir,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    // Rewrite sidecar JSON on disk to mimic a pre-cutover `/api/muse/attachments/...` record
    const { readFile, writeFile } = await import("node:fs/promises");
    const bucketEntries = await readdir(rootDir);
    const bucketDir = path.join(rootDir, bucketEntries[0]!);
    const jsonPath = path.join(bucketDir, `${saved.descriptor.id}.json`);
    const sidecar = JSON.parse(await readFile(jsonPath, "utf8")) as {
      descriptor: { url: string };
    };
    sidecar.descriptor.url = `/api/muse/attachments/${saved.descriptor.id}`;
    await writeFile(jsonPath, JSON.stringify(sidecar), "utf8");

    const desc = await getMuseAttachmentDescriptor({
      accountId: "acct_legacy",
      id: saved.descriptor.id,
      rootDir,
    });
    expect(desc?.url).toBe(`/api/cue/attachments/${saved.descriptor.id}`);

    const loaded = await readMuseAttachment({
      accountId: "acct_legacy",
      id: saved.descriptor.id,
      rootDir,
    });
    expect(loaded?.descriptor.url).toBe(`/api/cue/attachments/${saved.descriptor.id}`);
  });
});
