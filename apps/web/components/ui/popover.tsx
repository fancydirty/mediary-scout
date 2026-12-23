"use client";

import * as React from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { cn } from "../../lib/cn";

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverAnchor = PopoverPrimitive.Anchor;

export const PopoverContent = React.forwardRef<
  React.ComponentRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(({ className, align = "end", sideOffset = 8, ...props }, ref) => (
  <PopoverPrimitive.Portal>
    <PopoverPrimitive.Content
      ref={ref}
      align={align}
      sideOffset={sideOffset}
      className={cn(
        "m2-dialog z-[450] w-[min(420px,calc(100vw-24px))] overflow-hidden rounded-[20px] border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-1)] text-[var(--m2-ink)] shadow-[var(--m2-shadow-overlay)] outline-none",
        className,
      )}
      {...props}
    />
  </PopoverPrimitive.Portal>
));
PopoverContent.displayName = PopoverPrimitive.Content.displayName;

/** Radix restores focus asynchronously. When one topbar island opens another
 * surface, the old trigger must not steal focus back and dismiss the new one. */
export function returnTopbarFocus(event: Event) {
  if (document.querySelector('.m2-activity-bell[data-state="open"], .m2-dialog[role="dialog"][data-state="open"]')) {
    event.preventDefault();
  }
}
