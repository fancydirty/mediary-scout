"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import type { FileUIPart } from "ai";
import { AlertCircle, FileText, Loader2, X } from "lucide-react";
import {
  CUE_ATTACHMENT_MAX_BYTES,
  CUE_MAX_IMAGES_PER_TURN,
  CUE_MAX_SUBTITLES_PER_TURN,
  extractLowerExtension,
  isCueImageMediaType,
  isCueSubtitleExt,
  normalizeCueAttachmentUrl,
  sanitizeClientAttachmentFileName,
  type CueAttachmentDescriptor,
  type CueAttachmentKind,
} from "../../lib/cue/attachments-shared";

export interface PendingCueAttachment {
  localId: string;
  status: "uploading" | "ready" | "error";
  kind: CueAttachmentKind;
  filename: string;
  sizeBytes: number;
  previewUrl?: string;
  descriptor?: CueAttachmentDescriptor;
  error?: string;
}
export type PendingMuseAttachment = PendingCueAttachment;

const IMAGE_EXT_SET = new Set(["jpg", "jpeg", "png", "webp"]);

export function classifyCueClientFile(file: {
  name: string;
  type: string;
  size: number;
}):
  | { ok: true; kind: CueAttachmentKind; filename: string }
  | { ok: false; reason: "empty" | "too_large" | "unsupported" } {
  if (file.size <= 0) {
    return { ok: false, reason: "empty" };
  }
  if (file.size > CUE_ATTACHMENT_MAX_BYTES) {
    return { ok: false, reason: "too_large" };
  }
  const cleanName = sanitizeClientAttachmentFileName(file.name);
  const ext = cleanName ? extractLowerExtension(cleanName) : "";
  const mime = (file.type || "").trim().toLowerCase();

  if (ext && isCueSubtitleExt(ext)) {
    return {
      ok: true,
      kind: "subtitle",
      filename: cleanName || `subtitle.${ext}`,
    };
  }

  if (isCueImageMediaType(mime)) {
    const fallbackExt = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
    return {
      ok: true,
      kind: "image",
      filename: cleanName || `image.${fallbackExt}`,
    };
  }

  if ((!mime || mime === "application/octet-stream") && IMAGE_EXT_SET.has(ext)) {
    return {
      ok: true,
      kind: "image",
      filename: cleanName || `image.${ext}`,
    };
  }

  return { ok: false, reason: "unsupported" };
}
export const classifyMuseClientFile = classifyCueClientFile;

export function validateComposerFilesBatch(input: {
  files: readonly File[];
  currentImages: number;
  currentSubtitles: number;
  isDemo: boolean;
}): {
  accepted: Array<{ file: File; kind: CueAttachmentKind; filename: string }>;
  toasts: string[];
} {
  if (input.files.length === 0) {
    return { accepted: [], toasts: [] };
  }
  if (input.isDemo) {
    return { accepted: [], toasts: ["演示站不支持上传附件"] };
  }

  const accepted: Array<{ file: File; kind: CueAttachmentKind; filename: string }> = [];
  const toastSet = new Set<string>();
  let imageCount = input.currentImages;
  let subtitleCount = input.currentSubtitles;

  for (const file of input.files) {
    const check = classifyCueClientFile(file);
    if (!check.ok) {
      if (check.reason === "too_large") {
        toastSet.add("单个文件不能超过 5 MB");
      } else if (check.reason === "empty") {
        toastSet.add("不能上传空文件");
      } else {
        toastSet.add("仅支持 JPG / PNG / WebP 图片和 .srt / .ass / .ssa / .vtt 字幕");
      }
      continue;
    }

    if (check.kind === "image") {
      if (imageCount >= CUE_MAX_IMAGES_PER_TURN) {
        toastSet.add("每次最多 3 张图片");
        continue;
      }
      imageCount += 1;
    } else {
      if (subtitleCount >= CUE_MAX_SUBTITLES_PER_TURN) {
        toastSet.add("每次最多 3 个字幕文件");
        continue;
      }
      subtitleCount += 1;
    }

    accepted.push({
      file,
      kind: check.kind,
      filename: check.filename,
    });
  }

  return { accepted, toasts: [...toastSet] };
}

/** Extract image `File`s from a `ClipboardEvent.clipboardData` payload (returns `[]` for plain text). */
export function extractClipboardImageFiles(
  clipboardData: { files?: ArrayLike<File> | null; items?: ArrayLike<{ kind: string; type: string; getAsFile?: () => File | null }> | null } | null | undefined,
): File[] {
  if (!clipboardData) return [];
  const directFiles = clipboardData.files ? Array.from(clipboardData.files) : [];
  const imageFiles = directFiles.filter((f) => {
    const mime = (f.type || "").toLowerCase();
    if (mime.startsWith("image/")) return true;
    const ext = extractLowerExtension(f.name || "");
    return IMAGE_EXT_SET.has(ext);
  });
  if (imageFiles.length > 0) return imageFiles;

  if (clipboardData.items) {
    const fromItems: File[] = [];
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind === "file" && item.type.toLowerCase().startsWith("image/")) {
        const f = item.getAsFile?.();
        if (f) fromItems.push(f);
      }
    }
    return fromItems;
  }
  return [];
}

export function truncateMiddleFilename(filename: string, maxChars = 22): string {
  if (filename.length <= maxChars) return filename;
  const dot = filename.lastIndexOf(".");
  if (dot > 0 && filename.length - dot <= 7) {
    const extPart = filename.slice(dot);
    const stem = filename.slice(0, dot);
    const budget = Math.max(6, maxChars - extPart.length - 1);
    const head = Math.ceil(budget * 0.6);
    const tail = Math.max(2, budget - head);
    return `${stem.slice(0, head)}…${stem.slice(-tail)}${extPart}`;
  }
  const head = Math.ceil((maxChars - 1) * 0.6);
  const tail = Math.max(3, maxChars - 1 - head);
  return `${filename.slice(0, head)}…${filename.slice(-tail)}`;
}

export interface ComposerAttachmentControllerDeps {
  isDemo: () => boolean;
  onToast: (msg: string) => void;
  onChange?: (items: PendingMuseAttachment[]) => void;
  fetchImpl?: typeof fetch;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
}

export function createComposerAttachmentController(deps: ComposerAttachmentControllerDeps) {
  let items: PendingMuseAttachment[] = [];
  let seq = 0;
  const abortByLocalId = new Map<string, AbortController>();
  const removedLocalIds = new Set<string>();

  const runFetch = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const makeUrl =
    deps.createObjectURL ??
    ((blob: Blob) =>
      typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(blob)
        : "");
  const revokeUrl =
    deps.revokeObjectURL ??
    ((url: string) => {
      if (url && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(url);
      }
    });

  const emit = (next: PendingMuseAttachment[]) => {
    items = next;
    deps.onChange?.(items);
  };

  const getCounts = () => {
    let images = 0;
    let subtitles = 0;
    for (const it of items) {
      if (it.status === "error") continue;
      if (it.kind === "image") images += 1;
      else subtitles += 1;
    }
    return { images, subtitles };
  };

  const uploadSingle = async (localId: string, file: File) => {
    const controller = new AbortController();
    abortByLocalId.set(localId, controller);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await runFetch("/api/cue/attachments", {
        method: "POST",
        body: form,
        signal: controller.signal,
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        attachment?: CueAttachmentDescriptor;
        error?: string;
      };
      if (removedLocalIds.has(localId)) {
        if (json.attachment?.id) {
          void runFetch(`/api/cue/attachments/${encodeURIComponent(json.attachment.id)}`, {
            method: "DELETE",
          }).catch(() => undefined);
        }
        return;
      }
      if (!res.ok || !json.ok || !json.attachment) {
        const errMsg = json.error ?? "上传失败，请移除后重试";
        deps.onToast(errMsg);
        emit(
          items.map((it) =>
            it.localId === localId ? { ...it, status: "error", error: errMsg } : it,
          ),
        );
        return;
      }
      emit(
        items.map((it) =>
          it.localId === localId
            ? {
                ...it,
                status: "ready",
                filename: json.attachment!.filename,
                sizeBytes: json.attachment!.sizeBytes,
                descriptor: json.attachment!,
              }
            : it,
        ),
      );
    } catch (err) {
      if (removedLocalIds.has(localId)) return;
      const isAbort = err instanceof Error && err.name === "AbortError";
      if (isAbort) return;
      const errMsg = "网络中断，上传未完成";
      deps.onToast(errMsg);
      emit(
        items.map((it) =>
          it.localId === localId ? { ...it, status: "error", error: errMsg } : it,
        ),
      );
    } finally {
      abortByLocalId.delete(localId);
    }
  };

  return {
    getItems: () => items,
    addFiles: (files: readonly File[]) => {
      const counts = getCounts();
      const validated = validateComposerFilesBatch({
        files,
        currentImages: counts.images,
        currentSubtitles: counts.subtitles,
        isDemo: deps.isDemo(),
      });
      for (const msg of validated.toasts) {
        deps.onToast(msg);
      }
      if (validated.accepted.length === 0) return;

      const created: PendingMuseAttachment[] = validated.accepted.map((entry) => {
        seq += 1;
        const localId = `pending_att_${seq}`;
        const previewUrl = entry.kind === "image" ? makeUrl(entry.file) || undefined : undefined;
        return {
          localId,
          status: "uploading" as const,
          kind: entry.kind,
          filename: entry.filename,
          sizeBytes: entry.file.size,
          ...(previewUrl ? { previewUrl } : {}),
        };
      });

      emit([...items, ...created]);
      for (let i = 0; i < created.length; i += 1) {
        void uploadSingle(created[i]!.localId, validated.accepted[i]!.file);
      }
    },
    remove: (localId: string) => {
      removedLocalIds.add(localId);
      const target = items.find((it) => it.localId === localId);
      const inFlight = abortByLocalId.get(localId);
      if (inFlight) {
        inFlight.abort();
        abortByLocalId.delete(localId);
      }
      if (target?.previewUrl) {
        revokeUrl(target.previewUrl);
      }
      if (target?.descriptor?.id) {
        void runFetch(`/api/cue/attachments/${encodeURIComponent(target.descriptor.id)}`, {
          method: "DELETE",
        }).catch(() => undefined);
      }
      emit(items.filter((it) => it.localId !== localId));
    },
    takeReadyParts: (): FileUIPart[] => {
      const readyParts: FileUIPart[] = [];
      for (const it of items) {
        if (it.previewUrl) {
          revokeUrl(it.previewUrl);
        }
        if (it.status === "ready" && it.descriptor) {
          readyParts.push({
            type: "file",
            mediaType: it.descriptor.mediaType,
            filename: it.descriptor.filename,
            url: normalizeCueAttachmentUrl(it.descriptor.url),
          });
        } else {
          const inFlight = abortByLocalId.get(it.localId);
          if (inFlight) {
            removedLocalIds.add(it.localId);
            inFlight.abort();
            abortByLocalId.delete(it.localId);
          }
        }
      }
      emit([]);
      return readyParts;
    },
    dispose: () => {
      for (const [localId, ctrl] of abortByLocalId) {
        removedLocalIds.add(localId);
        ctrl.abort();
      }
      abortByLocalId.clear();
      for (const it of items) {
        if (it.previewUrl) {
          revokeUrl(it.previewUrl);
        }
      }
    },
  };
}

export function useCueComposerAttachments(opts: {
  isDemo: boolean;
  onToast: (msg: string) => void;
}): {
  items: PendingCueAttachment[];
  addFiles: (files: readonly File[]) => void;
  remove: (localId: string) => void;
  takeReadyParts: () => FileUIPart[];
  hasUploading: boolean;
  canAddMore: { image: boolean; subtitle: boolean };
} {
  const [items, setItems] = useState<PendingCueAttachment[]>([]);
  const isDemoRef = useRef(opts.isDemo);
  isDemoRef.current = opts.isDemo;
  const onToastRef = useRef(opts.onToast);
  onToastRef.current = opts.onToast;

  const controllerRef = useRef<ReturnType<typeof createComposerAttachmentController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createComposerAttachmentController({
      isDemo: () => isDemoRef.current,
      onToast: (msg) => onToastRef.current(msg),
      onChange: (next) => setItems([...next]),
    });
  }

  useEffect(() => {
    const ctrl = controllerRef.current;
    return () => {
      ctrl?.dispose();
    };
  }, []);

  const addFiles = useCallback((files: readonly File[]) => {
    controllerRef.current?.addFiles(files);
  }, []);

  const remove = useCallback((localId: string) => {
    controllerRef.current?.remove(localId);
  }, []);

  const takeReadyParts = useCallback((): FileUIPart[] => {
    return controllerRef.current ? controllerRef.current.takeReadyParts() : [];
  }, []);

  const { hasUploading, canAddMore } = useMemo(() => {
    let uploading = false;
    let activeImages = 0;
    let activeSubtitles = 0;
    for (const it of items) {
      if (it.status === "uploading") uploading = true;
      if (it.status !== "error") {
        if (it.kind === "image") activeImages += 1;
        else activeSubtitles += 1;
      }
    }
    return {
      hasUploading: uploading,
      canAddMore: {
        image: activeImages < CUE_MAX_IMAGES_PER_TURN,
        subtitle: activeSubtitles < CUE_MAX_SUBTITLES_PER_TURN,
      },
    };
  }, [items]);

  return {
    items,
    addFiles,
    remove,
    takeReadyParts,
    hasUploading,
    canAddMore,
  };
}
export const useMuseComposerAttachments = useCueComposerAttachments;

export function CueAttachmentTray(props: {
  items: PendingCueAttachment[];
  onRemove: (localId: string) => void;
}): JSX.Element | null {
  const { items, onRemove } = props;
  if (items.length === 0) return null;

  return (
    <div
      role="list"
      aria-label="待发送附件"
      className="flex w-full items-center gap-2.5 overflow-x-auto px-1.5 pt-1.5 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {items.map((item) => {
        const isError = item.status === "error";
        const isUploading = item.status === "uploading";

        if (item.kind === "image") {
          const imgSrc = item.previewUrl || (item.descriptor?.url ? normalizeCueAttachmentUrl(item.descriptor.url) : undefined);
          return (
            <div
              key={item.localId}
              role="listitem"
              title={isError ? `${item.error ?? "上传失败"}（请移除后重新添加）` : item.filename}
              className="relative h-11 w-11 shrink-0"
            >
              <div
                className={`relative h-full w-full overflow-hidden rounded-[12px] bg-[var(--m2-paper-3)] ${
                  isError
                    ? "ring-1 ring-[var(--m2-danger)]"
                    : "ring-1 ring-[var(--m2-rule-subtle)]"
                }`}
              >
                {imgSrc ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={imgSrc}
                    alt={item.filename}
                    className="h-full w-full object-cover"
                  />
                ) : null}

                {isUploading ? (
                  <div className="absolute inset-0 flex items-center justify-center bg-[var(--m2-paper)]/65">
                    <Loader2
                      size={14}
                      className="animate-spin text-[var(--m2-accent-text)]"
                      aria-label="上传中"
                    />
                  </div>
                ) : isError ? (
                  <div className="absolute inset-0 flex items-center justify-center bg-[var(--m2-danger-soft)]">
                    <AlertCircle size={14} className="text-[var(--m2-danger)]" aria-hidden="true" />
                  </div>
                ) : null}
              </div>

              <button
                type="button"
                aria-label={`移除附件 ${item.filename}`}
                onClick={() => onRemove(item.localId)}
                className="group absolute -top-1.5 -right-1.5 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full"
              >
                <span className="flex h-4.5 w-4.5 items-center justify-center rounded-full bg-[var(--m2-paper)]/90 text-[var(--m2-ink)] shadow-xs ring-1 ring-[var(--m2-rule-subtle)] transition-colors group-hover:bg-[var(--m2-paper-3)]">
                  <X size={10} aria-hidden="true" />
                </span>
              </button>
            </div>
          );
        }

        const extLabel = (
          item.descriptor?.subtitle?.format ??
          extractLowerExtension(item.filename) ??
          "SUB"
        ).toUpperCase();

        return (
          <div
            key={item.localId}
            role="listitem"
            title={isError ? `${item.error ?? "上传失败"}（请移除后重新添加）` : item.filename}
            className={`relative inline-flex h-11 max-w-[236px] shrink-0 items-center gap-2 rounded-[12px] px-2.5 pr-8 text-xs ${
              isError
                ? "bg-[var(--m2-danger-soft)] text-[var(--m2-danger)] ring-1 ring-[var(--m2-danger)]"
                : "bg-[var(--m2-paper-3)]/85 text-[var(--m2-ink)] ring-1 ring-[var(--m2-rule-subtle)]"
            }`}
          >
            {isUploading ? (
              <Loader2
                size={14}
                className="shrink-0 animate-spin text-[var(--m2-accent-text)]"
                aria-hidden="true"
              />
            ) : isError ? (
              <AlertCircle size={14} className="shrink-0 text-[var(--m2-danger)]" aria-hidden="true" />
            ) : (
              <FileText size={14} className="shrink-0 text-[var(--m2-accent-text)]" aria-hidden="true" />
            )}

            <div className="min-w-0">
              <div className="truncate font-medium leading-tight">
                {truncateMiddleFilename(item.filename, 20)}
              </div>
              <div
                className={`mt-0.5 text-[10px] leading-none ${
                  isError ? "text-[var(--m2-danger)]" : "text-[var(--m2-ink-3)]"
                }`}
              >
                {isError ? "上传失败 · 请移除重试" : isUploading ? `${extLabel} · 上传中…` : extLabel}
              </div>
            </div>

            <button
              type="button"
              aria-label={`移除附件 ${item.filename}`}
              onClick={() => onRemove(item.localId)}
              className="group absolute top-1.5 right-0.5 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full"
            >
              <span className="flex h-4.5 w-4.5 items-center justify-center rounded-full bg-[var(--m2-paper)]/80 text-[var(--m2-ink-2)] transition-colors group-hover:bg-[var(--m2-paper)] group-hover:text-[var(--m2-ink)]">
                <X size={10} aria-hidden="true" />
              </span>
            </button>
          </div>
        );
      })}
    </div>
  );
}
export { CueAttachmentTray as MuseAttachmentTray };
