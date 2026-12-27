import { fitFleetLayout, type FleetViewTransform } from "@t3tools/client-runtime/environments-map";
import type { UsageAccountReading } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** Card sizes and gaps in scene pixels, matched to the Environments map's node cards. */
export const CANVAS = {
  machineWidth: 176,
  poolX: 360,
  poolGap: 24,
  machineGap: 14,
} as const;

/** Below this the cards' 11px text stops being legible, so a large fleet pans instead. */
const FIT_MIN_SCALE = 0.75;

interface CanvasRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The Environments map's fit, centred on the cards, never below 0.75. */
export function fitCanvasView(
  bounds: CanvasRect,
  viewport: { readonly width: number; readonly height: number },
): FleetViewTransform {
  const fitted = fitFleetLayout(bounds, viewport);
  const scale = Math.max(FIT_MIN_SCALE, fitted.scale);
  return {
    scale,
    x: (viewport.width - bounds.width * scale) / 2 - bounds.x * scale,
    y: (viewport.height - bounds.height * scale) / 2 - bounds.y * scale,
  };
}

export function canvasCurve(x1: number, y1: number, x2: number, y2: number): string {
  const direction = x2 >= x1 ? 1 : -1;
  const reach = Math.max(40, Math.abs(x2 - x1) / 2) * direction;
  return `M${x1} ${y1}C${x1 + reach} ${y1} ${x2 - reach} ${y2} ${x2} ${y2}`;
}

/** The 5-hour window as an account's meter shows it; a reading from before its reset is full. */
export function fiveHourMeter(reading: UsageAccountReading | null, now: DateTime.Utc) {
  const window = reading?.windows.find((entry) => entry.kind === "session");
  if (window === undefined) return null;
  const reset =
    window.resetsAt !== null &&
    DateTime.toEpochMillis(window.resetsAt) <= DateTime.toEpochMillis(now);
  return {
    leftPercent: reset ? 100 : Math.round(Math.max(0, Math.min(100, 100 - window.usedPercent))),
  };
}
