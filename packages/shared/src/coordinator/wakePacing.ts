// oxlint-disable effecttsgo/global-date -- The flush time is returned as a Date, the type the coordinator contract gives its callers.
import type { CacheWindow } from "@t3tools/contracts/coordinator";

const MARGIN_SECONDS = { 3600: 60, 300: 30 } as const;

/** A batch goes out one margin before the prompt cache lapses; an urgent item flushes it at once. */
export function nextFlushAt(input: {
  readonly pending: number;
  readonly urgent: boolean;
  readonly window: CacheWindow;
  readonly now: Date;
}): Date | null {
  const { pending, urgent, window, now } = input;
  if (pending <= 0) return null;
  if (urgent || window.lapsesAt === null) return new Date(now.getTime());
  const lapsesAt = Date.parse(window.lapsesAt);
  if (!Number.isFinite(lapsesAt)) return new Date(now.getTime());
  const flushAt = lapsesAt - MARGIN_SECONDS[window.windowSeconds] * 1000;
  return new Date(Math.max(flushAt, now.getTime()));
}
