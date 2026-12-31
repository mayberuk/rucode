import { useAtomValue } from "@effect/atom-react";
import {
  accountGlance,
  accountReadingsOf,
  combineAccountSnapshots,
  uniformAutomaticSwitching,
} from "@t3tools/client-runtime/state/account-glance";
import { createAccountEnvironmentAtoms } from "@t3tools/client-runtime/state/accounts";
import { createAccountSwitchingAtoms } from "@t3tools/client-runtime/state/account-switching";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  combineFleetReads,
  createUsageInsightsAtoms,
} from "@t3tools/client-runtime/state/usage-insights";
import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountSwitchingSettings,
  type ThreadAccountMode,
} from "@t3tools/contracts/accountSwitching";
import type { AccountRegistryError, AccountRegistrySnapshot } from "@t3tools/contracts/accounts";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { UsageFleetRead, UsageMachine } from "@t3tools/contracts/usageLedger";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { useNowMinuteMs } from "../features/usage/UsageLimits.tsx";
import { m } from "../i18n/messages.ts";
import { alert } from "../ui/uikit.ts";
import { environmentPresentations } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "./server.ts";
import { threadEnvironment } from "./threads.ts";

export const accountEnvironment = createAccountEnvironmentAtoms(connectionAtomRuntime);
export const usageInsightsEnvironment = createUsageInsightsAtoms(connectionAtomRuntime);
export const accountSwitchingEnvironment = createAccountSwitchingAtoms(connectionAtomRuntime);

const ACCOUNTS_REQUEST = { _tag: "accounts" } as const;
const readingsAtomFor = (environmentId: EnvironmentId) =>
  usageInsightsEnvironment.read({ environmentId, request: ACCOUNTS_REQUEST, reach: "fleet" });

const defectText = (defect: unknown): string | null => {
  if (typeof defect === "string") return defect;
  if (typeof defect === "object" && defect !== null && "message" in defect) {
    return typeof defect.message === "string" ? defect.message : null;
  }
  return null;
};

/**
 * An older server has no such method, and the only signal is its "Unknown request tag" defect; it
 * counts as a machine with no accounts rather than one that failed.
 */
function lacksMethod(result: AsyncResult.AsyncResult<unknown, unknown>, method: string): boolean {
  return (
    AsyncResult.isFailure(result) &&
    result.cause.reasons.some(
      (reason) =>
        Cause.isDieReason(reason) && defectText(reason.defect) === `Unknown request tag: ${method}`,
    )
  );
}

const connectedIdsAtom = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)]
    .filter(([, presentation]) => presentation.connection.phase === "connected")
    .map(([environmentId]) => environmentId)
    .join("\n"),
).pipe(Atom.withLabel("nitro:accounts:connected"));

// A cached server config can predate this session, so only a connection seen this session vouches
// for it. Disabling a machine forgets it: its cached settings stay out once it is enabled again.
const connectedThisSessionAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
  const previous = Option.getOrElse(get.self<ReadonlySet<EnvironmentId>>(), () => new Set());
  return new Set(
    [...get(environmentPresentations.presentationsAtom)]
      .filter(
        ([environmentId, presentation]) =>
          presentation.entry.enabled &&
          (presentation.connection.phase === "connected" || previous.has(environmentId)),
      )
      .map(([environmentId]) => environmentId),
  );
}).pipe(Atom.keepAlive, Atom.withLabel("nitro:accounts:connected-this-session"));

const sessionIdsAtom = Atom.make((get) => [...get(connectedThisSessionAtom)].join("\n")).pipe(
  Atom.withLabel("nitro:accounts:session-ids"),
);

const inSessionAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(connectedThisSessionAtom).has(environmentId)),
);

const phaseConnectedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.presentationsAtom).get(environmentId)?.connection.phase ===
      "connected",
  ),
);

const idsOf = (key: string) =>
  key === "" ? [] : key.split("\n").map((id) => EnvironmentId.make(id));

// A machine that dropped keeps what it last reported, so its pools and the toggle stay. The memory
// lives in a plain atom, not a keepAlive one, which would hold every machine's stream open.
const lastSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): AccountRegistrySnapshot | null => {
    if (!get(inSessionAtom(environmentId))) return null;
    const result = get(accountEnvironment.snapshot(environmentId)) as AsyncResult.AsyncResult<
      AccountRegistrySnapshot,
      AccountRegistryError
    >;
    if (AsyncResult.isSuccess(result)) return result.value;
    return Option.getOrElse(get.self<AccountRegistrySnapshot | null>(), () => null);
  }),
);

const lastReadAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): UsageFleetRead | null => {
    if (!get(inSessionAtom(environmentId))) return null;
    const result = get(readingsAtomFor(environmentId));
    if (AsyncResult.isSuccess(result)) return result.value;
    return Option.getOrElse(get.self<UsageFleetRead | null>(), () => null);
  }),
);

const asStale = (read: UsageFleetRead): UsageFleetRead => ({
  ...read,
  answers: read.answers.map((answer) =>
    answer.body._tag === "accounts"
      ? {
          ...answer,
          body: {
            ...answer.body,
            result: answer.body.result.map((reading) => ({
              ...reading,
              windows: reading.windows.map((window) => ({ ...window, stale: true })),
            })),
          },
        }
      : answer,
  ),
});

/**
 * Whether a machine in the session still owes its first answer, and whether it is named as not
 * reporting. One that dropped, or that has data from before, never leaves the screen waiting.
 */
function machineStatus(
  result: AsyncResult.AsyncResult<unknown, unknown>,
  connected: boolean,
  hasLast: boolean,
) {
  return {
    pending:
      connected &&
      !hasLast &&
      !AsyncResult.isSuccess(result) &&
      (AsyncResult.isInitial(result) || result.waiting),
    failed: !connected || AsyncResult.isFailure(result),
  };
}

const fleetAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const entries = idsOf(key).flatMap((environmentId) => {
      // Only success, failure and waiting matter here, not which error a failure carries.
      const result = get(accountEnvironment.snapshot(environmentId)) as AsyncResult.AsyncResult<
        AccountRegistrySnapshot,
        AccountRegistryError
      >;
      if (lacksMethod(result, WS_METHODS.accountsSubscribe)) return [];
      const last = get(lastSnapshotAtom(environmentId));
      const status = machineStatus(result, get(phaseConnectedAtom(environmentId)), last !== null);
      return [
        { environmentId, result: last === null ? result : AsyncResult.success(last), status },
      ];
    });
    return {
      ...combineAccountSnapshots(entries),
      // An open subscription stays `waiting` after every snapshot, so only a missing first one is pending.
      pending: entries.some(({ status }) => status.pending),
      failedEnvironments: entries.flatMap(({ environmentId, status }) =>
        status.failed ? [environmentId] : [],
      ),
    };
  }).pipe(Atom.withLabel(`nitro:accounts:fleet:${key}`)),
);

const readingsAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const entries = idsOf(key).flatMap((environmentId) => {
      const result = get(readingsAtomFor(environmentId));
      if (lacksMethod(result, WS_METHODS.usageRead)) return [];
      const last = get(lastReadAtom(environmentId));
      const connected = get(phaseConnectedAtom(environmentId));
      const status = machineStatus(result, connected, last !== null);
      const shown =
        last === null || (connected && AsyncResult.isSuccess(result))
          ? result
          : AsyncResult.success(asStale(last));
      return [{ environmentId, result: shown, status }];
    });
    const combined = combineFleetReads(entries);
    return {
      readings: accountReadingsOf(combined.read),
      pending: entries.some(({ status }) => status.pending),
      partial: combined.read?.partial === true,
      machines: combined.read?.machines ?? ([] as ReadonlyArray<UsageMachine>),
      failedEnvironments: entries.flatMap(({ environmentId, status }) =>
        status.failed ? [environmentId] : [],
      ),
    };
  }).pipe(Atom.withLabel(`nitro:accounts:readings:${key}`)),
);

interface SwitchingTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly settings: AccountSwitchingSettings;
  readonly canWrite: boolean;
}

const switchingTargetsAtom = Atom.make((get): ReadonlyArray<SwitchingTarget> => {
  const connectedThisSession = get(connectedThisSessionAtom);
  return [...get(environmentPresentations.presentationsAtom)].flatMap(
    ([environmentId, presentation]) => {
      const serverConfig = presentation.serverConfig;
      if (serverConfig === null) return [];
      // A machine that dropped keeps its last synced value so the toggle does not flicker, but takes
      // no write. One that is disabled or has not connected this session contributes nothing.
      if (!connectedThisSession.has(environmentId)) return [];
      const canWrite =
        presentation.connection.phase === "connected" &&
        sessionHasScope(
          get(environmentSession.sessionStateAtom(environmentId)),
          AuthSettingsWriteScope,
        ) &&
        !isManagedSettingPath(serverConfig.managedPolicy, "accountSwitching");
      return [
        {
          environmentId,
          label: presentation.entry.target.label,
          // An older server sends no switching settings, which means the defaults.
          settings: serverConfig.settings.accountSwitching ?? DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
          canWrite,
        },
      ];
    },
  );
}).pipe(Atom.withLabel("nitro:accounts:switching-targets"));

const labelsAtom = Atom.make(
  (get): ReadonlyMap<EnvironmentId, string> =>
    new Map(
      [...get(environmentPresentations.presentationsAtom)].map(([environmentId, presentation]) => [
        environmentId,
        presentation.entry.target.label,
      ]),
    ),
).pipe(Atom.withLabel("nitro:accounts:labels"));

export function useAccountFleet() {
  return useAtomValue(fleetAtom(useAtomValue(sessionIdsAtom)));
}

export function useAccountReadings() {
  return useAtomValue(readingsAtom(useAtomValue(sessionIdsAtom)));
}

export function useAccountSwitchingSettings(): {
  readonly settings: AccountSwitchingSettings;
  readonly automatic: boolean | null;
  readonly canWrite: boolean;
} {
  const targets = useAtomValue(switchingTargetsAtom);
  const values = targets.map((target) => target.settings);
  const automatic = uniformAutomaticSwitching(values);
  const reference = values[0] ?? DEFAULT_ACCOUNT_SWITCHING_SETTINGS;
  return {
    settings: automatic === null ? reference : { ...reference, automatic },
    automatic,
    canWrite: targets.some((target) => target.canWrite),
  };
}

/**
 * Writes each permitting machine's own switching settings with only `automatic` changed, so
 * fields this client does not know about keep the value that machine holds. The toggle shows
 * what the machines confirm, so a write whose reply was lost settles once settings re-sync.
 */
export function useSetAutomaticSwitching(): (automatic: boolean) => void {
  const targets = useAtomValue(switchingTargetsAtom);
  return (automatic) => {
    const writable = targets.filter((target) => target.canWrite);
    void Promise.all(
      writable.map(async (target) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.updateSettings,
          {
            environmentId: target.environmentId,
            input: { patch: { accountSwitching: { ...target.settings, automatic } } },
          },
          { reportFailure: false },
        );
        if (
          result._tag !== "Failure" ||
          isAtomCommandInterrupted(result) ||
          isAtomCommandOutcomeUnknown(result)
        ) {
          return null;
        }
        const error = squashAtomCommandFailure(result);
        return m(
          msg`${{ environment: target.label }}: ${{ error: error instanceof Error ? error.message : String(error) }}`,
        );
      }),
    ).then((outcomes) => {
      const failures = outcomes.filter((outcome) => outcome !== null);
      if (failures.length > 0) alert(m(msg("Could not save settings")), failures.join("\n\n"));
    });
  };
}

export function useAccountGlance() {
  const fleet = useAccountFleet();
  const readings = useAccountReadings();
  const { settings } = useAccountSwitchingSettings();
  const nowMs = useNowMinuteMs();
  return {
    pools: accountGlance({
      fleet: fleet.fleet,
      readings: readings.readings,
      settings,
      now: DateTime.makeUnsafe(nowMs),
    }),
    fleet: fleet.fleet,
    // Readings only matter once there is an account to read; with none, they must not hold the line.
    pending: fleet.pending || (fleet.fleet.accounts.length > 0 && readings.pending),
    failedEnvironments: [...new Set([...fleet.failedEnvironments, ...readings.failedEnvironments])],
  };
}

export function useEnvironmentLabel(): (environmentId: EnvironmentId) => string {
  const labels = useAtomValue(labelsAtom);
  return (environmentId) => labels.get(environmentId) ?? environmentId;
}

function retryAccountMachine(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(accountEnvironment.snapshot(environmentId));
  appAtomRegistry.refresh(readingsAtomFor(environmentId));
}

/** Asks a machine for its accounts and readings again. */
export function useRetryAccountMachine(): (environmentId: EnvironmentId) => void {
  return retryAccountMachine;
}

/** Reloads what Accounts shows on every connected machine. */
export function useRefreshAccounts(): () => void {
  const key = useAtomValue(connectedIdsAtom);
  return () => idsOf(key).forEach(retryAccountMachine);
}

export function useSetThreadAccountMode(): (
  threadRef: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  mode: ThreadAccountMode,
) => void {
  return (threadRef, mode) => {
    void runAtomCommand(
      appAtomRegistry,
      threadEnvironment.setAccountMode,
      {
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, accountMode: mode },
      },
      { label: "set thread account mode", reportFailure: true },
    );
  };
}
