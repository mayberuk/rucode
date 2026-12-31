import { useAtomValue } from "@effect/atom-react";
import {
  accountSwitchListKey,
  combineSwitchLists,
  createAccountSwitchingAtoms,
} from "@t3tools/client-runtime/state/account-switching";
import type { AccountSwitchListInput } from "@t3tools/contracts/accountSwitching";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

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
 * While a read with a new range start is still pending and has nothing yet, the rows of the last
 * read of the same machines and filters stay up, so a new minute does not blank the list.
 * @public
 */
export function keepSwitchesWhilePending(
  kept: { readonly shape: string; readonly view: AccountSwitchListView } | null,
  shape: string,
  view: AccountSwitchListView,
): AccountSwitchListView {
  if (!view.pending || view.switches.length > 0 || kept?.shape !== shape) return view;
  return { ...kept.view, pending: true, failedEnvironments: view.failedEnvironments };
}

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
  const readableIds = environmentIds
    .filter((environmentId) => readable.has(environmentId))
    .toSorted();
  const rangeInput = JSON.parse(accountSwitchListKey(input));
  const key = JSON.stringify({ environmentIds: readableIds, input: rangeInput });
  const shape = JSON.stringify({
    environmentIds: readableIds,
    accountKeys: rangeInput.accountKeys,
    threadId: rangeInput.threadId,
    limit: rangeInput.limit,
  });
  const view = useAtomValue(switchListAtom(key));
  const [kept, setKept] = useState<{ shape: string; view: AccountSwitchListView } | null>(null);
  if (!view.pending && kept?.view !== view) setKept({ shape, view });
  return keepSwitchesWhilePending(kept, shape, view);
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
