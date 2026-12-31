import { msg } from "gt-react";
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { resolveShortcutCommand, type ShortcutEventLike } from "../../keybindings";
import { OPEN_MODAL_DIALOG_SELECTOR } from "../../lib/openModal";
import type { UsageView } from "./usageSearch";

// `usage.limits` keeps its id so keybindings users saved before the Accounts view still work.
export const METRIC_OPTIONS = [
  { value: "accounts", label: msg("Accounts"), command: "usage.limits" },
  { value: "cost", label: msg("Cost"), command: "usage.cost" },
  { value: "tokens", label: msg("Tokens"), command: "usage.tokens" },
] as const satisfies readonly { value: UsageView; label: string; command: KeybindingCommand }[];

export const WINDOW_OPTIONS = [
  { days: 1, label: msg("Past 24h"), command: "usage.period.day" },
  { days: 7, label: msg("7 days"), command: "usage.period.week" },
  { days: 30, label: msg("30 days"), command: "usage.period.month" },
  { days: 90, label: msg("90 days"), command: "usage.period.quarter" },
] as const;

// Popovers are left out: the page's open on hover and leave the page usable.
const OPEN_OVERLAY_SELECTOR = [
  OPEN_MODAL_DIALOG_SELECTOR,
  '[data-slot="menu-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="select-popup"]:is([data-open],[data-ending-style])',
  '[data-context-menu="true"]',
].join(",");

/** Whether an overlay is open above the Usage modal. Focus can be on the body then. */
function isUsageCovered() {
  const usageModal = document.querySelector("[data-app-modal]");
  // Layers of the page behind the modal come before it in the document.
  return Array.from(document.querySelectorAll(OPEN_OVERLAY_SELECTOR)).some(
    (overlay) =>
      usageModal === null ||
      (usageModal.compareDocumentPosition(overlay) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
  );
}

export function resolveUsageShortcut(
  event: ShortcutEventLike & { target: EventTarget | null },
  keybindings: ResolvedKeybindingsConfig,
) {
  const target = event.target;
  if (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      target.isContentEditable ||
      target.closest(
        '[role="dialog"]:not([data-app-modal]), [aria-modal="true"]:not([data-app-modal]), [data-slot$="popup"]:not([data-app-modal])',
      ))
  ) {
    return null;
  }

  const command = resolveShortcutCommand(event, keybindings, {
    context: { usagePageOpen: true },
  });
  return command !== null && isUsageCovered() ? null : command;
}
