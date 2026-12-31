import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AccountRegistryError, type AccountProvider } from "@t3tools/contracts/accounts";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  derivedPoolKey,
  effectivePoolKey,
  poolScopeOf,
  type AccountFleet,
  type AccountFleetAccount,
} from "@t3tools/shared/accountRegistry";
import { part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react";
import { CircleCheckIcon, HourglassIcon, MonitorIcon, TriangleAlertIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import { useEffect, useReducer, useRef, useState, type ReactNode } from "react";

import { accountEnvironment } from "../../state/accounts";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { AccountSwatch } from "./AccountAppearancePicker";
import { AccountSignInPanel } from "./AccountSignInPanel";
import {
  accountDisplayLabel,
  addAccountReducer,
  fleetAccount,
  initialAddAccountState,
  instancesToDiscard,
  otherMachines,
  planDisplayName,
  poolDisplayName,
  signInNeedsOverride,
  type AddAccountAction,
  type AddAccountMode,
  type AddAccountState,
  type MachineChoice,
  type MachineSignIn,
} from "./addAccountDialog.logic";

export type { AddAccountMode } from "./addAccountDialog.logic";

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
  const [state, dispatch] = useReducer(addAccountReducer, mode, initialAddAccountState);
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
    return thrownErrorMessage(failure, resolve) ?? gt`Something went wrong. Try again.`;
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

  const account = fleetAccount(fleet, mode.accountKey);

  async function signInOn(environmentId: EnvironmentId, boundaryOverride: boolean) {
    if (account === null) return;
    dispatch({ type: "machineStarted", environmentId, boundaryOverride });
    const result = await prepare({ environmentId, input: { provider: account.provider } });
    if (result._tag === "Success") {
      if (closed.current || unmounted.current) {
        void discard({ environmentId, input: { instanceId: result.value.instanceId } });
        return;
      }
      dispatch({
        type: "machinePrepared",
        signIn: { environmentId, provider: account.provider, ...result.value },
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
    if (droppedStarted.current || mode.kind !== "signInElsewhere" || account === null) return;
    const environmentId = mode.environmentId;
    if (environmentId === undefined) return;
    droppedStarted.current = true;
    const split = otherMachines({
      fleet,
      accountKey: account.key,
      scope: poolScopeOf(derivedPoolKey(account)),
      machines,
    });
    const named = (list: ReadonlyArray<MachineChoice>) =>
      list.some((machine) => machine.environmentId === environmentId);
    if (named(split.offered)) void signInOn(environmentId, false);
    else if (named(split.outside) && mode.boundaryOverride === true) {
      void signInOn(environmentId, true);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the caller already named the machine, so its sign-in starts as the dialog opens instead of asking for that machine again
  useEffect(() => {
    if (open) startDropped();
  }, [open, startDropped]);

  async function finishOn(environmentId: EnvironmentId) {
    const machine = state.machines[environmentId];
    if (account === null || machine?.phase !== "signingIn") return;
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
    const sameAccount = back.value.identity.accountKey === account.key;
    dispatch({ type: "machineReadBack", environmentId, sameAccount });
    if (!sameAccount) return;
    const done = await confirm({
      environmentId,
      input: {
        instanceId,
        accountKey: account.key,
        label: account.label,
        icon: account.icon,
        color: account.color,
        poolKey: effectivePoolKey(account),
        poolOverride: account.poolOverride !== null,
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
    const entry = account ?? back.value.registered;
    if (entry === null) {
      dispatch({ type: "reauthFailed", message: gt`This account is no longer registered.` });
      return;
    }
    const existing = account?.signIns.find(
      (signIn) => signIn.environmentId === environmentId && signIn.instanceId === instanceId,
    );
    const done = await confirm({
      environmentId,
      input: {
        instanceId,
        accountKey,
        label: entry.label,
        icon: entry.icon,
        color: entry.color,
        poolKey: effectivePoolKey(entry),
        poolOverride: entry.poolOverride !== null,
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
  const accountLabel = account === null ? "" : accountDisplayLabel(account, fleet, resolve);
  const header =
    mode.kind === "signInAgain" ? (
      <WizardHeader
        title={gt`Sign in again · ${{ account: accountLabel }}`}
        description={gt`Sign in on ${{ machine: labelOf(mode.environmentId) }} with the same account.`}
      />
    ) : (
      <WizardHeader
        title={gt`Sign in on another machine · ${{ account: accountLabel }}`}
        description={gt`Each machine signs in on its own, into its own folder.`}
      />
    );

  let body: ReactNode;
  let footer: ReactNode;
  if (mode.kind === "signInAgain" && !connectedIds.has(mode.environmentId)) {
    body = (
      <p role="alert" className="flex items-center gap-2 text-sm text-warning-foreground">
        <TriangleAlertIcon aria-hidden className="size-4 shrink-0" />
        <T>
          <Var>{labelOf(mode.environmentId)}</Var> is not connected.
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
          account?.provider ?? (mode.accountKey.startsWith("codex:") ? "codex" : "claudeAgent")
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
    body = account ? (
      <OtherMachinesStep
        state={state}
        dispatch={dispatch}
        account={account}
        accountLabel={accountLabel}
        fleet={fleet}
        machines={[...machines, ...lostMachines]}
        connectedIds={connectedIds}
        locale={locale}
        onSignIn={(environmentId, boundaryOverride) =>
          void signInOn(environmentId, boundaryOverride)
        }
        onSignedIn={(environmentId) => void finishOn(environmentId)}
      />
    ) : null;
    footer = (
      <Button size="sm" onClick={close}>
        <T>Done</T>
      </Button>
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
  account,
  accountLabel,
  fleet,
  machines,
  connectedIds,
  locale,
  onSignIn,
  onSignedIn,
}: {
  readonly state: AddAccountState;
  readonly dispatch: (action: AddAccountAction) => void;
  readonly account: AccountFleetAccount;
  readonly accountLabel: string;
  readonly fleet: AccountFleet;
  readonly machines: ReadonlyArray<MachineChoice>;
  readonly connectedIds: ReadonlySet<EnvironmentId>;
  readonly locale: string;
  readonly onSignIn: (environmentId: EnvironmentId, boundaryOverride: boolean) => void;
  readonly onSignedIn: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const scope = poolScopeOf(derivedPoolKey(account));
  const split = otherMachines({ fleet, accountKey: account.key, scope, machines });
  const derivedPool = poolDisplayName(derivedPoolKey(account), account.provider, fleet, resolve);
  const plan = planDisplayName(account.provider, account.plan);
  const title = plan ? `${accountLabel} · ${plan}` : accountLabel;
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
              provider={account.provider}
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
        <AccountSwatch icon={account.icon} color={account.color} />
        <span className="font-medium">{title}</span>
      </div>
      <p className="text-xs text-muted-foreground">
        <T>
          Each machine signs in on its own, into its own folder. Threads only move to this account
          on machines where it is signed in.
        </T>
      </p>
      {split.signedIn.length > 0 || split.offered.length > 0 || split.unknown.length > 0 ? (
        <div className={machineList}>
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
