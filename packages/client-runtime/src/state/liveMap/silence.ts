import { resolveThreadListStatus } from "../threadStatus.ts";

/** 4 of 261 past drivers went this quiet in a healthy run; 4 of 5 that stalled were quiet 111 minutes or more. */
export const DRIVER_SILENT_AFTER_MS = 35 * 60_000;

/**
 * A working driver's last sign of life: the later of what its coordinator heard and its chat's last
 * change. Null when its quiet says nothing: never heard, or no turn of its own is running.
 */
export function driverHeardAt(
  lastHeardAt: string | null,
  chat:
    | (Parameters<typeof resolveThreadListStatus>[0] & { readonly updatedAt: string | null })
    | null,
): string | null {
  // A helper on another machine keeps the chat Working and, rightly, quiet.
  if (lastHeardAt === null || chat === null || chat.remoteWorking === true) return null;
  if (resolveThreadListStatus(chat) !== "working") return null;
  return chat.updatedAt !== null && Date.parse(chat.updatedAt) > Date.parse(lastHeardAt)
    ? chat.updatedAt
    : lastHeardAt;
}
