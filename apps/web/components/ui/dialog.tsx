"use client";

import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { cn } from "../../lib/cn";

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogPortal = DialogPrimitive.Portal;
export const DialogClose = DialogPrimitive.Close;
export const DialogTitle = DialogPrimitive.Title;
export const DialogDescription = DialogPrimitive.Description;

export const DialogOverlay = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      "fixed inset-0 z-[500] bg-[var(--m2-scrim-modal)] backdrop-blur-[4px] transition-opacity duration-200",
      className,
    )}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

export const DialogContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    overlayClassName?: string;
    position?: "center" | "top";
    size?: "default" | "theater";
  }
>(({ className, children, overlayClassName, position = "center", size = "default", ...props }, ref) => (
  <DialogPortal>
    <DialogOverlay className={overlayClassName} />
    <DialogPrimitive.Content
      ref={ref}
      className={cn(
        "m2-dialog fixed left-1/2 z-[510] -translate-x-1/2 overflow-hidden border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] text-[var(--m2-ink)] shadow-[var(--m2-shadow-overlay)] focus:outline-none",
        size === "theater"
          ? "w-[min(1080px,calc(100vw-32px))]"
          : "w-[min(720px,calc(100vw-24px))]",
        position === "top"
          ? "top-[72px] rounded-[20px] max-h-[calc(100dvh-104px)]"
          : size === "theater"
            ? "top-1/2 -translate-y-1/2 rounded-[24px] max-h-[min(88dvh,920px)] max-md:top-auto max-md:bottom-0 max-md:translate-y-0 max-md:w-full max-md:rounded-b-none max-md:rounded-t-[24px] max-md:max-h-[92dvh]"
            : "top-1/2 -translate-y-1/2 rounded-[24px] max-h-[min(86dvh,820px)] max-md:top-auto max-md:bottom-0 max-md:translate-y-0 max-md:w-full max-md:rounded-b-none max-md:rounded-t-[24px] max-md:max-h-[90dvh]",
        className,
      )}
      {...props}
    >
      {children}
    </DialogPrimitive.Content>
  </DialogPortal>
));
DialogContent.displayName = DialogPrimitive.Content.displayName;
