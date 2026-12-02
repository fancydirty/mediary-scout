"use client";

import { useState, type JSX } from "react";
import type { UIMessage } from "ai";
import { FileText, ImageOff, X } from "lucide-react";
import {
  CUE_ATTACHMENT_URL_RE,
  extractLowerExtension,
  isCueImageMediaType,
  normalizeCueAttachmentUrl,
} from "../../lib/cue/attachments-shared";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { truncateMiddleFilename } from "./cue-composer-attachments";

export interface VerifiedMessageAttachmentPart {
  url: string;
  filename: string;
  mediaType: string;
  kind: "image" | "subtitle";
  formatLabel: string;
}

export function collectVerifiedMessageAttachments(
  parts: readonly UIMessage["parts"][number][],
): {
  images: VerifiedMessageAttachmentPart[];
  subtitles: VerifiedMessageAttachmentPart[];
} {
  const images: VerifiedMessageAttachmentPart[] = [];
  const subtitles: VerifiedMessageAttachmentPart[] = [];

  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const rec = part as {
      type?: unknown;
      url?: unknown;
      filename?: unknown;
      mediaType?: unknown;
    };
    if (rec.type !== "file") continue;
    if (typeof rec.url !== "string" || !CUE_ATTACHMENT_URL_RE.test(rec.url.trim())) {
      continue;
    }

    const url = normalizeCueAttachmentUrl(rec.url.trim());
    const filename =
      typeof rec.filename === "string" && rec.filename.trim() ? rec.filename.trim() : "附件";
    const mediaType =
      typeof rec.mediaType === "string" ? rec.mediaType.trim().toLowerCase() : "";

    if (isCueImageMediaType(mediaType) || mediaType.startsWith("image/")) {
      images.push({
        url,
        filename,
        mediaType,
        kind: "image",
        formatLabel: "IMG",
      });
    } else {
      const ext = extractLowerExtension(filename);
      subtitles.push({
        url,
        filename,
        mediaType,
        kind: "subtitle",
        formatLabel: (ext || "SUB").toUpperCase(),
      });
    }
  }

  return { images: images.slice(0, 3), subtitles: subtitles.slice(0, 3) };
}

export function CueMessageAttachments(props: {
  parts: readonly UIMessage["parts"][number][];
}): JSX.Element | null {
  const { images, subtitles } = collectVerifiedMessageAttachments(props.parts);
  const [failedUrls, setFailedUrls] = useState<Record<string, boolean>>({});
  const [lightboxImage, setLightboxImage] = useState<VerifiedMessageAttachmentPart | null>(null);

  if (images.length === 0 && subtitles.length === 0) {
    return null;
  }

  const gridColsClass =
    images.length === 1
      ? "grid-cols-1"
      : images.length === 2
        ? "grid-cols-2"
        : "grid-cols-3";

  return (
    <div className="flex max-w-full flex-col items-end gap-1.5">
      {images.length > 0 ? (
        <div className={`grid gap-1.5 ${gridColsClass}`}>
          {images.map((img) => {
            const expired = Boolean(failedUrls[img.url]);
            if (expired) {
              return (
                <div
                  key={img.url}
                  className="flex h-[112px] w-[148px] flex-col items-center justify-center gap-1.5 rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3 text-xs text-[var(--m2-ink-3)]"
                >
                  <ImageOff size={16} aria-hidden="true" />
                  <span>图片已过期</span>
                </div>
              );
            }
            return (
              <button
                key={img.url}
                type="button"
                aria-label={`查看图片 ${img.filename}`}
                onClick={() => setLightboxImage(img)}
                className="group relative overflow-hidden rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] focus-visible:ring-2 focus-visible:ring-[var(--m2-focus)]"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={img.url}
                  alt={img.filename}
                  loading="lazy"
                  onError={() =>
                    setFailedUrls((prev) => ({
                      ...prev,
                      [img.url]: true,
                    }))
                  }
                  className="max-h-[220px] w-full object-cover transition-transform duration-150 group-hover:scale-[1.02]"
                />
              </button>
            );
          })}
        </div>
      ) : null}

      {subtitles.length > 0 ? (
        <div className="flex flex-wrap justify-end gap-1.5">
          {subtitles.map((sub) => (
            <div
              key={sub.url}
              title={sub.filename}
              className="inline-flex h-10 max-w-[240px] items-center gap-2 rounded-[12px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3 text-xs text-[var(--m2-ink)]"
            >
              <FileText
                size={14}
                className="shrink-0 text-[var(--m2-accent-text)]"
                aria-hidden="true"
              />
              <span className="truncate font-medium">
                {truncateMiddleFilename(sub.filename, 22)}
              </span>
              <span className="shrink-0 rounded-full bg-[var(--m2-paper-3)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--m2-ink-3)]">
                {sub.formatLabel}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      <Dialog
        open={Boolean(lightboxImage)}
        onOpenChange={(next) => (!next ? setLightboxImage(null) : undefined)}
      >
        {lightboxImage ? (
          <DialogContent className="flex max-h-[90dvh] w-[min(860px,calc(100vw-24px))] flex-col p-0">
            <div className="flex items-center justify-between gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-3.5">
              <DialogTitle className="truncate text-sm font-semibold text-[var(--m2-ink)]">
                {lightboxImage.filename}
              </DialogTitle>
              <DialogDescription className="sr-only">查看已发送的原图附件</DialogDescription>
              <button
                type="button"
                aria-label="关闭大图预览"
                onClick={() => setLightboxImage(null)}
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
              >
                <X size={15} />
              </button>
            </div>
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-[var(--m2-paper)] p-4">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={lightboxImage.url}
                alt={lightboxImage.filename}
                className="max-h-[76dvh] max-w-full rounded-[12px] object-contain"
              />
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
    </div>
  );
}

export { CueMessageAttachments as MuseMessageAttachments };
