import type { ThreadListStatus } from "../threadStatus.ts";

export type SidebarThreadStatus = ThreadListStatus | "decision";

/**
 * Whether a row status counts toward the header count and the waiting filter.
 * Limited is shown on its row but never counted: it clears by itself when the plan resets.
 */
export function sidebarStatusCountsAsWaiting(status: SidebarThreadStatus): boolean {
  switch (status) {
    case "approval":
    case "input":
    case "action":
    case "request":
    case "decision":
    case "held":
    case "failed":
      return true;
    default:
      return false;
  }
}
