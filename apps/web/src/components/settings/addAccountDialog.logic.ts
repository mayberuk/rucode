import type {
  AccountKey,
  AccountPoolKey,
  AccountProvider,
  AccountScope,
  MachineAccountScope,
} from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  effectivePoolKey,
  machineVerdict,
  poolScopeOf,
  type AccountFleet,
  type AccountFleetAccount,
} from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export type AddAccountMode =
  | {
      kind: "signInElsewhere";
      accountKey: AccountKey;
      /** The machine to sign in on at once; the owner picks one when absent. */
      environmentId?: EnvironmentId;
      /** The owner already accepted the stated risk of signing in outside the machine's boundary. */
      boundaryOverride?: boolean;
    }
  | {
      kind: "signInAgain";
      environmentId: EnvironmentId;
      instanceId: ProviderInstanceId;
      accountKey: AccountKey;
    };

/** Each server names its own instances, so only the machine and instance together identify one. */
export interface SignInRef {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}

const sameSignIn = (left: SignInRef, right: SignInRef) =>
  left.environmentId === right.environmentId && left.instanceId === right.instanceId;

export interface PreparedSignIn extends SignInRef {
  readonly provider: AccountProvider;
  readonly homePath: string;
}

export type MachineSignIn =
  | { readonly phase: "preparing"; readonly boundaryOverride: boolean }
  | {
      readonly phase: "signingIn" | "reading" | "confirming" | "differentAccount";
      readonly instanceId: ProviderInstanceId;
      readonly boundaryOverride: boolean;
      readonly attempt: number;
    }
  | { readonly phase: "signedIn" }
  | {
      readonly phase: "failed";
      readonly message: string;
      readonly instanceId: ProviderInstanceId | null;
      readonly boundaryOverride: boolean;
      readonly attempt: number;
    };

type ReauthPhase =
  | { readonly phase: "signingIn" | "reading" | "confirming" | "resolving" }
  | { readonly phase: "signedInAgain" | "registeredAsNew" }
  | { readonly phase: "differentAccount" }
  | { readonly phase: "failed"; readonly message: string };

export interface AddAccountState {
  /** Every pending instance this dialog created, confirmed or not. */
  readonly prepared: ReadonlyArray<PreparedSignIn>;
  readonly confirmedInstances: ReadonlyArray<SignInRef>;
  readonly othersRevealed: boolean;
  readonly machines: Readonly<Partial<Record<EnvironmentId, MachineSignIn>>>;
  readonly reauth: ReauthPhase;
  readonly reauthAttempt: number;
}

export type AddAccountAction =
  | { readonly type: "revealOtherMachines" }
  | {
      readonly type: "machineStarted";
      readonly environmentId: EnvironmentId;
      readonly boundaryOverride: boolean;
    }
  | { readonly type: "machinePrepared"; readonly signIn: PreparedSignIn }
  | { readonly type: "machineSignedIn"; readonly environmentId: EnvironmentId }
  | {
      readonly type: "machineReadBack";
      readonly environmentId: EnvironmentId;
      readonly sameAccount: boolean;
    }
  | {
      readonly type: "machineConfirmed";
      readonly environmentId: EnvironmentId;
      readonly instanceId: ProviderInstanceId;
    }
  | {
      readonly type: "machineFailed";
      readonly environmentId: EnvironmentId;
      readonly message: string;
      readonly instanceGone?: boolean;
    }
  | {
      readonly type: "machineRetry";
      readonly environmentId: EnvironmentId;
      readonly policyKnown: boolean;
      readonly outside: boolean;
    }
  | { readonly type: "reauthSignedIn" }
  | { readonly type: "reauthReadBack"; readonly sameAccount: boolean }
  | { readonly type: "reauthConfirmed" }
  | { readonly type: "reauthResolving" }
  | { readonly type: "reauthResolved" }
  | { readonly type: "reauthFailed"; readonly message: string }
  | { readonly type: "reauthRetry" };

export function initialAddAccountState(mode: AddAccountMode): AddAccountState {
  return {
    prepared: [],
    confirmedInstances: [],
    othersRevealed: mode.kind === "signInElsewhere" && mode.boundaryOverride === true,
    machines: {},
    reauth: { phase: "signingIn" },
    reauthAttempt: 0,
  };
}

/** Pending instances to discard on close: every unconfirmed one on a machine still reachable. */
export function instancesToDiscard(
  state: AddAccountState,
  connected: ReadonlySet<EnvironmentId>,
): ReadonlyArray<PreparedSignIn> {
  return state.prepared.filter(
    (signIn) =>
      !state.confirmedInstances.some((confirmed) => sameSignIn(confirmed, signIn)) &&
      connected.has(signIn.environmentId),
  );
}

/** A sign-in begun inside the boundary must not keep running once its machine is outside it. */
export function signInNeedsOverride(signIn: MachineSignIn | undefined, outside: boolean) {
  return outside && signIn?.phase === "signingIn" && !signIn.boundaryOverride;
}

function withMachine(
  state: AddAccountState,
  environmentId: EnvironmentId,
  next: MachineSignIn | undefined,
): AddAccountState {
  const machines = { ...state.machines };
  if (next === undefined) delete machines[environmentId];
  else machines[environmentId] = next;
  return { ...state, machines };
}

function addPrepared(state: AddAccountState, signIn: PreparedSignIn): AddAccountState {
  return state.prepared.some((existing) => sameSignIn(existing, signIn))
    ? state
    : { ...state, prepared: [...state.prepared, signIn] };
}

export function addAccountReducer(
  state: AddAccountState,
  action: AddAccountAction,
): AddAccountState {
  switch (action.type) {
    case "revealOtherMachines":
      return { ...state, othersRevealed: true };
    case "machineStarted": {
      const current = state.machines[action.environmentId];
      if (
        current !== undefined &&
        current.phase !== "failed" &&
        !(action.boundaryOverride && signInNeedsOverride(current, true))
      )
        return state;
      return withMachine(state, action.environmentId, {
        phase: "preparing",
        boundaryOverride: action.boundaryOverride,
      });
    }
    case "machinePrepared": {
      const current = state.machines[action.signIn.environmentId];
      const next = addPrepared(state, action.signIn);
      if (current?.phase !== "preparing") return next;
      return withMachine(next, action.signIn.environmentId, {
        phase: "signingIn",
        instanceId: action.signIn.instanceId,
        boundaryOverride: current.boundaryOverride,
        attempt: 0,
      });
    }
    case "machineSignedIn": {
      const current = state.machines[action.environmentId];
      if (current?.phase !== "signingIn") return state;
      return withMachine(state, action.environmentId, { ...current, phase: "reading" });
    }
    case "machineReadBack": {
      const current = state.machines[action.environmentId];
      if (current?.phase !== "reading") return state;
      return withMachine(state, action.environmentId, {
        ...current,
        phase: action.sameAccount ? "confirming" : "differentAccount",
      });
    }
    case "machineConfirmed": {
      const current = state.machines[action.environmentId];
      if (current?.phase !== "confirming") return state;
      return {
        ...withMachine(state, action.environmentId, { phase: "signedIn" }),
        confirmedInstances: [
          ...state.confirmedInstances,
          { environmentId: action.environmentId, instanceId: action.instanceId },
        ],
      };
    }
    case "machineFailed": {
      const current = state.machines[action.environmentId];
      if (current === undefined || current.phase === "signedIn" || current.phase === "failed")
        return state;
      return withMachine(state, action.environmentId, {
        phase: "failed",
        message: action.message,
        instanceId:
          current.phase === "preparing" || action.instanceGone ? null : current.instanceId,
        boundaryOverride: current.boundaryOverride,
        attempt: current.phase === "preparing" ? 0 : current.attempt,
      });
    }
    case "machineRetry": {
      if (!action.policyKnown) return state;
      const current = state.machines[action.environmentId];
      if (current?.phase !== "failed" && current?.phase !== "differentAccount") return state;
      if (current.instanceId === null || (action.outside && !current.boundaryOverride))
        return withMachine(state, action.environmentId, undefined);
      return withMachine(state, action.environmentId, {
        phase: "signingIn",
        instanceId: current.instanceId,
        boundaryOverride: current.boundaryOverride,
        attempt: current.attempt + 1,
      });
    }
    case "reauthSignedIn":
      return state.reauth.phase === "signingIn"
        ? { ...state, reauth: { phase: "reading" } }
        : state;
    case "reauthReadBack":
      return state.reauth.phase === "reading"
        ? {
            ...state,
            reauth: { phase: action.sameAccount ? "confirming" : "differentAccount" },
          }
        : state;
    case "reauthConfirmed":
      return state.reauth.phase === "confirming"
        ? { ...state, reauth: { phase: "signedInAgain" } }
        : state;
    case "reauthResolving":
      return state.reauth.phase === "differentAccount"
        ? { ...state, reauth: { phase: "resolving" } }
        : state;
    case "reauthResolved":
      return state.reauth.phase === "resolving"
        ? { ...state, reauth: { phase: "registeredAsNew" } }
        : state;
    case "reauthFailed":
      return state.reauth.phase === "signedInAgain" || state.reauth.phase === "registeredAsNew"
        ? state
        : { ...state, reauth: { phase: "failed", message: action.message } };
    case "reauthRetry":
      return state.reauth.phase === "failed" || state.reauth.phase === "differentAccount"
        ? { ...state, reauth: { phase: "signingIn" }, reauthAttempt: state.reauthAttempt + 1 }
        : state;
  }
}

function defaultAccountLabel(
  scope: AccountScope,
  ordinal: number,
  resolve: MessageResolver = mSource,
): string {
  if (scope === "work")
    return ordinal <= 1 ? resolve(msg("Work")) : resolve(msg`Work ${{ ordinal }}`);
  return ordinal <= 1 ? resolve(msg("Personal")) : resolve(msg`Personal ${{ ordinal }}`);
}

const byCreation = (left: AccountFleetAccount, right: AccountFleetAccount) =>
  DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
  left.key.localeCompare(right.key);

export function accountDisplayLabel(
  account: AccountFleetAccount,
  fleet: AccountFleet,
  resolve: MessageResolver = mSource,
): string {
  if (account.label !== null) return account.label;
  const peers = fleet.accounts
    .filter((peer) => peer.provider === account.provider && peer.scope === account.scope)
    .toSorted(byCreation);
  return defaultAccountLabel(account.scope, peers.indexOf(account) + 1, resolve);
}

function organizationPoolOrder(fleet: AccountFleet, provider: AccountProvider) {
  const firstCreated = (poolKey: AccountPoolKey) => {
    const created = fleet.accounts
      .filter((account) => effectivePoolKey(account) === poolKey)
      .map((account) => DateTime.toEpochMillis(account.createdAt));
    return created.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...created);
  };
  return fleet.pools
    .filter((pool) => pool.provider === provider && pool.scope === "work")
    .map((pool) => ({ key: pool.key, created: firstCreated(pool.key) }))
    .toSorted((left, right) => left.created - right.created || left.key.localeCompare(right.key))
    .map((pool) => pool.key);
}

export function poolDisplayName(
  poolKey: AccountPoolKey,
  provider: AccountProvider,
  fleet: AccountFleet,
  resolve: MessageResolver = mSource,
): string {
  const named = fleet.pools.find((pool) => pool.key === poolKey)?.name;
  if (named) return named;
  if (poolScopeOf(poolKey) === "personal") {
    return provider === "codex" ? resolve(msg("Personal Codex")) : resolve(msg("Personal Claude"));
  }
  const order = organizationPoolOrder(fleet, provider);
  const index = order.indexOf(poolKey);
  const ordinal = (index === -1 ? order.length : index) + 1;
  if (provider === "codex") {
    return ordinal === 1 ? resolve(msg("Work Codex")) : resolve(msg`Work Codex ${{ ordinal }}`);
  }
  return ordinal === 1 ? resolve(msg("Work Claude")) : resolve(msg`Work Claude ${{ ordinal }}`);
}

/**
 * The provider's plan as its product names it; plan names stay in English. Providers report some
 * plans as snake_case slugs, such as `self_serve_business_prolite`.
 */
export function planDisplayName(provider: AccountProvider, plan: string | null): string | null {
  const words = (plan ?? "")
    .split(/[_\s-]+/)
    .filter((word) => word !== "")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  if (words.length === 0) return null;
  return provider === "codex" ? `ChatGPT ${words.join(" ")}` : words.join(" ");
}

export function fleetAccount(
  fleet: AccountFleet,
  key: AccountKey | undefined,
): AccountFleetAccount | null {
  return fleet.accounts.find((account) => account.key === key) ?? null;
}

export interface MachineChoice {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

interface OtherMachines {
  readonly signedIn: ReadonlyArray<MachineChoice>;
  readonly offered: ReadonlyArray<MachineChoice>;
  readonly outside: ReadonlyArray<MachineChoice>;
  /** Machines whose account policy has not loaded, so nothing can be said about them yet. */
  readonly unknown: ReadonlyArray<MachineChoice>;
}

/** Splits the machines that can add accounts by whether this account belongs on them. */
export function otherMachines(input: {
  readonly fleet: AccountFleet;
  readonly accountKey: AccountKey;
  readonly scope: AccountScope;
  readonly machines: ReadonlyArray<MachineChoice>;
}): OtherMachines {
  const account = fleetAccount(input.fleet, input.accountKey);
  const scopeOf = (environmentId: EnvironmentId): MachineAccountScope | undefined =>
    input.fleet.machines.find((machine) => machine.environmentId === environmentId)?.machineScope;
  const signedIn: MachineChoice[] = [];
  const offered: MachineChoice[] = [];
  const outside: MachineChoice[] = [];
  const unknown: MachineChoice[] = [];
  for (const machine of input.machines) {
    const bound = account?.signIns.some(
      (signIn) => signIn.environmentId === machine.environmentId && signIn.eligibleForAutomatic,
    );
    if (bound) signedIn.push(machine);
    else {
      const machineScope = scopeOf(machine.environmentId);
      if (machineScope === undefined) unknown.push(machine);
      else if (machineVerdict(machineScope, input.scope) === "allowed") offered.push(machine);
      else outside.push(machine);
    }
  }
  return { signedIn, offered, outside, unknown };
}
