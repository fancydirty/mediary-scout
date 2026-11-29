"use client";

import * as React from "react";
import * as SwitchPrimitive from "@radix-ui/react-switch";
import { cn } from "../../lib/cn";

export const Switch = React.forwardRef<
  React.ComponentRef<typeof SwitchPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitive.Root>
>(({ className, ...props }, ref) => (
  <SwitchPrimitive.Root
    ref={ref}
    className={cn(
      "peer inline-flex h-6 w-[42px] shrink-0 cursor-pointer items-center rounded-full border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-3)] transition-[background-color,border-color] duration-200 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-[var(--m2-accent)] data-[state=checked]:bg-[var(--m2-accent)]",
      className,
    )}
    {...props}
  >
    <SwitchPrimitive.Thumb
      className={cn(
        "pointer-events-none block h-[18px] w-[18px] translate-x-[2px] rounded-full bg-[var(--m2-ink)] transition-transform duration-200 data-[state=checked]:translate-x-[20px] data-[state=checked]:bg-[var(--m2-accent-ink)]",
      )}
    />
  </SwitchPrimitive.Root>
));
Switch.displayName = SwitchPrimitive.Root.displayName;
