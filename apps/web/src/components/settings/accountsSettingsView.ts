import { useAtom } from "@effect/atom-react";
import { connectionErrorText } from "@t3tools/client-runtime/connection";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";
import type { KeyboardEvent } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useEnvironments, usePrimaryEnvironment } from "../../state/environments";

/** Shared by the Settings header and the Accounts page; it resets once neither is mounted. */
export const switchingRulesOpenAtom = Atom.make(false);

export const ACCOUNTS_PATH = "/settings/accounts";

const AccountsView = Schema.Literals(["canvas", "list"]);
export type AccountsView = typeof AccountsView.Type;
export const ACCOUNTS_VIEW_STORAGE_KEY = "rucode.accounts.view";

/** Canvas or List, remembered on this device. A narrow window always lists. */
export function useAccountsView() {
  const [stored, setView] = useLocalStorage<AccountsView, AccountsView>(
    ACCOUNTS_VIEW_STORAGE_KEY,
    "canvas",
    AccountsView,
  );
  const narrow = useMediaQuery("max-md");
  return { view: narrow ? ("list" as const) : stored, narrow, setView };
}

// Read only on the Accounts page, so leaving it drops the last reader and the page opens normal again.
const accountsExpandedAtom = Atom.make(false);
const NEVER_EXPANDED = Atom.make(false);

/**
 * Whether Accounts fills the window with the Settings nav hidden. Escape returns to the normal
 * size before it can close Settings.
 */
export function useAccountsExpanded(pathname: string) {
  const onAccounts = pathname === ACCOUNTS_PATH;
  const [expanded, setExpanded] = useAtom(onAccounts ? accountsExpandedAtom : NEVER_EXPANDED);
  // The Expand control is on the canvas only, so a list has no way back out of it.
  const { view } = useAccountsView();
  const shown = onAccounts && expanded && view === "canvas";
  return {
    expanded: shown,
    setExpanded,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      // Popups portal outside this element and handle their own Escape first.
      if (!shown || event.key !== "Escape" || !(event.target instanceof Node)) return;
      if (!event.currentTarget.contains(event.target)) return;
      event.preventDefault();
      // The modal closes on a document Escape listener.
      event.stopPropagation();
      setExpanded(false);
    },
  };
}

/**
 * The Switching rules as one machine reports them: the primary, or in the hosted app (which has
 * none) a connected machine. `settings` is null until that machine has sent its settings.
 */
export function useSwitchingRulesSource() {
  const resolve = useMessages();
  const primary = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const enabled = environments.filter((environment) => environment.entry.enabled);
  const source =
    primary ??
    enabled.find((environment) => environment.connection.phase === "connected") ??
    enabled[0] ??
    null;
  const phase = source?.connection.phase;
  const settings = source?.serverConfig?.settings.accountSwitching ?? null;
  const error = source === null ? null : connectionErrorText(source.connection, resolve);
  return {
    sourceId: source?.environmentId ?? null,
    settings,
    connected: phase === "connected",
    // A machine that is not connecting will not send settings, so that is a failure, not loading.
    loading:
      settings === null &&
      error === null &&
      (phase === "connecting" || phase === "reconnecting" || phase === "connected"),
    error,
  };
}
