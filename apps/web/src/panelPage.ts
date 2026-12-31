import { PENDING_PANEL_PATH } from "@t3tools/contracts/pendingRequestInbox";

/** The desk panel's page. It answers pending requests with its own bearer token and no T3 session. */
export function isPanelPage(): boolean {
  return window.location.pathname === PENDING_PANEL_PATH;
}
