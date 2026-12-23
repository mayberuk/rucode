import { RegistryContext } from "@effect/atom-react";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AccountRegistryError,
  AuthProvidersManageScope,
  ProviderDriverKind,
  type AccountPoolKey,
  type AccountProvider,
  type AccountRegistryEntry,
  type EnvironmentId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  derivedPoolKey,
  effectivePoolKey,
  poolScopeOf,
  type AccountFleet,
} from "@t3tools/shared/accountRegistry";
import { part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  CircleCheckIcon,
  HourglassIcon,
  MonitorIcon,
  TriangleAlertIcon,
} from "lucide-react";
import * as Schema from "effect/Schema";
import { useContext, useEffect, useReducer, useRef, useState, type ReactNode } from "react";

import { m } from "../../i18n/messages";
import { accountEnvironment, updateAccountOnMachines } from "../../state/accounts";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from "../ui/wizard";
import { AccountAppearancePicker, AccountSwatch } from "./AccountAppearancePicker";
import { AccountSignInPanel } from "./AccountSignInPanel";
import {
  accountDisplayLabel,
  addAccountReducer,
  confirmPlan,
  currentReadBack,
  currentSignIn,
  fanOutUpdate,
  fleetAccount,
  initialAddAccountState,
  instancesToDiscard,
  isSignedIn,
  needsPrepare,
  needsReadBack,
  otherMachines,
  planDisplayName,
  poolChoices,
  poolDisplayName,
  prepareStatus,
  runningEnvironmentId,
  signInNeedsOverride,
  suggestedDraft,
  type AddAccountAction,
  type AddAccountMode,
  type AddAccountState,
  type MachineChoice,
  type MachineSignIn,
  type SignInRef,
} from "./addAccountDialog.logic";
import { providerClients } from "./providerDriverMeta";
import { OPTION_CARD_CLASS_NAME, ProviderOptionGrid } from "./ProviderOptionGrid";

export type { AddAccountMode } from "./addAccountDialog.logic";

const ACCOUNT_PROVIDER_OPTIONS = providerClients.definitions.filter(
  (option) => option.driverKind === "claudeAgent" || option.driverKind === "codex",
);
const providerName = (provider: AccountProvider) => (provider === "codex" ? "Codex" : "Claude");

function StatusLine({
  icon,
  children,
}: {
  readonly icon: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
      {icon}
      <span className="min-w-0">{children}</span>
    </p>
  );
}

const waitingIcon = <HourglassIcon aria-hidden className="size-3.5 shrink-0" />;
const doneIcon = <CircleCheckIcon aria-hidden className="size-3.5 shrink-0" />;

const isAccountRegistryError = Schema.is(AccountRegistryError);

function Failure({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <div className="grid gap-2">
      <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
        {message}
      </p>
      <Button size="sm" variant="outline" className="w-fit" onClick={onRetry}>
        <T>Try again</T>
      </Button>
    </div>
  );
}

export function AddAccountDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly mode: AddAccountMode;
  readonly fleet: AccountFleet;
}) {
  const [opening, setOpening] = useState(0);
  const [wasOpen, setWasOpen] = useState(props.open);
  if (props.open !== wasOpen) {
    setWasOpen(props.open);
    if (props.open) setOpening(opening + 1);
  }
  // Each opening starts a fresh wizard; it stays mounted while the dialog closes.
  return <AddAccountWizard key={opening} {...props} />;
}

function AddAccountWizard({
  open,
  onOpenChange,
  mode,
  fleet,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly mode: AddAccountMode;
  readonly fleet: AccountFleet;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const registry = useContext(RegistryContext);
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const manageable = useEnvironmentsWithScope(connected, AuthProvidersManageScope);
  const machines: MachineChoice[] = connected
    .filter((environment) => manageable.has(environment.environmentId))
    .map(({ environmentId, label }) => ({ environmentId, label }));
  const connectedIds = new Set(connected.map((environment) => environment.environmentId));
  const labelOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    environmentId;
  const [state, dispatch] = useReducer(
    addAccountReducer,
    mode.kind === "add" && mode.environmentId === undefined
      ? { ...mode, ...(machines[0] ? { environmentId: machines[0].environmentId } : {}) }
      : mode,
    initialAddAccountState,
  );
  const [fanOutFailed, setFanOutFailed] = useState<ReadonlyArray<EnvironmentId>>([]);
  const closed = useRef(false);
  const unmounted = useRef(false);

  const commands = { reportFailure: false, reportDefect: false };
  const prepare = useAtomCommand(accountEnvironment.prepareSignIn, commands);
  const readBack = useAtomCommand(accountEnvironment.readBack, commands);
  const confirm = useAtomCommand(accountEnvironment.confirm, commands);
  const discard = useAtomCommand(accountEnvironment.discardSignIn, commands);
  const resolveMismatch = useAtomCommand(accountEnvironment.resolveMismatch, commands);

  function failureMessage(result: AtomCommandResult<unknown, unknown>) {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
    const failure = squashAtomCommandFailure(result);
    return thrownErrorMessage(failure, m) ?? gt`Something went wrong. Try again.`;
  }

  function refusedFor(result: AtomCommandResult<unknown, unknown>, reason: string) {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return false;
    const failure = squashAtomCommandFailure(result);
    return isAccountRegistryError(failure) && failure.reason === reason;
  }

  const instanceIsGone = (result: AtomCommandResult<unknown, unknown>) =>
    refusedFor(result, "unknownInstance");

  const discardPending = useStableCallback(() => {
    for (const signIn of instancesToDiscard(state, connectedIds)) {
      void discard({
        environmentId: signIn.environmentId,
        input: { instanceId: signIn.instanceId },
      });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discards the machines' pending sign-ins when the wizard unmounts without Close, such as when Settings is left mid-sign-in
  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      if (!closed.current) discardPending();
    };
  }, [discardPending]);

  function close() {
    closed.current = true;
    discardPending();
    onOpenChange(false);
  }

  async function prepareOn(provider: AccountProvider, environmentId: EnvironmentId) {
    const result = await prepare({ environmentId, input: { provider } });
    if (result._tag === "Success") {
      if (closed.current || unmounted.current) {
        void discard({ environmentId, input: { instanceId: result.value.instanceId } });
        return;
      }
      dispatch({ type: "prepared", signIn: { environmentId, provider, ...result.value } });
      return;
    }
    const message = failureMessage(result);
    if (message !== null) dispatch({ type: "prepareFailed", provider, environmentId, message });
  }

  async function readCurrent(environmentId: EnvironmentId, instanceId: ProviderInstanceId) {
    const result = await readBack({ environmentId, input: { instanceId } });
    if (result._tag === "Success") {
      dispatch({
        type: "readBackSucceeded",
        environmentId,
        readBack: result.value,
        draft: suggestedDraft(result.value, fleet, resolve),
      });
      return;
    }
    const message = failureMessage(result);
    if (message !== null)
      dispatch({
        type: "readBackFailed",
        environmentId,
        instanceId,
        message,
        instanceGone: instanceIsGone(result),
      });
  }

  function next() {
    if (state.step === 0) {
      const environmentId = state.environmentId;
      if (
        environmentId === null ||
        !machines.some((machine) => machine.environmentId === environmentId)
      )
        return;
      const fresh = needsPrepare(state);
      dispatch({ type: "next" });
      if (fresh) void prepareOn(state.provider, environmentId);
      return;
    }
    const signIn = currentSignIn(state);
    if (state.step !== 1 || signIn === null || !isSignedIn(state, signIn)) return;
    const read = needsReadBack(state);
    dispatch({ type: "next" });
    if (read) void readCurrent(signIn.environmentId, signIn.instanceId);
  }

  async function addAccount() {
    const plan = confirmPlan(state);
    const signIn = currentSignIn(state);
    const back = currentReadBack(state);
    if (!plan.canConfirm || signIn === null || back.status !== "done" || state.draft === null)
      return;
    dispatch({ type: "confirmStarted" });
    const result = await confirm({
      environmentId: signIn.environmentId,
      input: {
        instanceId: signIn.instanceId,
        accountKey: back.value.identity.accountKey,
        label: plan.label,
        icon: state.draft.icon,
        color: state.draft.color,
        poolKey: state.draft.poolKey,
        poolOverride: plan.poolMismatch && state.poolOverride,
        boundaryOverride: plan.outsideMachine && state.boundaryOverride,
      },
    });
    if (result._tag !== "Success") {
      const message = failureMessage(result) ?? gt`Something went wrong. Try again.`;
      dispatch(
        instanceIsGone(result)
          ? {
              type: "readBackFailed",
              environmentId: signIn.environmentId,
              instanceId: signIn.instanceId,
              message,
              instanceGone: true,
            }
          : refusedFor(result, "outsideMachineBoundary")
            ? {
                type: "readBackFailed",
                environmentId: signIn.environmentId,
                instanceId: signIn.instanceId,
                message,
              }
            : { type: "confirmFailed", message },
      );
      return;
    }
    dispatch({
      type: "confirmed",
      entry: result.value,
      signIn: { environmentId: signIn.environmentId, instanceId: signIn.instanceId },
      poolOverride: plan.poolMismatch && state.poolOverride,
      boundaryOverride: plan.outsideMachine && state.boundaryOverride,
    });
    const fanOut = fanOutUpdate(
      fleetAccount(fleet, result.value.key),
      result.value,
      signIn.environmentId,
    );
    if (fanOut === null) return;
    const { failed } = await updateAccountOnMachines(registry, {
      accountKey: result.value.key,
      ...fanOut,
    });
    setFanOutFailed(failed);
  }

  const elsewhereAccount = mode.kind === "add" ? null : fleetAccount(fleet, mode.accountKey);
  const stepFourEntry: AccountRegistryEntry | null =
    state.confirmed?.entry ?? elsewhereAccount ?? null;

  async function signInOn(environmentId: EnvironmentId, boundaryOverride: boolean) {
    if (stepFourEntry === null) return;
    dispatch({ type: "machineStarted", environmentId, boundaryOverride });
    const result = await prepare({ environmentId, input: { provider: stepFourEntry.provider } });
    if (result._tag === "Success") {
      if (closed.current || unmounted.current) {
        void discard({ environmentId, input: { instanceId: result.value.instanceId } });
        return;
      }
      dispatch({
        type: "machinePrepared",
        signIn: { environmentId, provider: stepFourEntry.provider, ...result.value },
      });
      return;
    }
    dispatch({
      type: "machineFailed",
      environmentId,
      message: failureMessage(result) ?? gt`Something went wrong. Try again.`,
    });
  }

  const droppedStarted = useRef(false);
  const startDropped = useStableCallback(() => {
    if (droppedStarted.current || mode.kind !== "signInElsewhere" || stepFourEntry === null) return;
    const environmentId = mode.environmentId;
    if (environmentId === undefined) return;
    droppedStarted.current = true;
    const split = otherMachines({
      fleet,
      accountKey: stepFourEntry.key,
      scope: poolScopeOf(derivedPoolKey(stepFourEntry)),
      machines,
    });
    const named = (list: ReadonlyArray<MachineChoice>) =>
      list.some((machine) => machine.environmentId === environmentId);
    if (named(split.offered)) void signInOn(environmentId, false);
    else if (named(split.outside) && mode.boundaryOverride === true) {
      void signInOn(environmentId, true);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a canvas drop already named the machine, so its sign-in starts as the dialog opens instead of asking for that machine again
  useEffect(() => {
    if (open) startDropped();
  }, [open, startDropped]);

  async function finishOn(environmentId: EnvironmentId) {
    const machine = state.machines[environmentId];
    if (stepFourEntry === null || machine?.phase !== "signingIn") return;
    const { instanceId, boundaryOverride } = machine;
    dispatch({ type: "machineSignedIn", environmentId });
    const fail = (result: AtomCommandResult<unknown, unknown>) =>
      dispatch({
        type: "machineFailed",
        environmentId,
        message: failureMessage(result) ?? gt`Something went wrong. Try again.`,
        instanceGone: instanceIsGone(result),
      });
    const back = await readBack({ environmentId, input: { instanceId } });
    if (back._tag !== "Success") return fail(back);
    const sameAccount = back.value.identity.accountKey === stepFourEntry.key;
    dispatch({ type: "machineReadBack", environmentId, sameAccount });
    if (!sameAccount) return;
    const done = await confirm({
      environmentId,
      input: {
        instanceId,
        accountKey: stepFourEntry.key,
        label: stepFourEntry.label,
        icon: stepFourEntry.icon,
        color: stepFourEntry.color,
        poolKey: effectivePoolKey(stepFourEntry),
        poolOverride: stepFourEntry.poolOverride !== null,
        boundaryOverride,
      },
    });
    if (done._tag !== "Success") return fail(done);
    dispatch({ type: "machineConfirmed", environmentId, instanceId });
  }

  async function finishReauth() {
    if (mode.kind !== "signInAgain" || state.reauth.phase !== "signingIn") return;
    const { environmentId, instanceId, accountKey } = mode;
    dispatch({ type: "reauthSignedIn" });
    const fail = (result: AtomCommandResult<unknown, unknown>) => {
      const message = failureMessage(result);
      if (message !== null) dispatch({ type: "reauthFailed", message });
    };
    const back = await readBack({ environmentId, input: { instanceId } });
    if (back._tag !== "Success") return fail(back);
    const sameAccount = back.value.identity.accountKey === accountKey;
    dispatch({ type: "reauthReadBack", sameAccount });
    if (!sameAccount) return;
    const account = fleetAccount(fleet, accountKey) ?? back.value.registered;
    if (account === null) {
      dispatch({ type: "reauthFailed", message: gt`This account is no longer registered.` });
      return;
    }
    const existing = fleetAccount(fleet, accountKey)?.signIns.find(
      (signIn) => signIn.environmentId === environmentId && signIn.instanceId === instanceId,
    );
    const done = await confirm({
      environmentId,
      input: {
        instanceId,
        accountKey,
        label: account.label,
        icon: account.icon,
        color: account.color,
        poolKey: effectivePoolKey(account),
        poolOverride: account.poolOverride !== null,
        boundaryOverride: existing?.boundaryOverride ?? false,
      },
    });
    if (done._tag !== "Success") return fail(done);
    dispatch({ type: "reauthConfirmed" });
  }

  async function registerAsNewAccount() {
    if (mode.kind !== "signInAgain") return;
    dispatch({ type: "reauthResolving" });
    const result = await resolveMismatch({
      environmentId: mode.environmentId,
      input: { instanceId: mode.instanceId, resolution: "registerAsNew" },
    });
    if (result._tag === "Success") dispatch({ type: "reauthResolved" });
    else
      dispatch({
        type: "reauthFailed",
        message: failureMessage(result) ?? gt`Something went wrong. Try again.`,
      });
  }

  const lostMachines = [
    ...new Map(
      state.prepared
        .filter(
          (signIn) =>
            state.machines[signIn.environmentId]?.phase === "signingIn" &&
            !connectedIds.has(signIn.environmentId),
        )
        .map(({ environmentId }) => [
          environmentId,
          { environmentId, label: labelOf(environmentId) },
        ]),
    ).values(),
  ];
  const runningOn = runningEnvironmentId(state);
  const disconnected = runningOn !== null && !connectedIds.has(runningOn);
  const accountLabel = (entry: AccountRegistryEntry | null) => {
    if (entry === null) return "";
    const known = fleetAccount(fleet, entry.key);
    return entry.label ?? (known ? accountDisplayLabel(known, fleet, resolve) : "");
  };

  const steps = [gt`Provider`, gt`Sign in`, gt`Confirm`, gt`Other machines`];
  const header =
    mode.kind === "signInAgain" ? (
      <WizardHeader
        title={gt`Sign in again · ${{ account: accountLabel(elsewhereAccount) }}`}
        description={gt`Sign in on ${{ machine: labelOf(mode.environmentId) }} with the same account.`}
      />
    ) : mode.kind === "signInElsewhere" ? (
      <WizardHeader
        title={gt`Sign in on another machine · ${{ account: accountLabel(elsewhereAccount) }}`}
        description={gt`Each machine signs in on its own, into its own folder.`}
      />
    ) : (
      <WizardHeader
        title={gt`Add account`}
        description={gt`Sign in to Claude or Codex on one of your machines.`}
      >
        <WizardSteps
          steps={steps}
          currentStep={state.step}
          isStepDisabled={(index) => disconnected || index >= state.step}
          onStepChange={(step) => dispatch({ type: "goToStep", step })}
        />
      </WizardHeader>
    );

  let body: ReactNode;
  let footer: ReactNode;
  if (disconnected && runningOn !== null) {
    body = (
      <p role="alert" className="flex items-center gap-2 text-sm text-warning-foreground">
        <TriangleAlertIcon aria-hidden className="size-4 shrink-0" />
        <T>
          <Var>{labelOf(runningOn)}</Var> is not connected.
        </T>
      </p>
    );
    footer = (
      <Button size="sm" variant="ghost" onClick={close}>
        <T>Cancel</T>
      </Button>
    );
  } else if (mode.kind === "signInAgain") {
    body = (
      <ReauthBody
        state={state}
        dispatch={dispatch}
        mode={mode}
        provider={
          elsewhereAccount?.provider ??
          (mode.accountKey.startsWith("codex:") ? "codex" : "claudeAgent")
        }
        machineLabel={labelOf(mode.environmentId)}
        onSignedIn={() => void finishReauth()}
        onUseAsNew={() => void registerAsNewAccount()}
      />
    );
    const finished =
      state.reauth.phase === "signedInAgain" || state.reauth.phase === "registeredAsNew";
    footer = (
      <>
        <Button size="sm" variant="ghost" onClick={close}>
          <T>Cancel</T>
        </Button>
        <Button size="sm" disabled={!finished} onClick={close}>
          <T>Done</T>
        </Button>
      </>
    );
  } else {
    const plan = confirmPlan(state);
    body = (
      <>
        <div className={state.step === 0 ? "grid gap-5" : "hidden"}>
          <ProviderStep
            state={state}
            dispatch={dispatch}
            machines={machines}
            labelOf={labelOf}
            fleet={fleet}
          />
        </div>
        <div className={state.step === 1 ? "grid gap-4" : "hidden"}>
          <SignInStep
            state={state}
            labelOf={labelOf}
            onRetry={() => {
              if (state.environmentId === null) return;
              dispatch({ type: "retryPrepare" });
              void prepareOn(state.provider, state.environmentId);
            }}
            onSignedIn={(signIn) => dispatch({ type: "signedIn", signIn })}
          />
        </div>
        <div className={state.step === 2 ? "grid gap-5" : "hidden"}>
          <ConfirmStep
            state={state}
            dispatch={dispatch}
            fleet={fleet}
            labelOf={labelOf}
            onRetry={() => {
              const signIn = currentSignIn(state);
              if (signIn === null) return;
              dispatch({ type: "retryReadBack" });
              void readCurrent(signIn.environmentId, signIn.instanceId);
            }}
          />
        </div>
        <div className={state.step === 3 ? "grid gap-4" : "hidden"}>
          {stepFourEntry ? (
            <OtherMachinesStep
              state={state}
              dispatch={dispatch}
              entry={stepFourEntry}
              accountLabel={accountLabel(stepFourEntry)}
              fleet={fleet}
              machines={[...machines, ...lostMachines]}
              connectedIds={connectedIds}
              labelOf={labelOf}
              locale={locale}
              fanOutFailed={fanOutFailed}
              onSignIn={(environmentId, boundaryOverride) =>
                void signInOn(environmentId, boundaryOverride)
              }
              onSignedIn={(environmentId) => void finishOn(environmentId)}
            />
          ) : null}
        </div>
      </>
    );
    const back = (
      <Button size="sm" variant="outline" onClick={() => dispatch({ type: "back" })}>
        <T>Back</T>
      </Button>
    );
    const signIn = currentSignIn(state);
    footer =
      state.step === 0 ? (
        <>
          <Button size="sm" variant="ghost" onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            disabled={
              state.environmentId === null ||
              !machines.some((machine) => machine.environmentId === state.environmentId)
            }
            onClick={next}
          >
            <T>Next</T>
          </Button>
        </>
      ) : state.step === 1 ? (
        <>
          {back}
          <Button size="sm" disabled={signIn === null || !isSignedIn(state, signIn)} onClick={next}>
            <T>Next</T>
          </Button>
        </>
      ) : state.step === 2 ? (
        <>
          {back}
          {plan.overriding ? (
            <Button
              size="sm"
              variant="warning-outline"
              disabled={!plan.canConfirm}
              onClick={() => void addAccount()}
            >
              {plan.outsideMachine && state.boundaryOverride ? (
                <T>Sign in anyway</T>
              ) : (
                <T>Add anyway</T>
              )}
            </Button>
          ) : (
            <Button size="sm" disabled={!plan.canConfirm} onClick={() => void addAccount()}>
              <T>Add account</T>
            </Button>
          )}
        </>
      ) : (
        <>
          {mode.kind === "add" ? back : null}
          <Button size="sm" onClick={close}>
            <T>Done</T>
          </Button>
        </>
      );
  }

  return (
    <Dialog open={open} onOpenChange={(opened) => (opened ? onOpenChange(true) : close())}>
      <WizardPopup size="wide">
        {header}
        <WizardPanel>{body}</WizardPanel>
        <WizardFooter>{footer}</WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}

function ProviderStep({
  state,
  dispatch,
  machines,
  labelOf,
  fleet,
}: {
  readonly state: AddAccountState;
  readonly dispatch: (action: AddAccountAction) => void;
  readonly machines: ReadonlyArray<MachineChoice>;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly fleet: AccountFleet;
}) {
  const gt = useGT();
  const scopeLine = (environmentId: EnvironmentId) => {
    const scope = fleet.machines.find(
      (machine) => machine.environmentId === environmentId,
    )?.machineScope;
    return scope === "personal"
      ? gt`Personal accounts only`
      : scope === "work"
        ? gt`Work accounts only`
        : null;
  };
  return (
    <>
      <div className="grid gap-2">
        <span id="add-account-provider-label" className="text-sm font-medium">
          <T>Provider</T>
        </span>
        <ProviderOptionGrid
          aria-labelledby="add-account-provider-label"
          options={ACCOUNT_PROVIDER_OPTIONS}
          value={ProviderDriverKind.make(state.provider)}
          disabled={false}
          onValueChange={(value) => {
            if (value === "claudeAgent" || value === "codex")
              dispatch({ type: "selectProvider", provider: value });
          }}
        />
      </div>
      <div className="grid gap-2">
        <span id="add-account-machine-label" className="text-sm font-medium">
          <T>Machine</T>
        </span>
        {machines.length === 0 ? (
          <div role="status" className="grid gap-1 text-sm">
            <p className="text-foreground">
              <T>No machine here can add accounts.</T>
            </p>
            <p className="text-xs text-muted-foreground">
              <T>Connect a machine where this session can manage providers, then try again.</T>
            </p>
          </div>
        ) : (
          <RadioGroup
            aria-labelledby="add-account-machine-label"
            value={state.environmentId ?? ""}
            onValueChange={(value) => {
              const machine = machines.find((candidate) => candidate.environmentId === value);
              if (machine)
                dispatch({ type: "selectMachine", environmentId: machine.environmentId });
            }}
          >
            {machines.map((machine) => {
              const scope = scopeLine(machine.environmentId);
              return (
                <RadioPrimitive.Root
                  key={machine.environmentId}
                  value={machine.environmentId}
                  className={OPTION_CARD_CLASS_NAME}
                >
                  <MonitorIcon aria-hidden className="size-4 shrink-0" />
                  <span className="flex min-w-0 flex-1 items-baseline gap-2">
                    <span className="truncate text-sm font-medium text-foreground">
                      {machine.label}
                    </span>
                    {scope ? (
                      <span className="truncate text-xs text-muted-foreground">{scope}</span>
                    ) : null}
                  </span>
                  <RadioPrimitive.Indicator
                    className="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
                    aria-hidden
                  >
                    <CheckIcon className="size-3.5 shrink-0" />
                  </RadioPrimitive.Indicator>
                </RadioPrimitive.Root>
              );
            })}
          </RadioGroup>
        )}
      </div>
      {state.environmentId !== null && machines.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>
            Next makes a new folder for this sign-in on <Var>{labelOf(state.environmentId)}</Var>.
          </T>
        </p>
      ) : null}
    </>
  );
}

function SignInStep({
  state,
  labelOf,
  onRetry,
  onSignedIn,
}: {
  readonly state: AddAccountState;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly onRetry: () => void;
  readonly onSignedIn: (signIn: SignInRef) => void;
}) {
  const signIn = currentSignIn(state);
  const preparing = prepareStatus(state);
  if (state.step < 1 || state.environmentId === null) return null;
  if (signIn === null) {
    return preparing.status === "failed" ? (
      <Failure message={preparing.message} onRetry={onRetry} />
    ) : (
      <StatusLine icon={waitingIcon}>
        <T>
          Starting sign-in on <Var>{labelOf(state.environmentId)}</Var>…
        </T>
      </StatusLine>
    );
  }
  return (
    <AccountSignInPanel
      key={`${signIn.environmentId}:${signIn.instanceId}`}
      environmentId={signIn.environmentId}
      environmentLabel={labelOf(signIn.environmentId)}
      instanceId={signIn.instanceId}
      provider={signIn.provider}
      homePath={signIn.homePath}
      requireFreshFlow={false}
      cancelStartedFlowOnUnmount={false}
      onSignedIn={() =>
        onSignedIn({ environmentId: signIn.environmentId, instanceId: signIn.instanceId })
      }
    />
  );
}

function ConfirmStep({
  state,
  dispatch,
  fleet,
  labelOf,
  onRetry,
}: {
  readonly state: AddAccountState;
  readonly dispatch: (action: AddAccountAction) => void;
  readonly fleet: AccountFleet;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const back = currentReadBack(state);
  if (back.status === "idle") return null;
  if (back.status === "running")
    return (
      <StatusLine icon={waitingIcon}>
        <T>Reading the account…</T>
      </StatusLine>
    );
  if (back.status === "failed") return <Failure message={back.message} onRetry={onRetry} />;
  const draft = state.draft;
  if (draft === null) return null;
  const { identity, derivedPoolKey } = back.value;
  const provider = identity.provider;
  const plan = confirmPlan(state);
  const poolName = (poolKey: AccountPoolKey) => poolDisplayName(poolKey, provider, fleet, resolve);
  const chosenPool = poolName(draft.poolKey);
  const derivedPool = poolName(derivedPoolKey);
  const personal = poolScopeOf(derivedPoolKey) === "personal";
  const plansWord = planDisplayName(provider, identity.plan);
  const known = fleetAccount(fleet, identity.accountKey);
  const colorUsers = new Map(
    fleet.accounts
      .filter((account) => account.key !== identity.accountKey)
      .map((account) => [account.color, accountDisplayLabel(account, fleet, resolve)] as const),
  );
  const machine = state.environmentId === null ? "" : labelOf(state.environmentId);
  const confirming = state.confirming;
  const poolOverridden = plan.poolMismatch && state.poolOverride;

  return (
    <>
      <div className="flex items-center gap-3 rounded-lg bg-card px-3 py-3 ring-1 ring-black/5 dark:bg-white/3 dark:ring-white/5">
        <AccountSwatch icon={draft.icon} color={draft.color} size="lg" />
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">
            {plansWord ? `${providerName(provider)} · ${plansWord}` : providerName(provider)}
          </p>
          <p className="truncate text-xs text-muted-foreground">
            {personal ? <T>Personal account</T> : <T>Work org</T>}
          </p>
        </div>
      </div>
      <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-x-6 gap-y-3">
        <label htmlFor="add-account-label" className="text-xs text-muted-foreground">
          <T>Label</T>
        </label>
        <div className="w-56 max-w-full">
          <Input
            id="add-account-label"
            size="sm"
            autoComplete="off"
            maxLength={40}
            value={draft.label}
            placeholder={known ? accountDisplayLabel(known, fleet, resolve) : undefined}
            onChange={(event) =>
              dispatch({ type: "editDraft", patch: { label: event.target.value } })
            }
          />
        </div>
        <AccountAppearancePicker
          icon={draft.icon}
          color={draft.color}
          colorUsers={colorUsers}
          onIconChange={(icon) => dispatch({ type: "editDraft", patch: { icon } })}
          onColorChange={(color) => dispatch({ type: "editDraft", patch: { color } })}
        />
        <span id="add-account-pool-label" className="text-xs text-muted-foreground">
          <T>Pool</T>
        </span>
        <div className="w-56 max-w-full">
          <Select
            value={draft.poolKey}
            onValueChange={(value) => {
              const poolKey = poolChoices(fleet, provider, derivedPoolKey).find(
                (candidate) => candidate === value,
              );
              if (poolKey) dispatch({ type: "selectPool", poolKey });
            }}
          >
            <SelectTrigger size="sm" aria-labelledby="add-account-pool-label">
              <SelectValue>{chosenPool}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {poolChoices(fleet, provider, derivedPoolKey).map((poolKey) => (
                <SelectItem key={poolKey} value={poolKey}>
                  {poolName(poolKey)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </div>
      {plan.poolMismatch ? (
        <Alert variant="warning">
          <TriangleAlertIcon />
          <AlertTitle>
            {personal ? <T>This is a personal account</T> : <T>This is a work account</T>}
          </AlertTitle>
          <AlertDescription>
            <span>
              {state.poolOverride
                ? personal
                  ? gt`Work threads could then move onto this personal account, taking their history with them.`
                  : gt`Personal threads could then move onto this work account, taking their history with them.`
                : personal
                  ? gt`${{ pool: chosenPool }} only holds work accounts, so threads never move between work and personal sign-ins.`
                  : gt`${{ pool: chosenPool }} only holds personal accounts, so threads never move between work and personal sign-ins.`}
            </span>
            <span className="flex flex-wrap gap-2">
              <Button
                size="xs"
                variant="outline"
                onClick={() => dispatch({ type: "useDerivedPool" })}
              >
                <T>
                  Use <Var>{derivedPool}</Var>
                </T>
              </Button>
              {state.poolOverride ? null : (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => dispatch({ type: "overridePool" })}
                >
                  <T>
                    Add to <Var>{chosenPool}</Var> anyway…
                  </T>
                </Button>
              )}
            </span>
          </AlertDescription>
        </Alert>
      ) : null}
      {plan.outsideMachine ? (
        <Alert variant="warning">
          <TriangleAlertIcon />
          <AlertTitle>
            {personal
              ? gt`${{ machine }} holds work accounts only`
              : gt`${{ machine }} holds personal accounts only`}
          </AlertTitle>
          <AlertDescription>
            {state.boundaryOverride ? (
              <>
                <span>
                  {personal
                    ? poolOverridden
                      ? gt`Its login would sit on work machines, where your employer may be able to read it.`
                      : gt`Its login would sit on work machines, where your employer may be able to read it. Work threads still never use it.`
                    : poolOverridden
                      ? gt`Its login would sit in your personal home folder.`
                      : gt`Its login would sit in your personal home folder. Personal threads still never use it.`}
                </span>
                <span>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => dispatch({ type: "clearBoundaryOverride" })}
                  >
                    <T>Undo</T>
                  </Button>
                </span>
              </>
            ) : (
              <>
                <span>
                  {personal
                    ? gt`This personal account is not added there.`
                    : gt`This work account is not added there.`}
                </span>
                <span>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => dispatch({ type: "overrideBoundary" })}
                  >
                    <T>Sign in anyway…</T>
                  </Button>
                </span>
              </>
            )}
          </AlertDescription>
        </Alert>
      ) : null}
      {confirming?.status === "failed" ? (
        <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
          {confirming.message}
        </p>
      ) : null}
    </>
  );
}

function MachineRow({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex items-center gap-3 px-3 py-2.5 sm:px-4">
      <MonitorIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-sm font-medium">{label}</span>
      {children}
    </div>
  );
}

const machineList =
  "rounded-xl border border-border/60 bg-card/40 shadow-xs/5 *:not-first:border-t *:not-first:border-border/50";

function OtherMachinesStep({
  state,
  dispatch,
  entry,
  accountLabel,
  fleet,
  machines,
  connectedIds,
  labelOf,
  locale,
  fanOutFailed,
  onSignIn,
  onSignedIn,
}: {
  readonly state: AddAccountState;
  readonly dispatch: (action: AddAccountAction) => void;
  readonly entry: AccountRegistryEntry;
  readonly accountLabel: string;
  readonly fleet: AccountFleet;
  readonly machines: ReadonlyArray<MachineChoice>;
  readonly connectedIds: ReadonlySet<EnvironmentId>;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly locale: string;
  readonly fanOutFailed: ReadonlyArray<EnvironmentId>;
  readonly onSignIn: (environmentId: EnvironmentId, boundaryOverride: boolean) => void;
  readonly onSignedIn: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const confirmedOn = state.confirmed?.environmentId ?? null;
  const scope = poolScopeOf(derivedPoolKey(entry));
  const split = otherMachines({
    fleet,
    accountKey: entry.key,
    scope,
    machines: machines.filter((machine) => machine.environmentId !== confirmedOn),
  });
  const pool = poolDisplayName(effectivePoolKey(entry), entry.provider, fleet, resolve);
  const derivedPool = poolDisplayName(derivedPoolKey(entry), entry.provider, fleet, resolve);
  const plan = planDisplayName(entry.provider, entry.plan);
  const title = plan ? `${accountLabel} · ${plan}` : accountLabel;
  const overridden =
    state.confirmed !== null && (state.confirmed.poolOverride || state.confirmed.boundaryOverride);
  const list = (names: ReadonlyArray<MachineChoice>) =>
    new Intl.ListFormat(locale, { type: "conjunction" }).format(names.map((name) => name.label));
  const personal = scope === "personal";

  const row = (machine: MachineChoice, policy: "offered" | "outside" | "unknown") => {
    const outside = policy === "outside";
    const running: MachineSignIn | undefined = state.machines[machine.environmentId];
    const signIn = signInNeedsOverride(running, outside) ? undefined : running;
    const reachable = connectedIds.has(machine.environmentId);
    const policyKnown = policy !== "unknown";
    const retry =
      policyKnown && (signIn?.phase === "failed" || signIn?.phase === "differentAccount") ? (
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            dispatch({
              type: "machineRetry",
              environmentId: machine.environmentId,
              policyKnown,
              outside,
            })
          }
        >
          <T>Try again</T>
        </Button>
      ) : null;
    const status =
      signIn === undefined ? (
        policyKnown ? (
          <Button
            size="xs"
            variant={outside ? "warning-outline" : "outline"}
            aria-label={
              outside
                ? gt`Sign in on ${{ machine: machine.label }} anyway`
                : gt`Sign in on ${{ machine: machine.label }}`
            }
            onClick={() => onSignIn(machine.environmentId, outside)}
          >
            {outside ? <T>Sign in anyway</T> : <T>Sign in</T>}
          </Button>
        ) : null
      ) : signIn.phase === "signedIn" ? (
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {doneIcon}
          <T>Signed in just now</T>
        </span>
      ) : signIn.phase === "differentAccount" ? (
        <span className="flex items-center gap-2 text-xs text-warning-foreground">
          <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
          <span>
            <T>Signed in to a different account</T>
          </span>
          {retry}
        </span>
      ) : signIn.phase === "failed" ? (
        retry
      ) : signIn.phase === "preparing" ? (
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {waitingIcon}
          <T>Starting sign-in…</T>
        </span>
      ) : signIn.phase === "signingIn" ? (
        reachable ? null : (
          <p role="alert" className="flex items-center gap-2 text-xs text-warning-foreground">
            <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
            <T>
              <Var>{machine.label}</Var> is not connected.
            </T>
          </p>
        )
      ) : (
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {waitingIcon}
          <T>Reading the account…</T>
        </span>
      );
    return (
      <div key={machine.environmentId}>
        <MachineRow label={machine.label}>
          {policyKnown ? (
            status
          ) : (
            <div className="grid justify-items-end gap-1">
              {status}
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {waitingIcon}
                <T>Account policy not loaded yet</T>
              </span>
            </div>
          )}
        </MachineRow>
        {signIn?.phase === "failed" ? (
          <p role="alert" className="px-3 pb-2.5 text-xs text-destructive sm:px-4">
            {signIn.message}
          </p>
        ) : null}
        {signIn?.phase === "signingIn" && reachable ? (
          <div className="px-3 pb-3 sm:px-4">
            <AccountSignInPanel
              key={`${machine.environmentId}:${signIn.instanceId}:${signIn.attempt}`}
              environmentId={machine.environmentId}
              environmentLabel={machine.label}
              instanceId={signIn.instanceId}
              provider={entry.provider}
              homePath={null}
              requireFreshFlow={signIn.attempt > 0}
              cancelStartedFlowOnUnmount={false}
              allowStart={policyKnown}
              onSignedIn={() => onSignedIn(machine.environmentId)}
            />
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <AccountSwatch icon={entry.icon} color={entry.color} />
        <span className="font-medium">{title}</span>
        {state.confirmed ? (
          <span className="text-muted-foreground">
            <T>
              added to <Var>{pool}</Var>
            </T>
          </span>
        ) : null}
        {overridden ? (
          <span className="inline-flex items-center gap-1 text-xs text-warning-foreground">
            <TriangleAlertIcon aria-hidden className="size-3.5" />
            <T>Override</T>
          </span>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        <T>
          Each machine signs in on its own, into its own folder. Threads only move to this account
          on machines where it is signed in.
        </T>
      </p>
      {confirmedOn !== null ||
      split.signedIn.length > 0 ||
      split.offered.length > 0 ||
      split.unknown.length > 0 ? (
        <div className={machineList}>
          {confirmedOn !== null ? (
            <MachineRow label={labelOf(confirmedOn)}>
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {doneIcon}
                <T>Signed in just now</T>
              </span>
            </MachineRow>
          ) : null}
          {split.signedIn.map((machine) => (
            <MachineRow key={machine.environmentId} label={machine.label}>
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {doneIcon}
                <T>Signed in</T>
              </span>
            </MachineRow>
          ))}
          {[
            ...split.offered.map((machine) => row(machine, "offered")),
            ...split.unknown.map((machine) => row(machine, "unknown")),
          ]}
        </div>
      ) : null}
      {split.outside.length > 0 && !state.othersRevealed ? (
        <div className="flex flex-col items-start gap-1">
          <p className="text-xs text-muted-foreground">
            {personal
              ? gt`${plural(
                  { count: split.outside.length },
                  {
                    one: part`${{ machines: list(split.outside) }} holds work accounts only, so ${{ pool: derivedPool }} is not offered there.`,
                    other: part`${{ machines: list(split.outside) }} hold work accounts only, so ${{ pool: derivedPool }} is not offered there.`,
                  },
                )}`
              : gt`${plural(
                  { count: split.outside.length },
                  {
                    one: part`${{ machines: list(split.outside) }} holds personal accounts only, so ${{ pool: derivedPool }} is not offered there.`,
                    other: part`${{ machines: list(split.outside) }} hold personal accounts only, so ${{ pool: derivedPool }} is not offered there.`,
                  },
                )}`}
          </p>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => dispatch({ type: "revealOtherMachines" })}
          >
            <T>Sign in there anyway…</T>
          </Button>
        </div>
      ) : null}
      {split.outside.length > 0 && state.othersRevealed ? (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-warning-foreground">
            {personal
              ? gt`Its login would sit on work machines, where your employer may be able to read it. Work threads still never use it.`
              : gt`Its login would sit in your personal home folder. Personal threads still never use it.`}
          </p>
          <div className={machineList}>
            {split.outside.map((machine) => row(machine, "outside"))}
          </div>
        </div>
      ) : null}
      {fanOutFailed.length > 0 ? (
        <p role="alert" className="text-xs text-warning-foreground">
          {gt`${{ machines: list(fanOutFailed.map((environmentId) => ({ environmentId, label: labelOf(environmentId) }))) }} did not take the new label, icon, colour or pool.`}
        </p>
      ) : null}
    </>
  );
}

function ReauthBody({
  state,
  dispatch,
  mode,
  provider,
  machineLabel,
  onSignedIn,
  onUseAsNew,
}: {
  readonly state: AddAccountState;
  readonly dispatch: (action: AddAccountAction) => void;
  readonly mode: Extract<AddAccountMode, { kind: "signInAgain" }>;
  readonly provider: AccountProvider;
  readonly machineLabel: string;
  readonly onSignedIn: () => void;
  readonly onUseAsNew: () => void;
}) {
  const reauth = state.reauth;
  switch (reauth.phase) {
    case "signingIn":
      return (
        <AccountSignInPanel
          key={state.reauthAttempt}
          environmentId={mode.environmentId}
          environmentLabel={machineLabel}
          instanceId={mode.instanceId}
          provider={provider}
          homePath={null}
          requireFreshFlow
          cancelStartedFlowOnUnmount
          onSignedIn={onSignedIn}
        />
      );
    case "reading":
    case "confirming":
      return (
        <StatusLine icon={waitingIcon}>
          <T>Reading the account…</T>
        </StatusLine>
      );
    case "resolving":
      return (
        <StatusLine icon={waitingIcon}>
          <T>Adding the new account…</T>
        </StatusLine>
      );
    case "signedInAgain":
      return (
        <StatusLine icon={doneIcon}>
          <T>Signed in again</T>
        </StatusLine>
      );
    case "registeredAsNew":
      return (
        <StatusLine icon={doneIcon}>
          <T>Added as a new account</T>
        </StatusLine>
      );
    case "differentAccount":
      return (
        <Alert variant="warning">
          <TriangleAlertIcon />
          <AlertTitle>
            <T>This is a different account</T>
          </AlertTitle>
          <AlertDescription>
            <span>
              <T>
                The login on <Var>{machineLabel}</Var> belongs to another account.
              </T>
            </span>
            <span className="flex flex-wrap gap-2">
              <Button size="xs" variant="outline" onClick={onUseAsNew}>
                <T>Use as a new account</T>
              </Button>
              <Button size="xs" variant="ghost" onClick={() => dispatch({ type: "reauthRetry" })}>
                <T>Try again</T>
              </Button>
            </span>
          </AlertDescription>
        </Alert>
      );
    case "failed":
      return <Failure message={reauth.message} onRetry={() => dispatch({ type: "reauthRetry" })} />;
  }
}
