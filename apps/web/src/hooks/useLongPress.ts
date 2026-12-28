import { type MouseEvent, type PointerEvent, useEffect, useState } from "react";

import { useStableCallback } from "./useStableCallback";

const HOLD_MS = 500;
const MOVE_LIMIT_PX = 10;

interface Hold {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly fire: () => void;
  readonly stop: () => void;
}

function createLongPress() {
  let hold: Hold | null = null;
  let fired = false;

  const cancel = () => {
    hold?.stop();
    hold = null;
  };
  const swallow = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };

  return {
    cancel,
    begin(event: PointerEvent, onLongPress: () => void) {
      cancel();
      fired = false;
      if (
        (event.pointerType !== "touch" && event.pointerType !== "pen") ||
        !event.isPrimary ||
        event.button !== 0
      )
        return;
      const row = event.currentTarget;
      const doc = row.ownerDocument;
      const onScroll = (scroll: Event) => {
        if ((scroll.target as Node).contains(row)) cancel();
      };
      const fire = () => {
        cancel();
        fired = true;
        onLongPress();
      };
      const timer = setTimeout(fire, HOLD_MS);
      doc.addEventListener("scroll", onScroll, { capture: true, passive: true });
      hold = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        fire,
        stop: () => {
          clearTimeout(timer);
          doc.removeEventListener("scroll", onScroll, { capture: true });
        },
      };
    },
    move(event: PointerEvent) {
      if (hold?.pointerId !== event.pointerId) return;
      if (Math.hypot(event.clientX - hold.x, event.clientY - hold.y) >= MOVE_LIMIT_PX) cancel();
    },
    contextMenu(event: MouseEvent) {
      // The system's own long press can ask for its menu before the timer runs.
      hold?.fire();
      if (fired) swallow(event);
    },
    click(event: MouseEvent) {
      // A keyboard's click has no detail and is never the one a long press leaves behind.
      if (!fired || event.detail === 0) return;
      fired = false;
      swallow(event);
    },
  };
}

/** Handlers that make holding a finger or pen on an element call `onLongPress`. */
export function useLongPress(onLongPress: () => void) {
  const [press] = useState(createLongPress);
  const fire = useStableCallback(onLongPress);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the hold timer when the element goes away
  useEffect(() => press.cancel, [press]);
  return {
    onPointerDown: (event: PointerEvent) => press.begin(event, fire),
    onPointerMove: press.move,
    onPointerUp: press.cancel,
    onPointerCancel: press.cancel,
    onContextMenuCapture: press.contextMenu,
    onClickCapture: press.click,
  };
}
