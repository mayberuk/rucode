import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { accountPoolPageModel } from "@t3tools/client-runtime/state/accountPoolPage";
import { readSubscriptionAgain } from "@t3tools/client-runtime/state/accountPools";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AccountPoolError,
  type AccountPoolEdit,
  type AccountPoolKey,
  type EnvironmentId,
} from "@t3tools/contracts";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { useMessages } from "gt-react";
import { useContext, useState, type ComponentProps } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { accountPoolCopy as copy } from "../../state/accountPoolCopy";
import { accountPools } from "../../state/accountPools";
import { accountEnvironment, useAccountFleet } from "../../state/accounts";
import { useAccountFleetWithReadings } from "../../state/accountSwitching";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { refreshUsageRead } from "../../state/usageInsights";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Empty, EmptyTitle } from "../ui/empty";
import { useReadTimedOut } from "../usage/UsageSpendView";
import { AddToAccountsDialog } from "./accountPools/add/AddToAccountsDialog";
import { AccountPoolsPage } from "./accountPools/page/AccountPoolsPage";
import { poolUse } from "./accountPools/page/poolUse.logic";
import type { EditState, PageModel, PageProps, Selection } from "./accountPools/page/presentation";
import { AddAccountDialog, type AddAccountMode } from "./AddAccountDialog";
import { accountDisplayLabel, fleetAccount } from "./addAccountDialog.logic";
import { accountPoolLabel } from "./ProjectDefaultsSettings.logic";

type Conversion = Parameters<PageProps["onConversion"]>[0];
type Outcome = {
  readonly state: EditState;
  readonly machines: ReadonlyArray<EnvironmentId>;
} | null;
type Attempt = NonNullable<Outcome> & { readonly action: () => Promise<Outcome> };

const isPoolError = Schema.is(AccountPoolError);
const commandOptions = { reportFailure: false, reportDefect: false };

function usePoolChanges() {
  const registry = useContext(RegistryContext);
  const undo = useAtomCommand(accountPools.undoConversion, commandOptions);
  const dismiss = useAtomCommand(accountPools.dismissNotice, commandOptions);
  const convertAgain = useAtomCommand(accountPools.convertAgain, commandOptions);
  const [attempt, setAttempt] = useState<Attempt | null>(null);

  const run = async (action: Attempt["action"]) => {
    setAttempt({ state: { _tag: "pending" }, machines: [], action });
    const outcome = await action();
    setAttempt(outcome && { ...outcome, action });
  };
  const retry = async (last: Attempt) => {
    if (last.state._tag !== "unknown") return run(last.action);
    // It may have been saved, so this reads what the machines hold instead of sending it twice.
    // A machine that went away never answers, so stop waiting and let the others be edited.
    await Promise.all(
      last.machines.map((id) =>
        Effect.runPromiseExit(
          readSubscriptionAgain(registry, accountPools.snapshot(id)).pipe(
            Effect.timeout("10 seconds"),
          ),
        ),
      ),
    );
    setAttempt((current) => (current === last ? null : current));
  };

  const edit = async (change: AccountPoolEdit): Promise<Outcome> => {
    const result = await Effect.runPromise(accountPools.edit(registry, change));
    if (result._tag === "saved") return null;
    return result._tag === "unknown"
      ? { state: { _tag: "unknown" }, machines: [result.environmentId] }
      : { state: { _tag: "failed", reason: result.reason }, machines: [] };
  };
  const convert = async (action: Conversion, only?: EnvironmentId): Promise<Outcome> => {
    const targets = registry.get(accountPools.fleetAtom).machines.flatMap((machine) => {
      const { environmentId, snapshot } = machine;
      if (typeof snapshot === "string" || (only && environmentId !== only)) return [];
      const { state, conversion } = snapshot;
      const applies =
        action === "convertAgain"
          ? state === "undone"
          : state === "ready" &&
            conversion?.dismissed === false &&
            (action === "dismiss" || conversion.canUndo);
      return applies ? [environmentId] : [];
    });
    const command = { undo, dismiss, convertAgain }[action];
    const results = await Promise.all(
      targets.map(async (environmentId) => ({
        environmentId,
        result: await command({ environmentId, input: {} }),
      })),
    );
    const unknown = results.filter(({ result }) => isAtomCommandOutcomeUnknown(result));
    if (unknown.length > 0)
      return {
        state: { _tag: "unknown" },
        machines: unknown.map(({ environmentId }) => environmentId),
      };
    for (const { result } of results) {
      if (result._tag === "Success") continue;
      const failure = squashAtomCommandFailure(result);
      const reason = isPoolError(failure) ? failure.reason : "failed";
      return { state: { _tag: "failed", reason }, machines: [] };
    }
    return null;
  };
  return {
    attempt,
    retry,
    onEdit: (change: AccountPoolEdit) => void run(() => edit(change)),
    onConversion: (action: Conversion, only?: EnvironmentId) =>
      void run(() => convert(action, only)),
  };
}

/** The page model as this client's pool, account and usage reads feed it. */
function usePoolsPageModel() {
  const minute = useNowMinute();
  const sync = useAtomValue(accountPools.fleetAtom);
  const { fleet, results } = useAccountFleet();
  const { usage, environmentIds } = useAccountFleetWithReadings();
  const readings: Parameters<typeof accountPoolPageModel>[0]["readings"] =
    usage.failedEnvironments.length > 0 && !usage.value
      ? { _tag: "failed" }
      : usage.pending && !usage.value
        ? { _tag: "loading" }
        : { _tag: "ready", values: usage.value ?? [] };
  const timedOut = useReadTimedOut(sync.state === "loading" || readings._tag === "loading");
  const [held, setHeld] = useState<{ reads: ReadonlyArray<unknown>; model: PageModel }>();
  const model = accountPoolPageModel({
    sync:
      timedOut && sync.state === "loading"
        ? { ...sync, state: sync.book ? "ready" : "failed" }
        : sync,
    now: DateTime.makeUnsafe(`${minute}:00.000Z`),
    ...(held ? { previous: held.model } : {}),
    readings: timedOut && readings._tag === "loading" ? { _tag: "failed" } : readings,
    signIns: fleet.accounts.flatMap((account) => account.signIns),
  });
  const reads = [sync, results, usage.asOf, minute];
  if (model.state._tag === "ready" && reads.some((read, index) => read !== held?.reads[index])) {
    setHeld({ reads, model });
  }
  return { model, environmentIds };
}

type AccountDialog =
  | ({ readonly kind: "add" } & Pick<
      ComponentProps<typeof AddToAccountsDialog>,
      "mode" | "poolId" | "provider"
    >)
  | AddAccountMode;

export function AccountsSettings() {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const minute = useNowMinute();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { isReady, environments } = useEnvironments();
  const { fleet, load, manageable, labelOf } = useAccountFleet();
  const { model, environmentIds } = usePoolsPageModel();
  const { attempt, retry, onEdit, onConversion } = usePoolChanges();
  const setMachineScope = useAtomCommand(accountEnvironment.setMachineScope);
  const shells = useQuietThreadShells();
  const projects = useProjects();
  const [selection, setSelection] = useState<Selection>(null);
  const [dialog, setDialog] = useState<AccountDialog | null>(null);
  const book = model.facts?.book ?? emptyPoolBook();
  const use = poolUse({
    book,
    shells,
    snapshots: load.snapshots,
    projects: projects.flatMap(({ environmentId, id }) => {
      const pools = environments.find((row) => row.environmentId === environmentId)?.serverConfig
        ?.settings.projectSettingsOverrides[id]?.accountPools;
      return pools ? [{ environmentId, projectId: id, pools }] : [];
    }),
  });
  const onAddAccount: PageProps["onAddAccount"] = (target) => {
    const { accountKey, environmentId, instanceId, poolId } = target;
    const account = accountKey && fleetAccount(fleet, accountKey);
    if (!account) {
      const provider = book.accounts.find((row) => row.key === accountKey)?.provider;
      setDialog({ kind: "add", ...(poolId && { poolId }), ...(provider && { provider }) });
    } else if (environmentId && instanceId) {
      setDialog({ kind: "signInAgain", accountKey, environmentId, instanceId });
    } else {
      setDialog({ kind: "signInElsewhere", accountKey, ...(environmentId && { environmentId }) });
    }
  };
  const onDialogOpenChange = (open: boolean) => {
    if (!open) setDialog(null);
  };
  return (
    <>
      {isReady && environments.length === 0 ? (
        <Empty>
          <EmptyTitle>{m(copy.addAccount.noMachine)}</EmptyTitle>
        </Empty>
      ) : (
        <AccountPoolsPage
          model={model}
          selection={selection}
          onSelect={setSelection}
          machineInfo={(id) => ({
            label: labelOf(id),
            threads: shells.filter((row) => row.environmentId === id && row.archivedAt === null)
              .length,
            scope: fleet.machines.find((row) => row.environmentId === id)?.machineScope ?? null,
            manageable: manageable.has(id),
          })}
          accountName={(key) => {
            const account = fleetAccount(fleet, key);
            return account ? accountDisplayLabel(account, fleet, m) : undefined;
          }}
          poolName={(id: AccountPoolKey) => {
            const provider = book.pools.find((row) => row.id === id)?.provider;
            return provider && accountPoolLabel(book, id, provider);
          }}
          poolImpact={use.ofPool}
          accountThreads={use.threadsOfAccount}
          when={(at) =>
            formatUpcomingTimestamp(
              DateTime.formatIso(at),
              timestampFormat,
              Date.parse(`${minute}:00.000Z`),
              undefined,
              m,
            )
          }
          editState={attempt?.state}
          onEdit={onEdit}
          onConversion={onConversion}
          signInsOn={(id) =>
            fleet.accounts.flatMap((account) =>
              account.signIns
                .filter(
                  (signIn) =>
                    signIn.environmentId === id &&
                    (signIn.status === "signedIn" || signIn.status === "expiring"),
                )
                .map((signIn) => ({ name: accountDisplayLabel(account, fleet, m), signIn })),
            )
          }
          onRetry={() => {
            if (attempt) return void retry(attempt);
            accountPools.refresh(registry);
            refreshUsageRead(environmentIds, { _tag: "accounts" });
          }}
          onAddAccount={onAddAccount}
          onNewPool={() => setDialog({ kind: "add", mode: "pool" })}
          onSetScope={(environmentId, scope) =>
            void setMachineScope({ environmentId, input: { scope } })
          }
        />
      )}
      {dialog === null ? null : dialog.kind === "add" ? (
        <AddToAccountsDialog {...dialog} open onOpenChange={onDialogOpenChange} />
      ) : (
        <AddAccountDialog open mode={dialog} fleet={fleet} onOpenChange={onDialogOpenChange} />
      )}
    </>
  );
}
