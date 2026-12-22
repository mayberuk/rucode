import { useAtomValue } from "@effect/atom-react";
import {
  accountSwitchListKey,
  combineSwitchLists,
  createAccountSwitchingAtoms,
} from "@t3tools/client-runtime/state/account-switching";
import {
  AuthOrchestrationReadScope,
  type AccountSwitchListInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentsWithScope } from "./session";

export const accountSwitching = createAccountSwitchingAtoms(connectionAtomRuntime);

export type AccountSwitchListView = ReturnType<typeof combineSwitchLists>;

const switchListAtom = Atom.family((key: string) => {
  const { environmentIds, input } = JSON.parse(key) as {
    readonly environmentIds: ReadonlyArray<EnvironmentId>;
    readonly input: Omit<AccountSwitchListInput, "since"> & { readonly since: string };
  };
  // The key carries `since` as text; the client runtime keys its own reads on a DateTime.
  const decoded: AccountSwitchListInput = { ...input, since: DateTime.makeUnsafe(input.since) };
  return Atom.make((get) =>
    combineSwitchLists(
      environmentIds.map((environmentId) => ({
        environmentId,
        result: get(accountSwitching.switches({ environmentId, input: decoded })),
      })),
    ),
  ).pipe(Atom.withLabel(`web-account-switches:${key}`));
});

/**
 * The switches every given machine logged, merged by switch. A machine this session may not read
 * threads on is left out rather than reported as failed.
 */
export function useAccountSwitchList(
  environmentIds: ReadonlyArray<EnvironmentId>,
  input: AccountSwitchListInput,
): AccountSwitchListView {
  const readable = useEnvironmentsWithScope(
    environmentIds.map((environmentId) => ({ environmentId })),
    AuthOrchestrationReadScope,
  );
  const key = JSON.stringify({
    environmentIds: environmentIds
      .filter((environmentId) => readable.has(environmentId))
      .toSorted(),
    input: JSON.parse(accountSwitchListKey(input)),
  });
  return useAtomValue(switchListAtom(key));
}

/** Asks the given machines again; the switches already shown stay until they answer. */
export function refreshAccountSwitchList(
  environmentIds: ReadonlyArray<EnvironmentId>,
  input: AccountSwitchListInput,
): void {
  for (const environmentId of environmentIds) {
    appAtomRegistry.refresh(accountSwitching.switches({ environmentId, input }));
  }
}
