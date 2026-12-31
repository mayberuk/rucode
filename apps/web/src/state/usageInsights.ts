import { useAtomValue } from "@effect/atom-react";
import {
  combineFleetReads,
  createUsageInsightsAtoms,
  usageReadKey,
} from "@t3tools/client-runtime/state/usage-insights";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  UsageLedgerQuery,
  UsageLedgerStatus,
  UsageMachine,
  UsageMachineAnswer,
  UsageReadRequest,
  UsageWindowQuery,
} from "@t3tools/contracts/usageLedger";
import {
  mergeAccountReadings,
  mergeActivity,
  mergeLedgerAnswers,
  mergeWindow,
} from "@t3tools/shared/usageInsights";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const usageInsights = createUsageInsightsAtoms(connectionAtomRuntime);

type CombinedFleetRead = ReturnType<typeof combineFleetReads>;

interface FleetReadKey {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly request: UsageReadRequest;
}

const fleetReadAtom = Atom.family((key: string) => {
  // The request comes back from JSON with its dates as strings; the client runtime decodes it.
  const { environmentIds, request } = JSON.parse(key) as FleetReadKey;
  return Atom.make((get) =>
    combineFleetReads(
      environmentIds.map((environmentId) => ({
        environmentId,
        result: get(usageInsights.read({ environmentId, request, reach: "fleet" })),
      })),
    ),
  ).pipe(Atom.withLabel(`web-usage-insights:${key}`));
});

const fleetKey = (environmentIds: ReadonlyArray<EnvironmentId>, request: UsageReadRequest) =>
  JSON.stringify({
    environmentIds: environmentIds.toSorted(),
    request: JSON.parse(usageReadKey(request)),
  });

export interface UnavailableMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly reason: UsageLedgerStatus["reason"];
}

export interface UsageFleetView<A> {
  /** Every answering machine's result merged; null until one machine with a ledger answers. */
  readonly value: A | null;
  readonly pending: boolean;
  readonly asOf: UsageMachineAnswer["asOf"] | null;
  readonly machines: ReadonlyArray<UsageMachine>;
  /** Machines in the fleet read that did not answer, so the figures leave them out. */
  readonly missingMachines: ReadonlyArray<UsageMachine>;
  readonly unavailable: ReadonlyArray<UnavailableMachine>;
  /** True when machines answered and every one of them has no ledger to read. */
  readonly allUnavailable: boolean;
  /** True while any machine whose ledger is readable is still reading its first scan of history. */
  readonly backfilling: boolean;
  /** Selected environments whose own read failed, so not even their peers are known. */
  readonly failedEnvironments: ReadonlyArray<EnvironmentId>;
}

export function fleetView<A>(
  combined: CombinedFleetRead,
  merge: (answers: ReadonlyArray<UsageMachineAnswer>) => A,
): UsageFleetView<A> {
  const { read, pending, failedEnvironments } = combined;
  const answers = read?.answers ?? [];
  const machines = read?.machines ?? [];
  const labelOf = (environmentId: EnvironmentId) =>
    machines.find((machine) => machine.environmentId === environmentId)?.label ?? environmentId;
  const unavailable = answers.flatMap((answer) =>
    answer.status.state === "unavailable"
      ? [
          {
            environmentId: answer.environmentId,
            label: labelOf(answer.environmentId),
            reason: answer.status.reason,
          },
        ]
      : [],
  );
  const usable = answers.filter((answer) => answer.status.state !== "unavailable");
  return {
    value: usable.length === 0 ? null : merge(usable),
    pending,
    asOf: read?.asOf ?? null,
    machines,
    missingMachines: machines.filter((machine) => machine.state !== "answered"),
    unavailable,
    allUnavailable: answers.length > 0 && usable.length === 0,
    backfilling: usable.some((answer) => answer.status.state === "backfilling"),
    failedEnvironments,
  };
}

function useFleetRead<A>(
  environmentIds: ReadonlyArray<EnvironmentId>,
  request: UsageReadRequest,
  merge: (answers: ReadonlyArray<UsageMachineAnswer>) => A,
): UsageFleetView<A> {
  return fleetView(useAtomValue(fleetReadAtom(fleetKey(environmentIds, request))), merge);
}

export function useUsageLedger(
  environmentIds: ReadonlyArray<EnvironmentId>,
  query: UsageLedgerQuery,
) {
  return useFleetRead(environmentIds, { _tag: "ledger", query }, mergeLedgerAnswers);
}

export function useUsageAccounts(environmentIds: ReadonlyArray<EnvironmentId>) {
  return useFleetRead(environmentIds, { _tag: "accounts" }, mergeAccountReadings);
}

export function useUsageActivity(environmentIds: ReadonlyArray<EnvironmentId>) {
  return useFleetRead(environmentIds, { _tag: "activity" }, mergeActivity);
}

export function useUsageWindow(
  environmentIds: ReadonlyArray<EnvironmentId>,
  query: UsageWindowQuery,
) {
  return useFleetRead(environmentIds, { _tag: "window", query }, mergeWindow);
}

const windowReadsAtom = Atom.family((key: string) => {
  const { environmentIds, queries } = JSON.parse(key) as {
    readonly environmentIds: ReadonlyArray<EnvironmentId>;
    readonly queries: ReadonlyArray<UsageWindowQuery>;
  };
  return Atom.make((get) =>
    queries.map((query) => get(fleetReadAtom(fleetKey(environmentIds, { _tag: "window", query })))),
  ).pipe(Atom.withLabel(`web-usage-insights:windows:${key}`));
});

/** Several windows at once, in the order asked, from the same reads `useUsageWindow` shares. */
export function useUsageWindows(
  environmentIds: ReadonlyArray<EnvironmentId>,
  queries: ReadonlyArray<UsageWindowQuery>,
) {
  return useAtomValue(windowReadsAtom(JSON.stringify({ environmentIds, queries }))).map((read) =>
    fleetView(read, mergeWindow),
  );
}

/** Asks every selected machine again; the figures already shown stay until the answers land. */
export function refreshUsageRead(
  environmentIds: ReadonlyArray<EnvironmentId>,
  request: UsageReadRequest,
): void {
  for (const environmentId of environmentIds) {
    appAtomRegistry.refresh(usageInsights.read({ environmentId, request, reach: "fleet" }));
  }
}

/** Asks again for all the Accounts tab shows: readings, activity and the windows behind them. */
export function refreshAccountReads(environmentIds: ReadonlyArray<EnvironmentId>): void {
  for (const environmentId of environmentIds) {
    const accounts = usageInsights.read({
      environmentId,
      request: { _tag: "accounts" },
      reach: "fleet",
    });
    // Reading an atom nothing has shown yet would ask a machine this session may not read.
    if (!appAtomRegistry.getNodes().has(accounts)) continue;
    const answers = Option.match(AsyncResult.value(appAtomRegistry.get(accounts)), {
      onNone: () => [],
      onSome: (read) => read.answers,
    });
    const windows = mergeAccountReadings(answers).flatMap(({ accountKey, windows }) =>
      windows.map(({ windowId }) => ({ accountKey, windowId })),
    );
    refreshUsageRead([environmentId], { _tag: "accounts" });
    refreshUsageRead([environmentId], { _tag: "activity" });
    for (const query of windows) refreshUsageRead([environmentId], { _tag: "window", query });
  }
}
