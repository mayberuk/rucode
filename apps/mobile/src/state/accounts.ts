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
  AuthSettingsWriteScope,
  type AccountRegistryError,
  type AccountRegistrySnapshot,
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  EnvironmentId,
  isManagedSettingPath,
  WS_METHODS,
  type AccountSwitchingSettings,
  type ThreadAccountMode,
  type ThreadId,
  type UsageMachine,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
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

const idsOf = (key: string) =>
  key === "" ? [] : key.split("\n").map((id) => EnvironmentId.make(id));

const fleetAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const entries = idsOf(key).flatMap((environmentId) => {
      // Only success, failure and waiting matter here, not which error a failure carries.
      const result = get(accountEnvironment.snapshot(environmentId)) as AsyncResult.AsyncResult<
        AccountRegistrySnapshot,
        AccountRegistryError
      >;
      return lacksMethod(result, WS_METHODS.accountsSubscribe) ? [] : [{ environmentId, result }];
    });
    return {
      ...combineAccountSnapshots(entries),
      // An open subscription stays `waiting` after every snapshot, so only a missing first one is pending.
      pending: entries.some(
        ({ result }) =>
          !AsyncResult.isSuccess(result) && (AsyncResult.isInitial(result) || result.waiting),
      ),
    };
  }).pipe(Atom.withLabel(`mobile-accounts:fleet:${key}`)),
);

const readingsAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const combined = combineFleetReads(
      idsOf(key).flatMap((environmentId) => {
        const result = get(readingsAtomFor(environmentId));
        return lacksMethod(result, WS_METHODS.usageRead) ? [] : [{ environmentId, result }];
      }),
    );
    return {
      readings: accountReadingsOf(combined.read),
      pending: combined.pending,
      partial: combined.read?.partial === true,
      machines: combined.read?.machines ?? ([] as ReadonlyArray<UsageMachine>),
      failedEnvironments: combined.failedEnvironments,
    };
  }).pipe(Atom.withLabel(`mobile-accounts:readings:${key}`)),
);

interface SwitchingTarget {
  readonly environmentId: EnvironmentId;
  readonly presentation: SettingsTarget;
  readonly settings: AccountSwitchingSettings;
  readonly canWrite: boolean;
}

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

const switchingTargetsAtom = Atom.make((get): ReadonlyArray<SwitchingTarget> => {
  const connectedThisSession = get(connectedThisSessionAtom);
  return [...get(environmentPresentations.presentationsAtom)].flatMap(
    ([environmentId, presentation]) => {
      const serverConfig = presentation.serverConfig;
      if (serverConfig === null) return [];
      const phase = presentation.connection.phase;
      // A machine that dropped keeps its last synced value so the toggle does not flicker, but takes
      // no write. One that is disabled or has not connected this session contributes nothing.
      if (
        !connectedThisSession.has(environmentId) ||
        (phase !== "connected" && phase !== "connecting" && phase !== "reconnecting")
      ) {
        return [];
      }
      const canWrite =
        phase === "connected" &&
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
  const key = useAtomValueWhileVisible(connectedIdsAtom, visible);
  return useAtomValueWhileVisible(fleetAtom(key), visible);
}

export function useAccountReadings() {
  const visible = useVisible();
  const key = useAtomValueWhileVisible(connectedIdsAtom, visible);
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
      writable.map((target) => ({
        environmentId: target.environmentId,
        patch: { accountSwitching: { ...target.settings, automatic } },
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
