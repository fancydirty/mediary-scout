"use client";

import type { JSX } from "react";
import { Streamdown, type Components } from "streamdown";
import { cn } from "../../lib/cn";

const WORKSPACE_MEMORY_LINK_RE = /^(?:\.\/)?(memories\/[a-z0-9][a-z0-9-]{1,47}\.md)$/;
const SUPPRESSED_IMAGE_COMPONENTS: Components = {
  img: () => null,
};

function buildMarkdownComponents(onOpenWorkspacePath?: (path: string) => void): Components {
  if (!onOpenWorkspacePath) return SUPPRESSED_IMAGE_COMPONENTS;
  return {
    img: () => null,
    a: ({ href, children: linkChildren }) => {
      const m = typeof href === "string" ? WORKSPACE_MEMORY_LINK_RE.exec(href.trim()) : null;
      if (m?.[1]) {
        const targetPath = m[1];
        return (
          <button
            type="button"
            onClick={() => onOpenWorkspacePath(targetPath)}
            className="cursor-pointer font-medium text-[var(--m2-accent-text)] underline underline-offset-2 hover:opacity-85"
          >
            {linkChildren}
          </button>
        );
      }
      return (
        <a href={href} target="_blank" rel="noreferrer noopener">
          {linkChildren}
        </a>
      );
    },
  };
}

const DOCUMENT_TYPOGRAPHY_CLASS = [
  "max-w-[68ch] text-[15px] leading-[1.7] text-[var(--m2-ink)]",
  "[&_h1]:mt-6 [&_h1]:mb-2.5 [&_h1]:text-[19px] [&_h1]:leading-[1.35] [&_h1]:font-semibold [&_h1]:tracking-[-0.015em] [&_h1]:text-[var(--m2-ink)] [&_h1:first-child]:mt-0",
  "[&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:text-[16px] [&_h2]:leading-[1.4] [&_h2]:font-semibold [&_h2]:tracking-[-0.01em] [&_h2]:text-[var(--m2-ink)] [&_h2:first-child]:mt-0",
  "[&_h3]:mt-4 [&_h3]:mb-1.5 [&_h3]:text-[14px] [&_h3]:leading-[1.45] [&_h3]:font-semibold [&_h3]:text-[var(--m2-ink)] [&_h3:first-child]:mt-0",
  "[&_p]:my-2.5 [&_p]:leading-[1.7] [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
  "[&_ul]:my-2.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2.5 [&_ol]:list-decimal [&_ol]:pl-5",
  "[&_li]:my-1 [&_li]:leading-[1.7] [&_li::marker]:text-[var(--m2-ink-3)]",
  "[&_strong]:font-semibold [&_strong]:text-[var(--m2-ink)]",
  "[&_blockquote]:my-3 [&_blockquote]:border-l-2 [&_blockquote]:border-[var(--m2-rule)] [&_blockquote]:pl-3.5 [&_blockquote]:text-[var(--m2-ink-2)]",
  "[&_code]:rounded-[6px] [&_code]:bg-[var(--m2-paper-2)] [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:text-[13px] [&_code]:text-[var(--m2-ink)]",
  "[&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-[12px] [&_pre]:border [&_pre]:border-[var(--m2-rule-subtle)] [&_pre]:bg-[var(--m2-paper-2)] [&_pre]:p-3.5 [&_pre_code]:bg-transparent [&_pre_code]:p-0",
  "[&_hr]:my-5 [&_hr]:border-0 [&_hr]:border-t [&_hr]:border-[var(--m2-rule-subtle)]",
  "[&_a]:text-[var(--m2-accent-text)] [&_a]:underline [&_a]:underline-offset-2",
].join(" ");

export function CueMarkdown(props: {
  children: string;
  /** document = 档案正文排版；本批只实现 document。 */
  variant?: "document";
  className?: string;
  onOpenWorkspacePath?: ((path: string) => void) | undefined;
}): JSX.Element {
  const { children, variant = "document", className, onOpenWorkspacePath } = props;
  return (
    <Streamdown
      mode="static"
      skipHtml
      components={buildMarkdownComponents(onOpenWorkspacePath)}
      className={cn(variant === "document" ? DOCUMENT_TYPOGRAPHY_CLASS : undefined, className)}
    >
      {children}
    </Streamdown>
  );
}

export { CueMarkdown as MuseMarkdown };
