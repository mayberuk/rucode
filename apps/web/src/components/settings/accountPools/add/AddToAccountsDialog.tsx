import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { readSubscriptionAgain } from "@t3tools/client-runtime/state/accountPools";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { machineStateText } from "@t3tools/client-runtime/state/accountPoolText";
import { nextSignInStep } from "@t3tools/client-runtime/state/accountSignInSequence";
import { DEFAULT_KEEP, type PoolBookPool } from "@t3tools/contracts/accountPools";
import {
  AccountPoolKey,
  AccountRegistryError,
  type AccountKey,
  type AccountProvider,
  type AccountReadBack,
  type AccountRegistryEntry,
  type AccountRegistryErrorReason,
} from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { CircleCheckIcon } from "lucide-react";
import { useContext, useEffect, useId, useRef, useState, type CSSProperties } from "react";

import { environmentCatalog } from "../../../../connection/catalog";
import { useMediaQuery } from "../../../../hooks/useMediaQuery";
import { useStableCallback } from "../../../../hooks/useStableCallback";
import { useOwnerWindow } from "../../../../lib/ownerWindow";
import { randomUUID } from "../../../../lib/utils";
import { accountPoolCopy as copy } from "../../../../state/accountPoolCopy";
import { accountPools } from "../../../../state/accountPools";
import { accountEnvironment, useAccountFleet } from "../../../../state/accounts";
import { useAtomCommand } from "../../../../state/use-atom-command";
import { Button } from "../../../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../../ui/dialog";
import { planDisplayName } from "../../addAccountDialog.logic";
import { AccountSignInPanel } from "../../AccountSignInPanel";
import {
  AccountAdditionFields,
  Warning,
  type Machine,
  type PoolStatus,
} from "./AccountAdditionFields";
import { poolDisplayName, poolWarning, signInOwner } from "./addToAccountsDialog.logic";

type Props = {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly mode?: "account" | "pool";
  readonly poolId?: AccountPoolKey;
  readonly provider?: AccountProvider;
  readonly onPoolCreated?: (poolId: AccountPoolKey) => void;
};

type Target = { readonly environmentId: EnvironmentId; readonly instanceId: ProviderInstanceId };
type Sequence = ReturnType<typeof nextSignInStep>;
type SequenceEvent = Extract<Parameters<typeof nextSignInStep>[0], { sequence: Sequence }>["event"];
type Login = {
  readonly back: AccountReadBack;
  readonly name: string;
  readonly savedName: string | null;
};
type SignInView =
  | { readonly kind: "preparing" | "reading" | "saving" }
  | { readonly kind: "signIn"; readonly instanceId: ProviderInstanceId; readonly fresh?: boolean }
  | { readonly kind: "review"; readonly login: Login }
  | { readonly kind: "failed" | "unknown"; readonly retry: () => void };
type Run = {
  readonly sequence: Sequence;
  readonly machines: ReadonlyArray<Machine>;
  readonly offline: ReadonlySet<EnvironmentId>;
  readonly logins: ReadonlyMap<EnvironmentId, string>;
  readonly firstKey: AccountKey | null;
  readonly keptName: string | null;
  readonly view: SignInView;
};
const commandOptions = { reportFailure: false, reportDefect: false };
const isRegistryError = Schema.is(AccountRegistryError);

function useDialogViewport() {
  const small = useMediaQuery("max-sm");
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const owner = useOwnerWindow();
  const [viewport, setViewport] = useState<{ height: number; bottom: number }>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mobile Safari keeps the layout viewport behind its software keyboard
  useEffect(() => {
    const visual = small ? owner.visualViewport : null;
    if (!visual) return;
    const update = () =>
      setViewport({
        height: visual.height,
        bottom: Math.max(0, owner.innerHeight - visual.height - visual.offsetTop),
      });
    update();
    visual.addEventListener("resize", update);
    visual.addEventListener("scroll", update);
    return () => {
      visual.removeEventListener("resize", update);
      visual.removeEventListener("scroll", update);
    };
  }, [owner, small]);
  return {
    ...(small && viewport
      ? {
          "--add-viewport-height": `${viewport.height}px`,
          "--add-viewport-bottom": `${viewport.bottom}px`,
        }
      : {}),
    ...(reducedMotion ? { transitionDuration: "0s" } : {}),
  } as CSSProperties;
}

export function AddToAccountsDialog(props: Props) {
  return props.open ? <AddToAccountsWizard {...props} /> : null;
}

function AddToAccountsWizard({
  onOpenChange,
  mode = "account",
  poolId: initialPoolId,
  provider: initialProvider,
  onPoolCreated,
}: Props) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { enabled, fleet, manageable } = useAccountFleet();
  const { book, machines: poolMachines } = useAtomValue(accountPools.fleetAtom);
  const initialPool = book?.pools.find(({ id }) => id === initialPoolId);
  const [chosenProvider, setProvider] = useState<AccountProvider>();
  const provider = chosenProvider ?? initialPool?.provider ?? initialProvider ?? "claudeAgent";
  const [poolId, setPoolId] = useState<AccountPoolKey | null>(initialPoolId ?? null);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<ReadonlyArray<EnvironmentId> | null>(null);
  const [run, setRun] = useState<Run | null>(null);
  const [creatingPool, setCreatingPool] = useState(mode === "pool");
  const [created, setCreated] = useState<PoolBookPool | null>(null);
  const [emptyPool, setEmptyPool] = useState(false);
  const [poolStatus, setPoolStatus] = useState<PoolStatus>(null);
  const [newPoolId] = useState(() => AccountPoolKey.make(randomUUID()));
  const missingId = useId();
  const viewport = useDialogViewport();
  const prepare = useAtomCommand(accountEnvironment.prepareSignIn, commandOptions);
  const readBack = useAtomCommand(accountEnvironment.readBack, commandOptions);
  const confirm = useAtomCommand(accountEnvironment.confirm, commandOptions);
  const discard = useAtomCommand(accountEnvironment.discardSignIn, commandOptions);
  const save = useAtomCommand(accountPools.save, commandOptions);
  const reconnect = useAtomCommand(environmentCatalog.retryNow, commandOptions);
  const work = useRef<{ closed: boolean; busy: boolean; pending: Target | null }>({
    closed: false,
    busy: false,
    pending: null,
  });

  const available = new Set(
    enabled
      .filter((machine) => machine.connection.phase === "connected")
      .map((machine) => machine.environmentId),
  );
  const machines = enabled
    .filter(
      (machine) => !available.has(machine.environmentId) || manageable.has(machine.environmentId),
    )
    .map(({ environmentId, label }) => {
      const pooled = poolMachines.find((row) => row.environmentId === environmentId);
      const state = !available.has(environmentId)
        ? m(copy.addAccount.offline)
        : pooled
          ? (machineStateText(pooled, label, m)?.short ?? null)
          : null;
      return { environmentId, label, state };
    });
  const only = machines.length === 1 ? machines[0]!.environmentId : null;
  const selected = picked ?? (only !== null && available.has(only) ? [only] : []);
  const pools = [
    ...(book?.pools ?? []),
    ...(created && !book?.pools.some(({ id }) => id === created.id) ? [created] : []),
  ].filter((pool) => !pool.existence.removed && pool.provider === provider);
  const pool = pools.find(({ id }) => id === poolId) ?? null;
  const draftName = name.trim();
  const draftOwner =
    book?.accounts.find(
      (account) =>
        !account.existence.removed &&
        account.provider === provider &&
        account.settings.name === draftName,
    )?.owner ?? "personal";
  const draftWarning = poolWarning(draftOwner, pool, draftName || m(copy.page.account), m);
  const connectedSelected = selected.some((id) => available.has(id) && manageable.has(id));

  const discardPending = useStableCallback(() => {
    const pending = work.current.pending;
    if (pending === null) return;
    work.current.pending = null;
    const { environmentId, instanceId } = pending;
    void discard({ environmentId, input: { instanceId } });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving Settings discards the pending instance as closing the dialog would
  useEffect(() => {
    work.current.closed = false;
    return () => {
      work.current.closed = true;
      queueMicrotask(() => {
        if (work.current.closed) discardPending();
      });
    };
  }, [discardPending]);

  function close() {
    work.current.closed = true;
    discardPending();
    onOpenChange(false);
  }

  function transition(current: Run, event: SequenceEvent) {
    if (current.sequence._tag === "done") return current.sequence;
    return nextSignInStep({
      sequence: current.sequence,
      environmentId: current.sequence.mode.environmentId,
      event,
      fleet,
    });
  }

  // The sequence finishes an outside-boundary login only once it carries the override.
  function allowOutsideBoundary(current: Run): Run {
    const shown = { ...current, sequence: transition(current, { _tag: "revealOverride" }) };
    const event = { _tag: "setBoundaryOverride", boundaryOverride: true } as const;
    return { ...shown, sequence: transition(shown, event) };
  }

  function showFailure(
    current: Run,
    result: AtomCommandResult<unknown, unknown>,
    retry: () => void,
  ) {
    if (work.current.closed) return;
    const unknown = isAtomCommandOutcomeUnknown(result);
    setRun({ ...current, view: { kind: unknown ? "unknown" : "failed", retry } });
  }

  function retrySequence(current: Run, reason: AccountRegistryErrorReason) {
    const failed = transition(current, { _tag: "registryFailed", reason });
    return transition({ ...current, sequence: failed }, { _tag: "retry" });
  }

  async function prepareMachine(current: Run, environmentId: EnvironmentId) {
    if (work.current.busy || work.current.closed) return;
    work.current.busy = true;
    setRun({ ...current, view: { kind: "preparing" } });
    const result = await prepare({ environmentId, input: { provider } });
    work.current.busy = false;
    if (result._tag !== "Success") {
      showFailure(current, result, () => {
        if (isAtomCommandOutcomeUnknown(result)) {
          void checkPreparation(current, environmentId);
          return;
        }
        void prepareMachine(current, environmentId);
      });
      return;
    }
    const { instanceId } = result.value;
    if (work.current.closed) {
      void discard({ environmentId, input: { instanceId } });
      return;
    }
    work.current.pending = { environmentId, instanceId };
    setRun({
      ...current,
      sequence: transition(current, { _tag: "prepared", instanceId }),
      view: { kind: "signIn", instanceId },
    });
  }

  const advance = useStableCallback(function advanceSequence(current: Run): void {
    const next = current.sequence;
    if (work.current.closed) return;
    if (next._tag === "done") {
      setRun(current);
      return;
    }
    const { environmentId } = next.mode;
    if (!available.has(environmentId) || !manageable.has(environmentId)) {
      const failed = transition(current, { _tag: "registryFailed", reason: "probeFailed" });
      advanceSequence({
        ...current,
        sequence: transition({ ...current, sequence: failed }, { _tag: "skip" }),
        offline: new Set([...current.offline, environmentId]),
      });
      return;
    }
    void prepareMachine(current, environmentId);
  });

  async function readMachine(environmentId: EnvironmentId) {
    return Effect.runPromiseExit(
      readSubscriptionAgain(registry, accountEnvironment.snapshot(environmentId)).pipe(
        Effect.timeout("10 seconds"),
      ),
    );
  }

  // An unfinished preparation returns no instance to resume, so a reachable machine starts over.
  async function checkPreparation(current: Run, environmentId: EnvironmentId) {
    if (work.current.busy || work.current.closed) return;
    work.current.busy = true;
    setRun({ ...current, view: { kind: "reading" } });
    const res = await readMachine(environmentId);
    work.current.busy = false;
    if (work.current.closed) return;
    if (res._tag === "Failure") {
      setRun({
        ...current,
        view: { kind: "unknown", retry: () => void checkPreparation(current, environmentId) },
      });
      return;
    }
    void prepareMachine(current, environmentId);
  }

  function retryMachines() {
    for (const { environmentId } of enabled) {
      if (!available.has(environmentId)) void reconnect(environmentId);
    }
    registry.refresh(environmentCatalog.catalogAtom);
    accountPools.refresh(registry);
  }

  function start() {
    if (work.current.busy || !connectedSelected || draftName.length === 0) return;
    const chosen = machines.filter((machine) => selected.includes(machine.environmentId));
    const offline = new Set(
      chosen
        .filter(({ environmentId }) => !available.has(environmentId))
        .map(({ environmentId }) => environmentId),
    );
    advance({
      sequence: nextSignInStep({
        machines: chosen
          .filter(({ environmentId }) => !offline.has(environmentId))
          .map(({ environmentId }) => ({ _tag: "add", provider, environmentId })),
      }),
      machines: chosen,
      offline,
      logins: new Map(),
      firstKey: null,
      keptName: null,
      view: { kind: "preparing" },
    });
  }

  function finish(current: Run, target: Target, entry: AccountRegistryEntry, login: Login) {
    advance({
      ...current,
      firstKey: current.firstKey ?? entry.key,
      sequence: transition(current, { _tag: "confirmed", entry }),
      logins: new Map(current.logins).set(target.environmentId, entry.label ?? login.name),
    });
  }

  const finishRegistration = useStableCallback(async function saveMembership(
    current: Run,
    target: Target,
    login: Login,
    entry: AccountRegistryEntry,
    chosenPool: PoolBookPool | null,
    acceptedOwner: string | null,
  ): Promise<void> {
    if (work.current.closed) return;
    current = {
      ...current,
      firstKey: current.firstKey ?? entry.key,
      logins: new Map(current.logins).set(target.environmentId, entry.label ?? login.name),
    };
    const liveBook = registry.get(accountPools.fleetAtom).book;
    const livePool = chosenPool
      ? (liveBook?.pools.find(({ id }) => id === chosenPool.id) ??
        (created?.id === chosenPool.id ? created : null))
      : null;
    if (chosenPool && (!livePool || livePool.existence.removed)) {
      setRun({
        ...current,
        view: {
          kind: "failed",
          retry: () =>
            void saveMembership(current, target, login, entry, chosenPool, acceptedOwner),
        },
      });
      return;
    }
    if (!livePool || current.sequence.finished.some(({ accountKey }) => accountKey === entry.key)) {
      finish(current, target, entry, login);
      return;
    }
    const warning = poolWarning(signInOwner(login.back.identity), livePool, login.name, m);
    if (warning !== null && acceptedOwner !== livePool.settings.owner) {
      setRun({ ...current, view: { kind: "review", login } });
      return;
    }
    if (work.current.busy) return;
    work.current.busy = true;
    setRun({ ...current, view: { kind: "saving" } });
    const { environmentId } = target;
    const result = await save({
      environmentId,
      input: {
        edit: {
          _tag: "addMember",
          poolId: livePool.id,
          accountKey: entry.key,
          crossingAccepted: warning !== null,
        },
      },
    });
    work.current.busy = false;
    if (result._tag === "Success") {
      finish(current, target, entry, login);
      return;
    }
    showFailure(
      current,
      result,
      () => void saveMembership(current, target, login, entry, chosenPool, acceptedOwner),
    );
  });

  async function register(
    current: Run,
    target: Target,
    login: Login,
    separate: boolean,
    acceptedOwner: string | null,
  ): Promise<void> {
    if (work.current.closed || work.current.busy) return;
    const { back } = login;
    const { instanceId, environmentId } = target;
    const chosenPool = separate ? null : pool;
    const warning = poolWarning(signInOwner(back.identity), chosenPool, login.name, m);
    if (warning !== null && acceptedOwner !== chosenPool?.settings.owner) {
      setRun({ ...current, view: { kind: "review", login } });
      return;
    }
    if (work.current.pending === null) {
      const saved = back.registered;
      if (saved) void finishRegistration(current, target, login, saved, chosenPool, acceptedOwner);
      return;
    }
    const attempt =
      current.sequence._tag === "running" && current.sequence.step._tag === "confirm"
        ? current.sequence.step
        : null;
    if (attempt === null) return;
    if (back.machineVerdict === "outsideBoundary" && !attempt.boundaryOverride) return;
    if (login.savedName !== null && login.savedName !== draftName) {
      current = { ...current, keptName: login.savedName };
    }
    work.current.busy = true;
    setRun({ ...current, view: { kind: "saving" } });
    const result = await confirm({
      environmentId,
      input: {
        instanceId,
        accountKey: back.identity.accountKey,
        label: login.savedName ?? (separate ? null : draftName),
        icon: attempt.defaults.icon,
        color: attempt.defaults.color,
        poolKey: chosenPool && warning === null ? chosenPool.id : back.derivedPoolKey,
        poolOverride: false,
        boundaryOverride: attempt.boundaryOverride,
      },
    });
    work.current.busy = false;
    if (work.current.closed) return;
    if (result._tag === "Success") {
      work.current.pending = null;
      const savedLogin = { ...login, back: { ...back, registered: result.value } };
      void finishRegistration(current, target, savedLogin, result.value, chosenPool, acceptedOwner);
      return;
    }
    showFailure(current, result, () => {
      if (isAtomCommandOutcomeUnknown(result)) {
        void checkRegistration(current, target, login, chosenPool, acceptedOwner);
        return;
      }
      retryLogin(current, target, result);
    });
  }

  function retryLogin(
    current: Run,
    target: Target,
    result: Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>,
  ) {
    const error = squashAtomCommandFailure(result);
    if (isRegistryError(error)) {
      if (error.reason === "unknownInstance" || error.reason === "notPending") {
        work.current.pending = null;
        void prepareMachine(
          { ...current, sequence: retrySequence(current, error.reason) },
          target.environmentId,
        );
        return;
      }
      if (error.reason === "notSignedIn") {
        setRun({
          ...current,
          sequence: retrySequence(current, "notSignedIn"),
          view: { kind: "signIn", instanceId: target.instanceId, fresh: true },
        });
        return;
      }
    }
    void readIdentity(current, target);
  }

  async function checkRegistration(
    current: Run,
    target: Target,
    login: Login,
    chosenPool: PoolBookPool | null,
    acceptedOwner: string | null,
  ) {
    if (work.current.busy || work.current.closed) return;
    work.current.busy = true;
    setRun({ ...current, view: { kind: "reading" } });
    const res = await readMachine(target.environmentId);
    work.current.busy = false;
    if (work.current.closed) return;
    if (res._tag === "Failure") {
      setRun({
        ...current,
        view: {
          kind: "unknown",
          retry: () => void checkRegistration(current, target, login, chosenPool, acceptedOwner),
        },
      });
      return;
    }
    const key = login.back.identity.accountKey;
    const signedIn = res.value.signIns.some(
      ({ instanceId, accountKey }) => instanceId === target.instanceId && accountKey === key,
    );
    const entry = signedIn
      ? res.value.accounts.find(({ key: candidate }) => candidate === key)
      : undefined;
    if (entry) {
      work.current.pending = null;
      void finishRegistration(
        current,
        target,
        { ...login, back: { ...login.back, registered: entry } },
        entry,
        chosenPool,
        acceptedOwner,
      );
      return;
    }
    void readIdentity(current, target);
  }

  async function readIdentity(current: Run, target: Target): Promise<void> {
    if (work.current.closed || work.current.busy) return;
    const sequence =
      current.sequence._tag === "running" && current.sequence.step._tag === "confirm"
        ? retrySequence(current, "probeFailed")
        : transition(current, { _tag: "authSettled" });
    const reading = { ...current, sequence };
    work.current.busy = true;
    setRun({ ...reading, view: { kind: "reading" } });
    const { environmentId, instanceId } = target;
    const result = await readBack({ environmentId, input: { instanceId } });
    work.current.busy = false;
    if (work.current.closed) return;
    if (result._tag !== "Success") {
      showFailure(reading, result, () => retryLogin(reading, target, result));
      return;
    }
    const back = result.value;
    const registered = registry
      .get(accountPools.fleetAtom)
      .book?.accounts.find(
        ({ key, existence }) => key === back.identity.accountKey && !existence.removed,
      );
    const savedName =
      registered?.settings.name ||
      back.registered?.label ||
      (current.firstKey === back.identity.accountKey ? current.keptName : null);
    const plan = planDisplayName(provider, back.identity.plan);
    const owner = signInOwner(back.identity);
    const login = {
      back,
      savedName,
      name:
        savedName ||
        [owner === "personal" ? m(msg("Personal accounts")) : m(msg("Work org")), plan]
          .filter(Boolean)
          .join(" · "),
    };
    const next = {
      ...reading,
      sequence: transition(reading, { _tag: "readBack", readBack: back }),
    };
    if (
      back.machineVerdict === "outsideBoundary" ||
      (current.firstKey !== null && current.firstKey !== back.identity.accountKey)
    ) {
      setRun({ ...next, view: { kind: "review", login } });
      return;
    }
    void register(next, target, login, false, null);
  }

  function skip(current: Run) {
    if (work.current.closed || work.current.busy || current.sequence._tag === "done") return;
    discardPending();
    const failed = transition(current, { _tag: "registryFailed", reason: "probeFailed" });
    advance({
      ...current,
      sequence: transition({ ...current, sequence: failed }, { _tag: "skip" }),
    });
  }

  async function createPool() {
    if (work.current.closed || work.current.busy || !draftName) return;
    work.current.busy = true;
    setPoolStatus("saving");
    const result = await Effect.runPromise(
      accountPools.edit(registry, {
        _tag: "createPool",
        poolId: newPoolId,
        provider,
        name: draftName,
      }),
    );
    work.current.busy = false;
    if (work.current.closed) return;
    if (result._tag !== "saved") {
      setPoolStatus(result._tag === "unknown" ? "unknown" : "failed");
      return;
    }
    const stamp = { by: result.environmentId, at: 0 };
    setCreated({
      id: newPoolId,
      provider,
      existence: { removed: false, replacedBy: null, stamp },
      settings: {
        name: draftName,
        owner: null,
        switchAutomatically: true,
        keep: DEFAULT_KEEP,
        stamp,
      },
    });
    setPoolStatus(null);
    setPoolId(newPoolId);
    setEmptyPool(true);
    onPoolCreated?.(newPoolId);
  }

  const currentId = run && run.sequence._tag !== "done" ? run.sequence.mode.environmentId : null;
  const currentMachine = run?.machines.find(({ environmentId }) => environmentId === currentId);
  const signingIn = currentMachine && run?.view.kind === "signIn" ? run.view : null;
  const review = currentMachine && run?.view.kind === "review" ? run.view : null;
  const instanceId = signingIn?.instanceId ?? review?.login.back.instanceId;
  const target = currentId && instanceId ? { environmentId: currentId, instanceId } : null;
  const mismatch =
    review !== null &&
    run?.firstKey != null &&
    run.firstKey !== review.login.back.identity.accountKey;
  const outside = review?.login.back.machineVerdict === "outsideBoundary";
  const observedWarning =
    review && !mismatch
      ? poolWarning(signInOwner(review.login.back.identity), pool, review.login.name, m)
      : null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup
        style={viewport}
        className="max-sm:fixed max-sm:inset-x-0 max-sm:bottom-[var(--add-viewport-bottom,0px)] max-sm:max-h-[calc(var(--add-viewport-height,100dvh)-env(safe-area-inset-top))]"
      >
        <DialogHeader className="shrink-0">
          <DialogTitle dir="auto" className="me-6">
            {emptyPool
              ? created?.settings.name
              : creatingPool
                ? m(copy.page.newPool)
                : mismatch
                  ? m(msg("Different account"))
                  : run
                    ? m(copy.addAccount.signInTo(draftName))
                    : m(
                        copy.addAccount.addProviderAccount(
                          provider === "claudeAgent" ? "Claude" : "Codex",
                        ),
                      )}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel scrollFade={false} className="min-w-0 wrap-break-word">
          {emptyPool ? (
            <p className="text-sm text-muted-foreground">{m(copy.poolDetails.noAccounts)}</p>
          ) : run === null ? (
            <AccountAdditionFields
              provider={provider}
              setProvider={setProvider}
              creatingPool={creatingPool}
              poolStatus={poolStatus}
              name={name}
              setName={setName}
              poolId={poolId}
              pools={pools}
              pool={pool}
              setPoolId={setPoolId}
              draftWarning={draftWarning ? m(draftWarning) : null}
              machines={machines}
              available={available}
              selected={selected}
              toggleMachine={(environmentId, checked) =>
                setPicked(
                  checked
                    ? [...selected, environmentId]
                    : selected.filter((id) => id !== environmentId),
                )
              }
              retryMachines={retryMachines}
            />
          ) : (
            <div className="grid min-w-0 gap-4">
              {run.keptName !== null ? (
                <p role="status" className="text-sm">
                  {m(copy.addAccount.keptName(run.keptName))}
                </p>
              ) : null}
              {currentMachine ? (
                <section className="grid min-w-0 gap-3" aria-label={currentMachine.label}>
                  <h3 dir="auto" className="text-sm font-medium">
                    {currentMachine.label}
                  </h3>
                  {!available.has(currentMachine.environmentId) ? (
                    <p role="alert" className="text-sm">
                      {m(copy.addAccount.offline)}
                    </p>
                  ) : null}
                  {signingIn && target ? (
                    <AccountSignInPanel
                      key={`${target.environmentId}:${target.instanceId}`}
                      environmentId={target.environmentId}
                      environmentLabel={currentMachine.label}
                      instanceId={target.instanceId}
                      provider={provider}
                      homePath={null}
                      requireFreshFlow={signingIn.fresh ?? false}
                      cancelStartedFlowOnUnmount={false}
                      inSequence
                      allowStart={available.has(target.environmentId)}
                      onSignedIn={() => void readIdentity(run, target)}
                    />
                  ) : review ? (
                    <div className="grid gap-2">
                      {mismatch && target ? (
                        <>
                          <dl role="alert" className="grid gap-2 text-sm">
                            <div className="flex flex-wrap gap-x-2">
                              <dt className="text-muted-foreground">
                                <T>Signed in as</T>
                              </dt>
                              <dd dir="auto">{review.login.name}</dd>
                            </div>
                            <div className="flex flex-wrap gap-x-2">
                              <dt className="text-muted-foreground">{m(msg("Expected"))}</dt>
                              <dd dir="auto">{run.logins.values().next().value ?? draftName}</dd>
                            </div>
                          </dl>
                          <div className="flex flex-wrap gap-2">
                            <Button variant="outline" size="sm-touch" onClick={() => skip(run)}>
                              {m(copy.addAccount.skipMachine)}
                            </Button>
                            {!outside ? (
                              <Button
                                variant="outline"
                                size="sm-touch"
                                onClick={() => void register(run, target, review.login, true, null)}
                              >
                                <T>Use as a new account</T>
                              </Button>
                            ) : null}
                          </div>
                        </>
                      ) : (
                        <p dir="auto" className="text-sm">
                          {observedWarning && pool
                            ? m(copy.dialogs.addToPool(review.login.name, poolDisplayName(pool, m)))
                            : review.login.name}
                        </p>
                      )}
                      {outside ? (
                        <Warning>
                          {signInOwner(review.login.back.identity) === "personal"
                            ? gt`Its login would sit on work machines, where your employer may be able to read it. Work threads still never use it.`
                            : gt`Its login would sit in your personal home folder. Personal threads still never use it.`}
                        </Warning>
                      ) : null}
                      {observedWarning ? <Warning>{m(observedWarning)}</Warning> : null}
                    </div>
                  ) : run.view.kind === "failed" || run.view.kind === "unknown" ? (
                    <div className="grid justify-items-start gap-2">
                      <p role="alert" className="text-sm text-error-foreground">
                        {m(
                          run.view.kind === "unknown"
                            ? copy.errors.editOutcomeUnknown
                            : copy.errors.signInFailed,
                        )}
                      </p>
                      <Button variant="outline" onClick={run.view.retry}>
                        {run.view.kind === "unknown" ? <T>Check again</T> : m(copy.page.retry)}
                      </Button>
                    </div>
                  ) : (
                    <p role="status" className="text-sm text-muted-foreground">
                      {run.view.kind === "preparing" ? (
                        <T>Starting sign-in…</T>
                      ) : run.view.kind === "saving" ? (
                        <T>Saving…</T>
                      ) : (
                        <T>Reading the account…</T>
                      )}
                    </p>
                  )}
                </section>
              ) : null}
              <ul className="grid divide-y divide-border">
                {run.machines
                  .filter(({ environmentId }) => environmentId !== currentId)
                  .map(({ environmentId, label }) => {
                    const login = run.logins.get(environmentId);
                    return (
                      <li
                        key={environmentId}
                        className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2 text-sm"
                      >
                        <span dir="auto" className="min-w-0">
                          {label}
                        </span>
                        <span dir="auto" className="min-w-0 text-xs text-muted-foreground">
                          {login ? (
                            <span className="inline-flex items-baseline gap-1.5">
                              <CircleCheckIcon
                                aria-hidden
                                className="size-3.5 shrink-0 self-start"
                              />
                              <span className="sr-only">{m(msg("Signed in"))}</span>
                              <bdi>{login}</bdi>
                            </span>
                          ) : run.offline.has(environmentId) ? (
                            <>
                              <span>{m(copy.accountDetails.signIn)}</span>
                              {" · "}
                              <span>{m(copy.addAccount.whenBackOnline)}</span>
                            </>
                          ) : run.sequence.skipped.includes(environmentId) ? (
                            <T>Skipped</T>
                          ) : (
                            m(msg("Not signed in"))
                          )}
                        </span>
                      </li>
                    );
                  })}
              </ul>
            </div>
          )}
        </DialogPanel>
        <div className="shrink-0 max-sm:pb-safe">
          <DialogFooter
            variant="bare"
            className="max-sm:flex-row max-sm:flex-wrap max-sm:justify-end"
          >
            {emptyPool ? (
              <>
                <Button variant="ghost" onClick={close}>
                  {m(copy.dialogs.close)}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setEmptyPool(false);
                    setCreatingPool(false);
                    setName("");
                  }}
                >
                  {m(copy.page.add)}
                </Button>
              </>
            ) : run === null ? (
              <>
                {!creatingPool && (!draftName || !connectedSelected) ? (
                  <p id={missingId} className="me-auto self-center text-sm max-sm:w-full">
                    {m(draftName ? copy.addAccount.needsMachine : copy.addAccount.needsName)}
                  </p>
                ) : null}
                <Button variant="ghost" onClick={close}>
                  {m(copy.dialogs.cancel)}
                </Button>
                {creatingPool ? (
                  <Button
                    variant="secondary"
                    disabled={!draftName || poolStatus === "saving"}
                    onClick={() => void createPool()}
                  >
                    {poolStatus === "unknown" ? <T>Check again</T> : m(copy.dialogs.createPool)}
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    disabled={!draftName || !connectedSelected}
                    aria-describedby={missingId}
                    onClick={start}
                  >
                    {m(copy.accountDetails.signIn)}
                  </Button>
                )}
              </>
            ) : currentId === null ? (
              <Button variant="secondary" onClick={close}>
                <T>Done</T>
              </Button>
            ) : (
              <>
                {!mismatch &&
                (review ||
                  run.view.kind === "failed" ||
                  run.view.kind === "unknown" ||
                  signingIn ||
                  !available.has(currentId)) ? (
                  <Button variant="outline" onClick={() => skip(run)}>
                    {m(copy.addAccount.skipMachine)}
                  </Button>
                ) : null}
                {review && target && !mismatch ? (
                  <Button
                    variant="secondary"
                    onClick={() =>
                      void register(
                        outside ? allowOutsideBoundary(run) : run,
                        target,
                        review.login,
                        false,
                        pool?.settings.owner ?? null,
                      )
                    }
                  >
                    <T>Add anyway</T>
                  </Button>
                ) : null}
              </>
            )}
          </DialogFooter>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
