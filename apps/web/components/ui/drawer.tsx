"use client";

import * as React from "react";
import { Drawer as VaulDrawer } from "vaul";
import { cn } from "../../lib/cn";

export const Drawer = VaulDrawer.Root;
export const DrawerTrigger = VaulDrawer.Trigger;
export const DrawerPortal = VaulDrawer.Portal;
export const DrawerClose = VaulDrawer.Close;
export const DrawerTitle = VaulDrawer.Title;
export const DrawerDescription = VaulDrawer.Description;

export const DrawerOverlay = React.forwardRef<
  React.ComponentRef<typeof VaulDrawer.Overlay>,
  React.ComponentPropsWithoutRef<typeof VaulDrawer.Overlay>
>(({ className, ...props }, ref) => (
  <VaulDrawer.Overlay
    ref={ref}
    className={cn(
      "fixed inset-0 z-[500] bg-[var(--m2-scrim-modal)] backdrop-blur-[4px]",
      className,
    )}
    {...props}
  />
));
DrawerOverlay.displayName = "DrawerOverlay";

export const DrawerContent = React.forwardRef<
  React.ComponentRef<typeof VaulDrawer.Content>,
  React.ComponentPropsWithoutRef<typeof VaulDrawer.Content> & {
    showHandle?: boolean;
  }
>(({ className, children, showHandle = true, ...props }, ref) => (
  <DrawerPortal>
    <DrawerOverlay />
    <VaulDrawer.Content
      ref={ref}
      className={cn(
        "fixed inset-x-0 bottom-0 z-[510] flex max-h-[88dvh] flex-col rounded-t-[24px] border border-b-0 border-[var(--m2-rule)] bg-[var(--m2-paper-1)] text-[var(--m2-ink)] shadow-[var(--m2-shadow-overlay)] focus:outline-none",
        className,
      )}
      {...props}
    >
      {showHandle ? (
        <div className="flex shrink-0 justify-center pt-2.5 pb-1">
          <VaulDrawer.Handle className="!h-1 !w-10 !rounded-full !bg-[var(--m2-rule-strong)]" />
        </div>
      ) : null}
      {children}
    </VaulDrawer.Content>
  </DrawerPortal>
));
DrawerContent.displayName = "DrawerContent";
