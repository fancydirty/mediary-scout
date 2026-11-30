"use client";

import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/cn";

export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full font-semibold leading-none border border-transparent cursor-pointer transition-[background-color,border-color,color] duration-150 disabled:cursor-not-allowed",
  {
    variants: {
      variant: {
        primary:
          "bg-[var(--m2-cta-bg)] text-[var(--m2-cta-ink)] hover:bg-[var(--m2-cta-hover)] active:bg-[var(--m2-cta-active)] disabled:opacity-100 disabled:bg-[var(--m2-paper-3)] disabled:text-[var(--m2-ink-2)] disabled:border disabled:border-[var(--m2-rule)] disabled:hover:bg-[var(--m2-paper-3)]",
        secondary:
          "bg-[var(--m2-paper-2)] border-[var(--m2-rule)] text-[var(--m2-ink)] hover:bg-[var(--m2-paper-3)] hover:border-[var(--m2-rule-strong)] active:bg-[var(--m2-paper-active)] disabled:opacity-100 disabled:bg-[var(--m2-paper-1)] disabled:text-[var(--m2-ink-2)] disabled:border-[var(--m2-rule-subtle)] disabled:hover:bg-[var(--m2-paper-1)] disabled:hover:border-[var(--m2-rule-subtle)]",
        heroGhost:
          "bg-[var(--m2-hero-btn-bg)] border-[var(--m2-rule-strong)] text-[var(--m2-ink)] backdrop-blur-md hover:bg-[var(--m2-hero-btn-hover)] active:bg-[var(--m2-paper-3)] disabled:opacity-100 disabled:bg-[var(--m2-paper-2)]/75 disabled:text-[var(--m2-ink-2)] disabled:border-[var(--m2-rule)] disabled:hover:bg-[var(--m2-paper-2)]/75",
        ghost:
          "bg-transparent text-[var(--m2-ink-2)] hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)] active:bg-[var(--m2-ghost-active)] disabled:opacity-70 disabled:text-[var(--m2-ink-2)] disabled:hover:bg-transparent disabled:hover:text-[var(--m2-ink-2)]",
        danger:
          "bg-[var(--m2-danger-soft)] border-[var(--m2-danger)] text-[var(--m2-danger)] hover:bg-[var(--m2-danger)] hover:text-[var(--m2-paper)] disabled:opacity-100 disabled:bg-[var(--m2-paper-2)] disabled:border-[var(--m2-danger)]/45 disabled:text-[var(--m2-danger)] disabled:hover:bg-[var(--m2-paper-2)] disabled:hover:text-[var(--m2-danger)]",
      },
      size: {
        sm: "h-9 px-4 text-xs",
        md: "h-11 px-5 text-[13px]",
        icon: "h-9 w-9 p-0",
      },
    },
    defaultVariants: {
      variant: "primary",
      size: "md",
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, type = "button", ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        ref={ref}
        type={asChild ? undefined : type}
        className={cn(buttonVariants({ variant, size, className }))}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";
