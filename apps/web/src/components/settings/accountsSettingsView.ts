import { connectionErrorText } from "@t3tools/client-runtime/connection";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";

import { useEnvironments, usePrimaryEnvironment } from "../../state/environments";

/** Shared by the Settings header and the Accounts page; it resets once neither is mounted. */
export const switchingRulesOpenAtom = Atom.make(false);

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
