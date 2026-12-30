/** 4 of 261 past drivers went this quiet in a healthy run; 4 of 5 that stalled were quiet 111 minutes or more. */
export const DRIVER_SILENT_AFTER_MS = 35 * 60_000;

/**
 * A driver's last sign of life: the later of what its coordinator heard and its chat's last change.
 * Null when the coordinator has never heard it, which says nothing either way.
 */
export function driverHeardAt(lastHeardAt: string | null, updatedAt: string | null): string | null {
  if (lastHeardAt === null) return null;
  return updatedAt !== null && Date.parse(updatedAt) > Date.parse(lastHeardAt)
    ? updatedAt
    : lastHeardAt;
}
