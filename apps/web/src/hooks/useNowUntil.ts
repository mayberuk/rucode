// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Render clocks for React hooks, outside an Effect runtime.
import { useSyncExternalStore } from "react";

const MINUTE_MS = 60_000;

export const minutesLeft = (targetMs: number, nowMs: number) =>
  Math.ceil((targetMs - nowMs) / MINUTE_MS);

/**
 * "Now" counted in whole minutes from `targetMs`, so a label that rounds the time left up reads
 * from the real clock. A shared tick on the wall-clock minute overstates it by up to a minute.
 */
export function useNowUntil(targetMs: number): number {
  const subscribe = (onChange: () => void) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const toNext = (((targetMs - Date.now()) % MINUTE_MS) + MINUTE_MS) % MINUTE_MS;
      timer = setTimeout(
        () => {
          onChange();
          schedule();
        },
        (toNext || MINUTE_MS) + 1,
      );
    };
    if (!Number.isNaN(targetMs)) schedule();
    return () => clearTimeout(timer);
  };
  const read = () => targetMs - minutesLeft(targetMs, Date.now()) * MINUTE_MS;
  return useSyncExternalStore(subscribe, read, read);
}
