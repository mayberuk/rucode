import type {
  AccountColor,
  AccountIconName,
  AccountKey,
  AccountPoolKey,
  AccountProvider,
  AccountReadBack,
  AccountRegistryEntry,
  AccountScope,
  EnvironmentId,
  MachineAccountScope,
  ProviderInstanceId,
} from "@t3tools/contracts";
import {
  effectivePoolKey,
  machineVerdict,
  pickUnusedAccountColor,
  poolScopeOf,
  suggestAccountLabelOrdinal,
  type AccountFleet,
  type AccountFleetAccount,
} from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

export type AddAccountMode =
  | { kind: "add"; provider?: AccountProvider; environmentId?: EnvironmentId }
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

const ADD_ACCOUNT_STEPS = { provider: 0, signIn: 1, confirm: 2, otherMachines: 3 } as const;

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

export interface AccountDraft {
  readonly label: string;
  readonly icon: AccountIconName;
  readonly color: AccountColor;
  readonly poolKey: AccountPoolKey;
}

type Attempt<A> =
  | { readonly status: "running" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "done"; readonly value: A };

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

interface ConfirmedAccount {
  readonly entry: AccountRegistryEntry;
  readonly environmentId: EnvironmentId;
  readonly poolOverride: boolean;
  readonly boundaryOverride: boolean;
}

export interface AddAccountState {
  readonly kind: AddAccountMode["kind"];
  readonly step: number;
  readonly provider: AccountProvider;
  readonly environmentId: EnvironmentId | null;
  /** Every pending instance this dialog created, confirmed or not. */
  readonly prepared: ReadonlyArray<PreparedSignIn>;
  readonly confirmedInstances: ReadonlyArray<SignInRef>;
  readonly signedIn: ReadonlyArray<SignInRef>;
  readonly preparing: {
    readonly provider: AccountProvider;
    readonly environmentId: EnvironmentId;
    readonly attempt: Attempt<never>;
  } | null;
  readonly readBack: {
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
    readonly attempt: Attempt<AccountReadBack>;
  } | null;
  readonly draft: AccountDraft | null;
  readonly poolOverride: boolean;
  readonly boundaryOverride: boolean;
  readonly confirming: Attempt<never> | null;
  readonly confirmed: ConfirmedAccount | null;
  readonly othersRevealed: boolean;
  readonly machines: Readonly<Partial<Record<EnvironmentId, MachineSignIn>>>;
  readonly reauth: ReauthPhase;
  readonly reauthAttempt: number;
}

export type AddAccountAction =
  | { readonly type: "selectProvider"; readonly provider: AccountProvider }
  | { readonly type: "selectMachine"; readonly environmentId: EnvironmentId }
  | { readonly type: "next" }
  | { readonly type: "back" }
  | { readonly type: "goToStep"; readonly step: number }
  | { readonly type: "retryPrepare" }
  | { readonly type: "prepared"; readonly signIn: PreparedSignIn }
  | {
      readonly type: "prepareFailed";
      readonly provider: AccountProvider;
      readonly environmentId: EnvironmentId;
      readonly message: string;
    }
  | { readonly type: "signedIn"; readonly signIn: SignInRef }
  | { readonly type: "retryReadBack" }
  | {
      readonly type: "readBackSucceeded";
      readonly environmentId: EnvironmentId;
      readonly readBack: AccountReadBack;
      readonly draft: AccountDraft;
    }
  | {
      readonly type: "readBackFailed";
      readonly environmentId: EnvironmentId;
      readonly instanceId: ProviderInstanceId;
      readonly message: string;
      /** The machine no longer has this instance, so it can only be replaced, not retried. Also sent when Confirm finds it gone. */
      readonly instanceGone?: boolean;
    }
  | { readonly type: "editDraft"; readonly patch: Partial<Omit<AccountDraft, "poolKey">> }
  | { readonly type: "selectPool"; readonly poolKey: AccountPoolKey }
  | { readonly type: "useDerivedPool" }
  | { readonly type: "overridePool" }
  | { readonly type: "overrideBoundary" }
  | { readonly type: "clearBoundaryOverride" }
  | { readonly type: "confirmStarted" }
  | {
      readonly type: "confirmed";
      readonly entry: AccountRegistryEntry;
      readonly signIn: SignInRef;
    }
  | { readonly type: "confirmFailed"; readonly message: string }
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
    kind: mode.kind,
    step: mode.kind === "signInElsewhere" ? ADD_ACCOUNT_STEPS.otherMachines : 0,
    provider: (mode.kind === "add" ? mode.provider : undefined) ?? "claudeAgent",
    environmentId: mode.kind === "signInAgain" ? mode.environmentId : (mode.environmentId ?? null),
    prepared: [],
    confirmedInstances: [],
    signedIn: [],
    preparing: null,
    readBack: null,
    draft: null,
    poolOverride: false,
    boundaryOverride: false,
    confirming: null,
    confirmed: null,
    othersRevealed: mode.kind === "signInElsewhere" && mode.boundaryOverride === true,
    machines: {},
    reauth: { phase: "signingIn" },
    reauthAttempt: 0,
  };
}

/** The sign-in this dialog prepared for the chosen provider and machine, if any. */
export function currentSignIn(state: AddAccountState): PreparedSignIn | null {
  return (
    state.prepared.find(
      (signIn) =>
        signIn.provider === state.provider && signIn.environmentId === state.environmentId,
    ) ?? null
  );
}

export function prepareStatus(
  state: AddAccountState,
): { readonly status: "idle" | "running" } | { readonly status: "failed"; message: string } {
  const preparing = state.preparing;
  if (
    preparing === null ||
    preparing.provider !== state.provider ||
    preparing.environmentId !== state.environmentId ||
    preparing.attempt.status === "done"
  )
    return { status: "idle" };
  return preparing.attempt;
}

/** True when Next on step 1 must ask the machine for a new sign-in folder. */
export function needsPrepare(state: AddAccountState): boolean {
  return currentSignIn(state) === null && prepareStatus(state).status !== "running";
}

export function currentReadBack(
  state: AddAccountState,
): { readonly status: "idle" } | Attempt<AccountReadBack> {
  const signIn = currentSignIn(state);
  if (signIn === null || state.readBack === null || !sameSignIn(state.readBack, signIn))
    return { status: "idle" };
  return state.readBack.attempt;
}

export function needsReadBack(state: AddAccountState): boolean {
  const readBack = currentReadBack(state);
  return readBack.status === "idle" || readBack.status === "failed";
}

interface ConfirmPlan {
  readonly poolMismatch: boolean;
  readonly outsideMachine: boolean;
  /** An override the owner accepted is in effect, so the action reads as a warning. */
  readonly overriding: boolean;
  readonly canConfirm: boolean;
  readonly label: string | null;
}

export function confirmPlan(state: AddAccountState): ConfirmPlan {
  const readBack = currentReadBack(state);
  if (readBack.status !== "done" || state.draft === null) {
    return {
      poolMismatch: false,
      outsideMachine: false,
      overriding: false,
      canConfirm: false,
      label: null,
    };
  }
  const poolMismatch =
    poolScopeOf(state.draft.poolKey) !== poolScopeOf(readBack.value.derivedPoolKey);
  const outsideMachine = readBack.value.machineVerdict === "outsideBoundary";
  const label = state.draft.label.trim();
  return {
    poolMismatch,
    outsideMachine,
    overriding: (poolMismatch && state.poolOverride) || (outsideMachine && state.boundaryOverride),
    canConfirm:
      (!poolMismatch || state.poolOverride) &&
      (!outsideMachine || state.boundaryOverride) &&
      label.length <= 40 &&
      state.confirming?.status !== "running",
    label: label.length === 0 ? null : label,
  };
}

/** True once the machine's own sign-in flow finished for this sign-in. */
export function isSignedIn(state: AddAccountState, signIn: SignInRef): boolean {
  return state.signedIn.some((done) => sameSignIn(done, signIn));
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

/** The machine a sign-in or read-back is running on at this point of the wizard, if any. */
export function runningEnvironmentId(state: AddAccountState): EnvironmentId | null {
  if (state.kind === "signInAgain") return state.environmentId;
  if (state.kind === "add" && (state.step === 1 || state.step === 2)) return state.environmentId;
  return null;
}

const sameRef = ({ environmentId, instanceId }: SignInRef): SignInRef => ({
  environmentId,
  instanceId,
});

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

function back(state: AddAccountState): AddAccountState {
  if (state.kind !== "add" || state.step === 0) return state;
  return { ...state, step: state.step - 1 };
}

export function addAccountReducer(
  state: AddAccountState,
  action: AddAccountAction,
): AddAccountState {
  switch (action.type) {
    case "selectProvider":
      return state.step === 0 ? { ...state, provider: action.provider } : state;
    case "selectMachine":
      return state.step === 0 ? { ...state, environmentId: action.environmentId } : state;
    case "next": {
      if (state.kind !== "add") return state;
      if (state.step === 0) {
        if (state.environmentId === null) return state;
        const reuse = currentSignIn(state) !== null;
        return {
          ...state,
          step: 1,
          preparing: reuse
            ? state.preparing
            : {
                provider: state.provider,
                environmentId: state.environmentId,
                attempt: { status: "running" },
              },
        };
      }
      if (state.step === 1) {
        const signIn = currentSignIn(state);
        if (signIn === null || !isSignedIn(state, signIn)) return state;
        const keep = currentReadBack(state).status === "done";
        return {
          ...state,
          step: 2,
          readBack: keep ? state.readBack : { ...sameRef(signIn), attempt: { status: "running" } },
        };
      }
      return state;
    }
    case "back":
      return back(state);
    case "goToStep":
      return state.kind === "add" && action.step >= 0 && action.step < state.step
        ? { ...state, step: action.step }
        : state;
    case "retryPrepare":
      if (state.environmentId === null || prepareStatus(state).status !== "failed") return state;
      return {
        ...state,
        preparing: {
          provider: state.provider,
          environmentId: state.environmentId,
          attempt: { status: "running" },
        },
      };
    case "prepared": {
      const next = addPrepared(state, action.signIn);
      const preparing = state.preparing;
      return preparing !== null &&
        preparing.provider === action.signIn.provider &&
        preparing.environmentId === action.signIn.environmentId
        ? { ...next, preparing: null }
        : next;
    }
    case "prepareFailed": {
      const preparing = state.preparing;
      if (
        preparing === null ||
        preparing.provider !== action.provider ||
        preparing.environmentId !== action.environmentId
      )
        return state;
      return {
        ...state,
        preparing: { ...preparing, attempt: { status: "failed", message: action.message } },
      };
    }
    case "signedIn":
      return isSignedIn(state, action.signIn)
        ? state
        : { ...state, signedIn: [...state.signedIn, sameRef(action.signIn)] };
    case "retryReadBack": {
      const signIn = currentSignIn(state);
      if (signIn === null || currentReadBack(state).status !== "failed") return state;
      return {
        ...state,
        readBack: { ...sameRef(signIn), attempt: { status: "running" } },
      };
    }
    case "readBackSucceeded": {
      if (
        state.readBack === null ||
        !sameSignIn(state.readBack, {
          environmentId: action.environmentId,
          instanceId: action.readBack.instanceId,
        })
      )
        return state;
      return {
        ...state,
        readBack: {
          environmentId: action.environmentId,
          instanceId: action.readBack.instanceId,
          attempt: { status: "done", value: action.readBack },
        },
        draft: action.draft,
        poolOverride: false,
        boundaryOverride: false,
        confirming: null,
      };
    }
    case "readBackFailed": {
      if (state.readBack === null || !sameSignIn(state.readBack, action)) return state;
      if (action.instanceGone) {
        const selected = currentSignIn(state);
        const dropped = {
          ...state,
          prepared: state.prepared.filter((signIn) => !sameSignIn(signIn, action)),
          signedIn: state.signedIn.filter((signIn) => !sameSignIn(signIn, action)),
          readBack: null,
          confirming: null,
        };
        // The user may have moved on to another machine's sign-in since this read-back began.
        if (selected === null || !sameSignIn(selected, action)) return dropped;
        return {
          ...dropped,
          step: Math.min(state.step, 1),
          preparing: {
            provider: selected.provider,
            environmentId: selected.environmentId,
            attempt: { status: "failed", message: action.message },
          },
        };
      }
      return {
        ...state,
        readBack: {
          environmentId: action.environmentId,
          instanceId: action.instanceId,
          attempt: { status: "failed", message: action.message },
        },
      };
    }
    case "editDraft":
      return state.draft === null
        ? state
        : { ...state, draft: { ...state.draft, ...action.patch } };
    case "selectPool":
      return state.draft === null
        ? state
        : { ...state, draft: { ...state.draft, poolKey: action.poolKey }, poolOverride: false };
    case "useDerivedPool": {
      const readBack = currentReadBack(state);
      if (state.draft === null || readBack.status !== "done") return state;
      return {
        ...state,
        draft: { ...state.draft, poolKey: readBack.value.derivedPoolKey },
        poolOverride: false,
      };
    }
    case "overridePool":
      return confirmPlan(state).poolMismatch ? { ...state, poolOverride: true } : state;
    case "overrideBoundary":
      return confirmPlan(state).outsideMachine ? { ...state, boundaryOverride: true } : state;
    case "clearBoundaryOverride":
      return state.boundaryOverride ? { ...state, boundaryOverride: false } : state;
    case "confirmStarted":
      return confirmPlan(state).canConfirm
        ? { ...state, confirming: { status: "running" } }
        : state;
    case "confirmed": {
      if (state.environmentId === null) return state;
      const plan = confirmPlan(state);
      return {
        ...state,
        step: ADD_ACCOUNT_STEPS.otherMachines,
        confirming: null,
        confirmedInstances: state.confirmedInstances.some((done) => sameSignIn(done, action.signIn))
          ? state.confirmedInstances
          : [...state.confirmedInstances, sameRef(action.signIn)],
        confirmed: {
          entry: action.entry,
          environmentId: state.environmentId,
          poolOverride: plan.poolMismatch && state.poolOverride,
          boundaryOverride: plan.outsideMachine && state.boundaryOverride,
        },
      };
    }
    case "confirmFailed":
      return state.confirming?.status === "running"
        ? { ...state, confirming: { status: "failed", message: action.message } }
        : state;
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
  resolve: MessageResolver = m,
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
  resolve: MessageResolver = m,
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
  resolve: MessageResolver = m,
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

/** The pools the Pool select offers: the fleet's pools for this provider plus the derived one. */
export function poolChoices(
  fleet: AccountFleet,
  provider: AccountProvider,
  derived: AccountPoolKey,
): ReadonlyArray<AccountPoolKey> {
  const keys = fleet.pools.filter((pool) => pool.provider === provider).map((pool) => pool.key);
  return keys.includes(derived) ? keys : [...keys, derived];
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

export function fleetAccount(fleet: AccountFleet, key: AccountKey): AccountFleetAccount | null {
  return fleet.accounts.find((account) => account.key === key) ?? null;
}

/** Step 3's starting values: the account's own when it is already known, else fresh defaults. */
export function suggestedDraft(
  readBack: AccountReadBack,
  fleet: AccountFleet,
  resolve: MessageResolver = m,
): AccountDraft {
  const known = fleetAccount(fleet, readBack.identity.accountKey) ?? readBack.registered;
  if (known !== null) {
    // An unnamed account keeps its translated default: an empty field confirms a null label.
    return {
      label: known.label ?? "",
      icon: known.icon,
      color: known.color,
      poolKey: effectivePoolKey(known),
    };
  }
  const scope = poolScopeOf(readBack.derivedPoolKey);
  return {
    label: defaultAccountLabel(
      scope,
      suggestAccountLabelOrdinal(fleet, scope, readBack.identity.provider),
      resolve,
    ),
    icon: scope === "work" ? "briefcase" : "house",
    color: pickUnusedAccountColor(fleet.accounts.map((account) => account.color)),
    poolKey: readBack.derivedPoolKey,
  };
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

/**
 * The other machines holding an account whose label, icon, colour or pool step 3 just changed,
 * so the edit reaches them as well; null when nothing changed or no other machine holds it.
 */
export function fanOutUpdate(
  known: AccountFleetAccount | null,
  entry: AccountRegistryEntry,
  confirmedOn: EnvironmentId,
) {
  if (known === null) return null;
  const environmentIds = [
    ...new Set(
      known.signIns
        .map((signIn) => signIn.environmentId)
        .filter((environmentId) => environmentId !== confirmedOn),
    ),
  ];
  const poolKey = effectivePoolKey(entry);
  const changed =
    known.label !== entry.label ||
    known.icon !== entry.icon ||
    known.color !== entry.color ||
    effectivePoolKey(known) !== poolKey;
  if (!changed || environmentIds.length === 0) return null;
  return {
    environmentIds,
    patch: {
      label: entry.label,
      icon: entry.icon,
      color: entry.color,
      poolKey,
      poolOverride: entry.poolOverride !== null,
    },
  };
}
