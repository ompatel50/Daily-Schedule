"use client";

import * as React from "react";

import { cn } from "@/lib/utils";

export interface SwipeAction {
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  /** Tailwind classes for the revealed background. */
  className: string;
  onTrigger: () => void;
}

const TRIGGER_PX = 96;
const MAX_PX = 140;

/**
 * iOS-style swipe actions on a row: drag left for `trailing`, right for
 * `leading`, release past the threshold to run it. Swiping is only a faster
 * way in — every action must also be reachable as a visible button in the
 * row (screen readers, keyboards and mice never swipe). Vertical scrolling
 * wins: the row only moves once the gesture is clearly horizontal.
 */
export function SwipeRow({
  leading,
  trailing,
  children,
  className,
  disabled,
}: {
  leading?: SwipeAction;
  trailing?: SwipeAction;
  children: React.ReactNode;
  className?: string;
  disabled?: boolean;
}) {
  const [offset, setOffset] = React.useState(0);
  const [dragging, setDragging] = React.useState(false);
  const start = React.useRef<{ x: number; y: number; id: number; locked: "x" | "y" | null } | null>(null);
  // A drag that moved the row must not also click whatever is under the finger.
  const moved = React.useRef(false);

  const clamp = (value: number) => {
    if (value > 0 && !leading) return 0;
    if (value < 0 && !trailing) return 0;
    return Math.max(-MAX_PX, Math.min(MAX_PX, value));
  };

  const onPointerDown = (event: React.PointerEvent) => {
    if (disabled || event.pointerType === "mouse") return;
    start.current = { x: event.clientX, y: event.clientY, id: event.pointerId, locked: null };
    moved.current = false;
  };

  const onPointerMove = (event: React.PointerEvent) => {
    const origin = start.current;
    if (!origin || origin.id !== event.pointerId) return;
    const dx = event.clientX - origin.x;
    const dy = event.clientY - origin.y;
    if (!origin.locked) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      origin.locked = Math.abs(dx) > Math.abs(dy) * 1.2 ? "x" : "y";
      if (origin.locked === "x") {
        (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
        setDragging(true);
      }
    }
    if (origin.locked !== "x") return;
    moved.current = true;
    setOffset(clamp(dx));
  };

  const finish = () => {
    const origin = start.current;
    start.current = null;
    setDragging(false);
    if (!origin || origin.locked !== "x") return;
    const action = offset >= TRIGGER_PX ? leading : offset <= -TRIGGER_PX ? trailing : undefined;
    setOffset(0);
    if (action) {
      if (typeof navigator !== "undefined" && "vibrate" in navigator) navigator.vibrate?.(8);
      action.onTrigger();
    }
  };

  const shown = offset > 0 ? leading : offset < 0 ? trailing : undefined;
  const armed = Math.abs(offset) >= TRIGGER_PX;
  const Icon = shown?.icon;

  return (
    <div className={cn("relative overflow-hidden rounded-lg", className)}>
      {shown && (
        <div
          aria-hidden
          className={cn(
            "absolute inset-0 flex items-center px-4 text-sm font-medium text-white",
            offset > 0 ? "justify-start" : "justify-end",
            shown.className,
            !armed && "opacity-80",
          )}
        >
          <span className={cn("flex items-center gap-1.5 transition-transform", armed && "scale-110")}>
            {Icon && <Icon className="h-4 w-4" />}
            {shown.label}
          </span>
        </div>
      )}
      <div
        className={cn("relative bg-card touch-pan-y", !dragging && "transition-transform duration-200 ease-out")}
        style={{ transform: offset ? `translate3d(${offset}px,0,0)` : undefined }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finish}
        onPointerCancel={finish}
        onClickCapture={(event) => {
          if (moved.current) {
            event.preventDefault();
            event.stopPropagation();
            moved.current = false;
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}
