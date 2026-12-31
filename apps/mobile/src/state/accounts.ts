import { RegistryContext } from "@effect/atom-react";
import {
  accountGlance,
  accountReadingsOf,
  combineAccountSnapshots,
  uniformAutomaticSwitching,
} from "@t3tools/client-runtime/state/account-glance";
import { createAccountEnvironmentAtoms } from "@t3tools/client-runtime/state/accounts";
import { createAccountSwitchingAtoms } from "@t3tools/client-runtime/state/account-switching";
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
import { use, useContext } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useAtomValueWhileVisible } from "../features/home/home-route-visibility";
import type { SettingsTarget } from "../features/settings/settings-environment-filter";
import { resolveMobileSettingsTargets } from "../features/settings/settings-scoped-server";
import { useSettingsWriter } from "../features/settings/useSettingsWriter";
import { useNowMinuteMs } from "../lib/clock";
import { NativeWorkspaceTabActivityContext } from "../native/v5-workspace-context";
import { projectEnvironmentPresentation } from "./environments";
import { environmentPresentations } from "./presentation";
import { environmentSession, sessionHasScope } from "./session";
import { threadEnvironment } from "./threads";
import { useAtomCommand } from "./use-atom-command";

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
).pipe(Atom.withLabel("mobile-accounts:connected"));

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
}).pipe(Atom.keepAlive, Atom.withLabel("mobile-accounts:connected-this-session"));

const sessionIdsAtom = Atom.make((get) => [...get(connectedThisSessionAtom)].join("\n")).pipe(
  Atom.withLabel("mobile-accounts:session-ids"),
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
  }).pipe(Atom.withLabel(`mobile-accounts:fleet:${key}`)),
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
  }).pipe(Atom.withLabel(`mobile-accounts:readings:${key}`)),
);

interface SwitchingTarget {
  readonly environmentId: EnvironmentId;
  readonly presentation: SettingsTarget;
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
          presentation: {
            ...projectEnvironmentPresentation(environmentId, presentation),
            serverConfig,
          },
          // An older server sends no switching settings, which means the defaults.
          settings: serverConfig.settings.accountSwitching ?? DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
          canWrite,
        },
      ];
    },
  );
}).pipe(Atom.withLabel("mobile-accounts:switching-targets"));

const labelsAtom = Atom.make(
  (get): ReadonlyMap<EnvironmentId, string> =>
    new Map(
      [...get(environmentPresentations.presentationsAtom)].map(([environmentId, presentation]) => [
        environmentId,
        presentation.entry.target.label,
      ]),
    ),
).pipe(Atom.withLabel("mobile-accounts:labels"));

// A retained, hidden Usage tab holds its last value until shown.
function useVisible() {
  return use(NativeWorkspaceTabActivityContext)?.active ?? true;
}

export function useAccountFleet() {
  const visible = useVisible();
  const key = useAtomValueWhileVisible(sessionIdsAtom, visible);
  return useAtomValueWhileVisible(fleetAtom(key), visible);
}

export function useAccountReadings() {
  const visible = useVisible();
  const key = useAtomValueWhileVisible(sessionIdsAtom, visible);
  return useAtomValueWhileVisible(readingsAtom(key), visible);
}

export function useAccountSwitchingSettings(): {
  readonly settings: AccountSwitchingSettings;
  readonly automatic: boolean | null;
  readonly canWrite: boolean;
} {
  const targets = useAtomValueWhileVisible(switchingTargetsAtom, useVisible());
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
 * fields this client does not know about keep the value that machine holds.
 */
export function useSetAutomaticSwitching(): (automatic: boolean) => void {
  const targets = useAtomValueWhileVisible(switchingTargetsAtom, useVisible());
  const writeSettings = useSettingsWriter();
  return (automatic) => {
    const writable = targets.filter((target) => target.canWrite);
    void writeSettings(
      resolveMobileSettingsTargets(
        writable.map((target) => target.presentation),
        null,
      ),
      (current) =>
        current.map(({ environment }) => ({
          environmentId: environment.environmentId,
          patch: {
            accountSwitching: {
              ...(environment.serverConfig.settings.accountSwitching ??
                DEFAULT_ACCOUNT_SWITCHING_SETTINGS),
              automatic,
            },
          },
        })),
    );
  };
}

export function useAccountGlance() {
  const visible = useVisible();
  const fleet = useAccountFleet();
  const readings = useAccountReadings();
  const { settings } = useAccountSwitchingSettings();
  const nowMs = useNowMinuteMs(visible);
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
  const labels = useAtomValueWhileVisible(labelsAtom, useVisible());
  return (environmentId) => labels.get(environmentId) ?? environmentId;
}

/** Asks a machine for its accounts and readings again. */
export function useRetryAccountMachine(): (environmentId: EnvironmentId) => void {
  const registry = useContext(RegistryContext);
  return (environmentId) => {
    registry.refresh(accountEnvironment.snapshot(environmentId));
    registry.refresh(readingsAtomFor(environmentId));
  };
}

/** Reloads what Accounts shows on every connected machine. */
export function useRefreshAccounts(): () => void {
  const retry = useRetryAccountMachine();
  const key = useAtomValueWhileVisible(connectedIdsAtom, useVisible());
  return () => idsOf(key).forEach(retry);
}

export function useSetThreadAccountMode(): (
  threadRef: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  mode: ThreadAccountMode,
) => void {
  const setAccountMode = useAtomCommand(threadEnvironment.setAccountMode, {
    label: "set thread account mode",
    reportFailure: true,
  });
  return (threadRef, mode) => {
    void setAccountMode({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, accountMode: mode },
    });
  };
}
