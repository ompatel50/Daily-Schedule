"use client";

import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * One dialog primitive, two postures:
 *
 * * **Phones (< 640px): a bottom sheet.** Anchored to the bottom edge, never
 *   taller than the screen below the status bar, lifted above the on-screen
 *   keyboard (`--keyboard-inset`, written by <ViewportSync>), with a drag
 *   handle: swipe it down to dismiss. The body scrolls inside the sheet —
 *   `overscroll-behavior: contain` stops the scroll bleeding into the page,
 *   and Radix's scroll lock keeps the page itself still. A `DialogFooter`
 *   becomes a sticky action bar pinned to the sheet's bottom edge.
 * * **Larger screens: the centred dialog** it always was.
 *
 * Call sites therefore never set their own max-height or overflow — that is
 * exactly what produced double scrollbars and dialogs taller than the phone.
 */

const Dialog = DialogPrimitive.Root;
const DialogTrigger = DialogPrimitive.Trigger;
const DialogPortal = DialogPrimitive.Portal;
const DialogClose = DialogPrimitive.Close;

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      "fixed inset-0 z-50 bg-black/50 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
      className,
    )}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

/** Past this many pixels (or a quick flick) a downward drag closes the sheet. */
const DISMISS_DISTANCE = 96;
const DISMISS_VELOCITY = 0.6; // px per ms

/**
 * Swipe-down-to-dismiss for the phone sheet. The gesture starts on the drag
 * handle, or anywhere in the top strip while the body is scrolled to the
 * top — never mid-scroll, so reading a long form never closes it.
 */
function useSwipeToDismiss(
  contentRef: React.RefObject<HTMLDivElement | null>,
  closeRef: React.RefObject<HTMLButtonElement | null>,
) {
  const drag = React.useRef<{ startY: number; startTime: number; id: number; last: number } | null>(null);

  const onPointerDown = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const content = contentRef.current;
      if (!content || event.pointerType === "mouse") return;
      if (!window.matchMedia("(max-width: 639.98px)").matches) return;
      const target = event.target as HTMLElement;
      const onHandle = Boolean(target.closest("[data-sheet-handle]"));
      const rect = content.getBoundingClientRect();
      const inTopStrip = event.clientY - rect.top < 56 && content.scrollTop <= 0;
      if (!onHandle && !inTopStrip) return;
      if (!onHandle && target.closest("input, textarea, select, button, a, [role='slider']")) return;
      drag.current = { startY: event.clientY, startTime: performance.now(), id: event.pointerId, last: 0 };
    },
    [contentRef],
  );

  const onPointerMove = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const state = drag.current;
      const content = contentRef.current;
      if (!state || !content || event.pointerId !== state.id) return;
      const delta = Math.max(0, event.clientY - state.startY);
      state.last = delta;
      content.style.transition = "none";
      content.style.transform = `translateY(${delta}px)`;
    },
    [contentRef],
  );

  const finish = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const state = drag.current;
      const content = contentRef.current;
      if (!state || !content || event.pointerId !== state.id) return;
      drag.current = null;
      const elapsed = Math.max(1, performance.now() - state.startTime);
      const dismiss = state.last > DISMISS_DISTANCE || (state.last > 24 && state.last / elapsed > DISMISS_VELOCITY);
      content.style.transition = "";
      content.style.transform = "";
      if (dismiss) closeRef.current?.click();
    },
    [contentRef, closeRef],
  );

  return { onPointerDown, onPointerMove, onPointerUp: finish, onPointerCancel: finish };
}

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & { hideClose?: boolean }
>(({ className, children, hideClose, onPointerDown, onPointerMove, onPointerUp, onPointerCancel, ...props }, ref) => {
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const closeRef = React.useRef<HTMLButtonElement | null>(null);
  const swipe = useSwipeToDismiss(contentRef, closeRef);

  const setRefs = React.useCallback(
    (node: HTMLDivElement | null) => {
      contentRef.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) (ref as React.MutableRefObject<HTMLDivElement | null>).current = node;
    },
    [ref],
  );

  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        ref={setRefs}
        data-dialog-content
        onPointerDown={(event) => {
          onPointerDown?.(event);
          swipe.onPointerDown(event);
        }}
        onPointerMove={(event) => {
          onPointerMove?.(event);
          swipe.onPointerMove(event);
        }}
        onPointerUp={(event) => {
          onPointerUp?.(event);
          swipe.onPointerUp(event);
        }}
        onPointerCancel={(event) => {
          onPointerCancel?.(event);
          swipe.onPointerCancel(event);
        }}
        className={cn(
          // Shared
          "fixed z-50 grid w-full gap-4 overflow-y-auto overscroll-contain border bg-background shadow-lg duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
          // Phone: bottom sheet above the keyboard, under the status bar.
          "inset-x-0 bottom-[var(--keyboard-inset)] max-h-[calc(100dvh-var(--keyboard-inset)-env(safe-area-inset-top,0px)-0.75rem)] rounded-t-2xl px-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] pt-1 data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom",
          // sm+: the centred dialog.
          "sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:max-h-[calc(100dvh-2rem)] sm:max-w-lg sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl sm:p-6 sm:data-[state=closed]:slide-out-to-bottom-0 sm:data-[state=open]:slide-in-from-bottom-0 sm:data-[state=closed]:zoom-out-95 sm:data-[state=open]:zoom-in-95",
          className,
        )}
        {...props}
      >
        {/* Drag handle (phones). Decorative for AT: Escape, the close button
            and the overlay are the accessible ways out. */}
        <div data-sheet-handle aria-hidden className="-mx-4 flex touch-none justify-center pb-1 pt-1.5 sm:hidden">
          <span className="h-1.5 w-10 rounded-full bg-muted-foreground/30" />
        </div>
        {children}
        {/* The swipe gesture closes through this, so every close path goes
            through Radix (focus return, onOpenChange) the same way. */}
        <DialogPrimitive.Close ref={closeRef} className="hidden" tabIndex={-1} aria-hidden />
        {!hideClose && (
          <DialogPrimitive.Close className="touch-target absolute right-3 top-3 rounded-md p-1.5 opacity-60 transition-opacity hover:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:right-4 sm:top-4 sm:p-0">
            <X className="h-5 w-5 sm:h-4 sm:w-4" />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
});
DialogContent.displayName = DialogPrimitive.Content.displayName;

const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("flex flex-col space-y-1.5 pr-8 text-left", className)} {...props} />
);
DialogHeader.displayName = "DialogHeader";

/**
 * The action row. On phones it is a sticky bar pinned to the bottom of the
 * sheet (with the home-indicator inset), so Save stays reachable — and above
 * the keyboard — however long the form is. The primary action renders first
 * in source order on phones is the LAST child (flex-col-reverse puts it on
 * top), keeping a gap from destructive/cancel actions below it.
 */
const DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    data-dialog-footer
    className={cn(
      "sticky bottom-[calc(-1rem-env(safe-area-inset-bottom,0px))] z-10 -mx-4 -mb-[calc(1rem+env(safe-area-inset-bottom,0px))] flex flex-col-reverse gap-2.5 border-t bg-background/95 px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] pt-3 backdrop-blur",
      "sm:static sm:mx-0 sm:mb-0 sm:flex-row sm:justify-end sm:gap-2 sm:border-0 sm:bg-transparent sm:p-0 sm:backdrop-blur-none",
      className,
    )}
    {...props}
  />
);
DialogFooter.displayName = "DialogFooter";

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn("text-lg font-semibold leading-tight tracking-tight", className)}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-sm text-muted-foreground", className)}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogTrigger,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
};
