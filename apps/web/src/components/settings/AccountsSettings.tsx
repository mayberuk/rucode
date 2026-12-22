import { RegistryContext, useAtom, useAtomRefresh } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AccountFleetCommands, renamePoolEverywhere } from "@t3tools/client-runtime/state/accounts";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  type AccountColor,
  type AccountKey,
  type AccountSwitchingSettings,
  type UsageAccountReading,
  type EnvironmentId,
  type AccountIconName,
  type AccountPoolKey,
  type MachineAccountScope,
} from "@t3tools/contracts";
import {
  collectAccountAttention,
  derivedPoolKey,
  poolScopeOf,
  type AccountAttentionItem,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetSignIn,
} from "@t3tools/shared/accountRegistry";
import {
  expectedPoolMoves,
  newThreadAccount,
  poolSwitchingState,
} from "@t3tools/shared/accountSwitching";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  EllipsisIcon,
  HourglassIcon,
  MonitorIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  TriangleAlertIcon,
  UsersRoundIcon,
} from "lucide-react";
import { useContext, useState, type ReactNode } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { m } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { accountEnvironment, updateAccountOnMachines, useAccountFleet } from "../../state/accounts";
import { useQuietThreadShells } from "../../state/entities";
import { useAccountFleetWithReadings } from "../../state/accountSwitching";
import type { EnvironmentPresentation } from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { ClaudeAI, OpenAI } from "../Icons";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Input } from "../ui/input";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { AccountAppearancePicker, AccountSwatch } from "./AccountAppearancePicker";
import { AddAccountDialog, type AddAccountMode } from "./AddAccountDialog";
import { accountDisplayLabel, planDisplayName, poolDisplayName } from "./addAccountDialog.logic";
import {
  accountRowStatus,
  accountTitle,
  attentionCopy,
  environmentsHolding,
  fleetPageState,
  hasOverride,
  machineAccountCount,
  movePatch,
  moveTargets,
  poolGroups,
  type MachineSnapshotResult,
  type PoolGroup,
  accountSwitchingLine,
  poolLine,
} from "./accountsSettings.logic";
import {
  ACCOUNTS_PATH,
  switchingRulesOpenAtom,
  useAccountsExpanded,
  useAccountsView,
  useSwitchingRulesSource,
} from "./accountsSettingsView";
import { AccountsCanvas, type CanvasMachine } from "./AccountsCanvas";
import type { CanvasFocus } from "./accountsCanvas.logic";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { SwitchingRulesPanel } from "./SwitchingRulesPanel";

function renamePoolOnMachines(
  registry: AtomRegistry.AtomRegistry,
  input: Parameters<typeof renamePoolEverywhere>[0],
) {
  return Effect.runPromise(
    renamePoolEverywhere(input).pipe(
      Effect.provideService(AccountFleetCommands, {
        update: accountEnvironment.update,
        renamePool: accountEnvironment.renamePool,
      }),
      Effect.provideService(AtomRegistry.AtomRegistry, registry),
    ),
  );
}

function useCommandFailure() {
  const gt = useGT();
  return (result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
    return (
      thrownErrorMessage(squashAtomCommandFailure(result), m) ??
      gt`Something went wrong. Try again.`
    );
  };
}

/** Reports a fan-out edit that some machines did not take, naming them in one message. */
function useFanOutReport(labelOf: (environmentId: EnvironmentId) => string) {
  const gt = useGT();
  const locale = useLocale();
  return (failed: ReadonlyArray<EnvironmentId>) => {
    if (failed.length === 0) return;
    const machines = new Intl.ListFormat(locale, { type: "conjunction" }).format(
      failed.map(labelOf),
    );
    toastManager.add({
      type: "error",
      title: gt`Not changed on every machine`,
      description: gt`${{ machines }} did not take the change.`,
    });
  };
}

/** The Add account button in the Settings header, the page's one primary action. */
export function AccountsHeaderAction() {
  const { fleet } = useAccountFleet();
  const [open, setOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useAtom(switchingRulesOpenAtom);
  const { view, narrow, setView } = useAccountsView();
  const { setExpanded } = useAccountsExpanded(ACCOUNTS_PATH);
  const gt = useGT();
  return (
    <>
      <Button
        size="xs"
        variant="ghost"
        aria-expanded={rulesOpen}
        onClick={() => setRulesOpen(!rulesOpen)}
      >
        <SlidersHorizontalIcon className="size-3.5" />
        <span className="max-sm:sr-only">
          <T>Switching rules</T>
        </span>
      </Button>
      {narrow ? null : (
        <ToggleGroup
          aria-label={gt`Show accounts as`}
          variant="segmented"
          value={[view]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === "canvas" || value === "list") setView(value);
            if (value === "list") setExpanded(false);
          }}
        >
          <Toggle value="canvas">
            <T>Canvas</T>
          </Toggle>
          <Toggle value="list">
            <T>List</T>
          </Toggle>
        </ToggleGroup>
      )}
      <Button size="xs" onClick={() => setOpen(true)}>
        <PlusIcon className="size-3.5" />
        <T>Add account</T>
      </Button>
      <AddAccountDialog open={open} onOpenChange={setOpen} mode={{ kind: "add" }} fleet={fleet} />
    </>
  );
}

export function AccountsSettings() {
  const gt = useGT();
  const resolve = useMessages();
  const { enabled, results, load, fleet, manageable, labelOf, connected } = useAccountFleet();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const now = DateTime.makeUnsafe(`${nowMinute}:00Z`);
  const [dialog, setDialog] = useState<{ open: boolean; mode: AddAccountMode }>({
    open: false,
    mode: { kind: "add" },
  });
  const openDialog = (mode: AddAccountMode) => setDialog({ open: true, mode });
  const state = fleetPageState(load, connected.length);
  const attention = state === "ready" ? collectAccountAttention(fleet, now) : [];
  const groups = poolGroups(fleet, resolve);
  const [rulesOpen, setRulesOpen] = useAtom(switchingRulesOpenAtom);
  const rules = useSwitchingRulesSource().settings;
  const { readings } = useAccountFleetWithReadings();
  const when = (at: DateTime.Utc) =>
    formatDayAwareTimestamp(
      DateTime.formatIso(at),
      timestampFormat,
      DateTime.toEpochMillis(now),
      undefined,
      resolve,
    );
  const { view } = useAccountsView();
  const { expanded, setExpanded } = useAccountsExpanded(ACCOUNTS_PATH);
  const [selection, setSelection] = useState<CanvasFocus | null>(null);
  const shells = useQuietThreadShells();
  const dialogElement = (
    <AddAccountDialog
      open={dialog.open}
      onOpenChange={(open) => setDialog((current) => ({ ...current, open }))}
      mode={dialog.mode}
      fleet={fleet}
    />
  );

  // Every branch renders the dialog in this one slot, so a branch change never remounts the wizard.
  const withDialog = (content: ReactNode) => (
    <>
      {content}
      {dialogElement}
    </>
  );

  if (view === "canvas" && state !== "empty" && state !== "noMachines") {
    const machines = enabled.map((environment): CanvasMachine => {
      const result =
        results.find((candidate) => candidate.environmentId === environment.environmentId)
          ?.result ?? null;
      return {
        environmentId: environment.environmentId,
        label: environment.label,
        runningThreads: shells.filter(
          (shell) =>
            shell.environmentId === environment.environmentId &&
            threadRuntimeIsActive(shell.runtime),
        ).length,
        load:
          result === null
            ? { kind: "disconnected" }
            : result._tag === "Failure"
              ? { kind: "failed", reason: formatEnvironmentQueryError(result.cause, resolve) }
              : result._tag === "Initial"
                ? { kind: "loading" }
                : { kind: "ready" },
      };
    });
    const accountAttention = collectAccountAttention(fleet, now);
    return withDialog(
      state === "loading" ? (
        <CanvasSkeleton />
      ) : (
        <AccountsCanvas
          fleet={fleet}
          groups={groups}
          machines={machines}
          manageable={manageable}
          readings={readings}
          rules={rules}
          now={now}
          when={when}
          selection={selection}
          onSelect={setSelection}
          rulesOpen={rulesOpen}
          onOpenRules={() => setRulesOpen(true)}
          onCloseRules={() => setRulesOpen(false)}
          onOpenDialog={openDialog}
          expanded={expanded}
          onExpandedChange={setExpanded}
          inspector={
            rulesOpen ? (
              <SwitchingRulesPanel onClose={() => setRulesOpen(false)} />
            ) : (
              <CanvasOverview
                attention={accountAttention}
                fleet={fleet}
                now={now}
                when={when}
                labelOf={labelOf}
                rules={rules}
                onSelect={setSelection}
                onOpenRules={() => setRulesOpen(true)}
              />
            )
          }
        />
      ),
    );
  }

  return withDialog(
    <div className="relative flex min-h-0 flex-1">
      <AccountsPageContainer>
        {state === "loading" ? (
          <SettingsSection title={gt`Accounts`} hideTitle>
            <div role="status" aria-label={gt`Loading accounts`} className="grid gap-3 px-4 py-3">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
            </div>
          </SettingsSection>
        ) : null}
        {state === "empty" || state === "noMachines" ? (
          <Empty className="min-h-52">
            <EmptyMedia variant="icon">
              <UsersRoundIcon />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>
                {state === "empty" ? <T>No accounts yet</T> : <T>No machine connected</T>}
              </EmptyTitle>
              <EmptyDescription>
                {state === "empty"
                  ? gt`Sign in to Claude or Codex on one of your machines.`
                  : gt`Connect a machine to see its Claude and Codex accounts.`}
              </EmptyDescription>
            </EmptyHeader>
            {state === "empty" ? (
              <EmptyContent>
                <Button size="sm" variant="outline" onClick={() => openDialog({ kind: "add" })}>
                  <PlusIcon className="size-3.5" />
                  <T>Add account</T>
                </Button>
              </EmptyContent>
            ) : null}
          </Empty>
        ) : null}
        {attention.length > 0 ? (
          <SettingsSection title={gt`Needs attention`}>
            {attention.map((item) => (
              <AttentionRow
                key={`${item.environmentId}:${item.instanceId}`}
                item={item}
                fleet={fleet}
                now={now}
                when={when}
                machine={labelOf(item.environmentId)}
                canManage={manageable.has(item.environmentId)}
                onOpenDialog={openDialog}
              />
            ))}
          </SettingsSection>
        ) : null}
        {state !== "loading" && enabled.length > 0 ? (
          <SettingsSection title={gt`Machines`}>
            {enabled.map((environment) => (
              <MachineRow
                key={environment.environmentId}
                environment={environment}
                result={
                  results.find((result) => result.environmentId === environment.environmentId)
                    ?.result ?? null
                }
                count={machineAccountCount(fleet, environment.environmentId)}
                canManage={manageable.has(environment.environmentId)}
              />
            ))}
          </SettingsSection>
        ) : null}
        {state === "ready" && groups.every((group) => group.accounts.length < 2) ? (
          <p className="px-3 text-xs text-muted-foreground sm:px-4">
            <T>Nothing switches until a pool has a second account.</T>
          </p>
        ) : null}
        {state === "ready"
          ? groups.map((group) => (
              <PoolSection
                key={group.key}
                group={group}
                fleet={fleet}
                groups={groups}
                now={now}
                holders={environmentsHolding(load.snapshots, { poolKey: group.key })}
                accountHolders={(account) =>
                  environmentsHolding(load.snapshots, { accountKey: account.key })
                }
                manageable={manageable}
                labelOf={labelOf}
                onOpenDialog={openDialog}
                rules={rules}
                readings={readings}
                when={when}
              />
            ))
          : null}
      </AccountsPageContainer>
      {rulesOpen ? <SwitchingRulesPanel onClose={() => setRulesOpen(false)} /> : null}
    </div>,
  );
}

/**
 * The settings page frame without its scope sentence: the page spans every machine, so a
 * project or machine picker would only mislead.
 */
function AccountsPageContainer({ children }: { readonly children: ReactNode }) {
  return (
    <div
      className="topbar-scroll-fade scrollbar-gutter-both min-w-0 flex-1 overflow-y-auto"
      data-settings-page-scroll
    >
      <WorkspacePageContainer width="readable" className="gap-8">
        {children}
      </WorkspacePageContainer>
    </div>
  );
}

function CanvasSkeleton() {
  const gt = useGT();
  return (
    <div className="relative flex min-h-0 flex-1">
      <div
        role="status"
        aria-label={gt`Loading accounts`}
        className="relative grid min-w-0 flex-1 grid-cols-[11rem_13.5rem] content-center justify-center gap-x-40 gap-y-4 bg-background/50 p-8"
      >
        <Skeleton className="h-11" />
        <Skeleton className="row-span-2 h-40" />
        <Skeleton className="h-11" />
        <Skeleton className="h-11" />
        <Skeleton className="h-28" />
      </div>
      <aside className="w-80 shrink-0 border-s bg-background px-4 pt-3.5">
        <Skeleton className="h-4 w-32" />
      </aside>
    </div>
  );
}

const overviewRow =
  "flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:hover:bg-white/[0.08]";

function CanvasOverview({
  attention,
  fleet,
  now,
  when,
  labelOf,
  rules,
  onSelect,
  onOpenRules,
}: {
  readonly attention: ReadonlyArray<AccountAttentionItem>;
  readonly fleet: AccountFleet;
  readonly now: DateTime.Utc;
  readonly when: (at: DateTime.Utc) => string;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly rules: AccountSwitchingSettings | null;
  readonly onSelect: (focus: CanvasFocus) => void;
  readonly onOpenRules: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const items = attention.flatMap((item) => {
    const account = fleet.accounts.find((candidate) => candidate.key === item.accountKey);
    if (account === undefined) return [];
    const label = accountDisplayLabel(account, fleet, resolve);
    const machine = labelOf(item.environmentId);
    const mismatchKind =
      account.signIns.find(
        (signIn) =>
          signIn.environmentId === item.environmentId && signIn.instanceId === item.instanceId,
      )?.mismatchKind ?? null;
    const copy = attentionCopy(item, { account: label, machine, mismatchKind, now, when }, resolve);
    return [
      {
        item,
        title: copy.title,
        detail:
          item.kind === "mismatch" ? gt`Threads there can't use ${{ account: label }}.` : machine,
      },
    ];
  });
  return (
    <aside
      aria-label={gt`Overview`}
      className="flex w-80 shrink-0 flex-col overflow-y-auto overscroll-contain border-s bg-background text-xs"
    >
      {items.length > 0 ? (
        <section className="px-4 pt-3.5 pb-3">
          <h4 className="mb-1.5 flex items-center gap-1.5 font-medium text-muted-foreground">
            <T>Needs attention</T>{" "}
            <span className="font-normal tabular-nums">· {items.length}</span>
          </h4>
          <div className="-mx-2.5 flex flex-col">
            {items.map(({ item, title, detail }) => (
              <button
                key={`${item.environmentId}:${item.instanceId}`}
                type="button"
                className={overviewRow}
                onClick={() =>
                  onSelect(
                    item.kind === "mismatch"
                      ? { kind: "machine", environmentId: item.environmentId }
                      : { kind: "account", accountKey: item.accountKey },
                  )
                }
              >
                {item.kind === "expiring" ? (
                  <ClockIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
                ) : (
                  <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-foreground/90">
                    {title}
                  </span>
                  <span className="block truncate text-muted-foreground">{detail}</span>
                </span>
                <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            ))}
          </div>
        </section>
      ) : null}
      <div className={cn("px-4 py-1.5", items.length > 0 && "border-t border-border/60")}>
        <div className="-mx-2.5">
          <button type="button" className={overviewRow} onClick={onOpenRules}>
            <SlidersHorizontalIcon
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-foreground/90">
                <T>Switching rules</T>
              </span>
              {rules === null ? null : (
                <span className="block truncate text-muted-foreground">
                  {rules.automatic
                    ? gt`Move at ${{ percent: rules.moveAtFiveHourLeftPercent }}% left · compact over ${{ tokens: Math.round(rules.compactOverTokens / 1000) }}k`
                    : gt`Automatic switching is off`}
                </span>
              )}
            </span>
            <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        </div>
      </div>
    </aside>
  );
}

function StatusText({
  attention,
  icon,
  children,
}: {
  readonly attention: boolean;
  readonly icon?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <span
      className={
        attention
          ? "inline-flex items-center gap-1.5 text-warning-foreground"
          : "inline-flex items-center gap-1.5 text-muted-foreground"
      }
    >
      {icon}
      {children}
    </span>
  );
}

function AttentionRow({
  item,
  fleet,
  now,
  when,
  machine,
  canManage,
  onOpenDialog,
}: {
  readonly item: AccountAttentionItem;
  readonly fleet: AccountFleet;
  readonly now: DateTime.Utc;
  readonly when: (at: DateTime.Utc) => string;
  readonly machine: string;
  readonly canManage: boolean;
  readonly onOpenDialog: (mode: AddAccountMode) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const failureOf = useCommandFailure();
  const recheck = useAtomCommand(accountEnvironment.recheck, { reportFailure: false });
  const resolveMismatch = useAtomCommand(accountEnvironment.resolveMismatch, {
    reportFailure: false,
  });
  const [reviewOpen, setReviewOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const account = fleet.accounts.find((candidate) => candidate.key === item.accountKey);
  if (!account) return null;
  const signIn = account.signIns.find(
    (candidate) =>
      candidate.environmentId === item.environmentId && candidate.instanceId === item.instanceId,
  );
  const label = accountDisplayLabel(account, fleet, resolve);
  const copy = attentionCopy(
    item,
    { account: label, machine, mismatchKind: signIn?.mismatchKind ?? null, now, when },
    resolve,
  );
  const signInAgain = () =>
    onOpenDialog({
      kind: "signInAgain",
      environmentId: item.environmentId,
      instanceId: item.instanceId,
      accountKey: item.accountKey,
    });
  const run = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setPending(true);
    setFailure(null);
    const result = await command();
    setPending(false);
    setFailure(failureOf(result));
  };
  const plan = planDisplayName(account.provider, account.plan);

  return (
    <SettingsRow
      title={
        <StatusText
          attention
          icon={
            item.kind === "expiring" ? (
              <ClockIcon aria-hidden className="size-4 shrink-0" />
            ) : (
              <TriangleAlertIcon aria-hidden className="size-4 shrink-0" />
            )
          }
        >
          <span className="text-foreground">{copy.title}</span>
        </StatusText>
      }
      description={
        <>
          {item.kind === "mismatch"
            ? gt`Threads there can't use ${{ account: label }}.`
            : item.kind === "expired" || item.kind === "expiring"
              ? machine
              : null}
          {failure ? <span className="block text-destructive">{failure}</span> : null}
        </>
      }
      control={
        copy.action === "signInAgain" ? (
          <Button size="xs" variant="outline" disabled={!canManage} onClick={signInAgain}>
            <T>Sign in again</T>
          </Button>
        ) : copy.action === "review" ? (
          <Button
            size="xs"
            variant="outline"
            aria-expanded={reviewOpen}
            onClick={() => setReviewOpen((open) => !open)}
          >
            <T>Review</T>
            <ChevronDownIcon
              aria-hidden
              className={reviewOpen ? "size-3.5 rotate-180" : "size-3.5"}
            />
          </Button>
        ) : (
          <Button
            size="xs"
            variant="outline"
            disabled={!canManage || pending}
            onClick={() =>
              void run(() =>
                recheck({
                  environmentId: item.environmentId,
                  input: { instanceId: item.instanceId },
                }),
              )
            }
          >
            {pending ? <T>Checking…</T> : <T>Check again</T>}
          </Button>
        )
      }
    >
      {reviewOpen ? (
        <div className="grid gap-3 pt-2 pb-3">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-6 gap-y-2 text-sm">
            <dt className="text-xs text-muted-foreground">
              <T>Registered</T>
            </dt>
            <dd className="flex min-w-0 items-center gap-2">
              <AccountSwatch icon={account.icon} color={account.color} />
              <span className="truncate">{plan ? `${label} · ${plan}` : label}</span>
            </dd>
            <dt className="text-xs text-muted-foreground">
              <T>Signed in now</T>
            </dt>
            <dd className="text-warning-foreground">
              {signIn?.mismatchKind === "otherOrganization" ? (
                <T>A different organization</T>
              ) : (
                <T>A different account</T>
              )}
            </dd>
          </dl>
          {signIn ? (
            <SignOutControls
              account={label}
              machine={machine}
              signIn={signIn}
              canManage={canManage}
              leading={
                <>
                  <Button size="xs" variant="outline" disabled={!canManage} onClick={signInAgain}>
                    <T>Sign in again</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canManage || pending}
                    onClick={() =>
                      void run(() =>
                        resolveMismatch({
                          environmentId: item.environmentId,
                          input: { instanceId: item.instanceId, resolution: "registerAsNew" },
                        }),
                      )
                    }
                  >
                    <T>Use as a new account</T>
                  </Button>
                </>
              }
            />
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}

/** Sign out, which asks inline first because agents running on that sign-in stop. */
function SignOutControls({
  account,
  machine,
  signIn,
  canManage,
  leading,
  confirming: confirmingFromParent,
  onCancel,
}: {
  readonly account: string;
  readonly machine: string;
  readonly signIn: AccountFleetSignIn;
  readonly canManage: boolean;
  readonly leading?: ReactNode;
  readonly confirming?: boolean;
  readonly onCancel?: () => void;
}) {
  const failureOf = useCommandFailure();
  const signOut = useAtomCommand(accountEnvironment.signOut, { reportFailure: false });
  const [asking, setAsking] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const confirming = confirmingFromParent ?? asking;
  const cancel = () => {
    setAsking(false);
    setFailure(null);
    onCancel?.();
  };
  const confirm = async () => {
    setPending(true);
    setFailure(null);
    const result = await signOut({
      environmentId: signIn.environmentId,
      input: { instanceId: signIn.instanceId },
    });
    setPending(false);
    const failed = failureOf(result);
    if (failed) setFailure(failed);
    else cancel();
  };

  if (!confirming) {
    return (
      <div className="flex flex-wrap gap-2">
        {leading}
        <Button
          size="xs"
          variant="ghost-destructive"
          disabled={!canManage}
          onClick={() => setAsking(true)}
        >
          <T>Sign out</T>
        </Button>
      </div>
    );
  }
  return (
    <div role="group" className="grid gap-2">
      <p className="text-sm">
        <T>
          Sign out of <Var>{account}</Var> on <Var>{machine}</Var>? Agents running on it there stop.
        </T>
      </p>
      {failure ? (
        <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">
          {failure}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="xs" variant="ghost" onClick={cancel}>
          <T>Cancel</T>
        </Button>
        <Button
          size="xs"
          variant="destructive"
          disabled={!canManage || pending}
          onClick={() => void confirm()}
        >
          <T>Sign out</T>
        </Button>
      </div>
    </div>
  );
}

const MACHINE_SCOPES: ReadonlyArray<MachineAccountScope> = ["any", "personal", "work"];

function MachineRow({
  environment,
  result,
  count,
  canManage,
}: {
  readonly environment: EnvironmentPresentation;
  readonly result: MachineSnapshotResult["result"] | null;
  readonly count: number;
  readonly canManage: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const setMachineScope = useAtomCommand(accountEnvironment.setMachineScope);
  const scopeLabel = (scope: MachineAccountScope) =>
    scope === "personal"
      ? gt`Personal accounts only`
      : scope === "work"
        ? gt`Work accounts only`
        : gt`Any account`;
  const title = (
    <span className="flex min-w-0 items-center gap-2">
      <MonitorIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="truncate">{environment.label}</span>
    </span>
  );

  if (result === null) {
    return <SettingsRow title={title} description={gt`Not connected`} />;
  }
  if (result._tag === "Failure") {
    return (
      <SettingsRow
        title={title}
        description={
          <span className="text-destructive [overflow-wrap:anywhere]">
            {gt`Couldn't load accounts: ${{ reason: formatEnvironmentQueryError(result.cause, resolve) }}`}
          </span>
        }
        control={<RetrySnapshot environmentId={environment.environmentId} />}
      />
    );
  }
  if (result._tag === "Initial") {
    return (
      <SettingsRow
        title={title}
        description={
          <StatusText attention={false} icon={<HourglassIcon aria-hidden className="size-3.5" />}>
            <T>Loading accounts…</T>
          </StatusText>
        }
      />
    );
  }
  const machineScope = result.value.machineScope;
  return (
    <SettingsRow
      title={title}
      description={gt`${plural(
        { count },
        {
          "=0": "No accounts",
          one: part`${{ count }} account`,
          other: part`${{ count }} accounts`,
        },
      )}`}
      control={
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="xs"
                variant="outline"
                disabled={!canManage}
                aria-label={gt`Accounts allowed on ${{ machine: environment.label }}: ${{ scope: scopeLabel(machineScope) }}`}
              />
            }
          >
            {scopeLabel(machineScope)}
            <ChevronDownIcon aria-hidden className="size-3.5" />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuGroup>
              <MenuGroupLabel>
                <T>Accounts allowed here</T>
              </MenuGroupLabel>
              <MenuRadioGroup
                value={machineScope}
                onValueChange={(value) => {
                  const scope = MACHINE_SCOPES.find((candidate) => candidate === value);
                  if (scope === undefined || scope === machineScope) return;
                  void setMachineScope({
                    environmentId: environment.environmentId,
                    input: { scope },
                  });
                }}
              >
                {MACHINE_SCOPES.map((scope) => (
                  <MenuRadioItem key={scope} value={scope}>
                    <span className="flex items-center justify-between gap-3">
                      {scopeLabel(scope)}
                      <MenuRadioItemIndicator />
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuGroup>
          </MenuPopup>
        </Menu>
      }
    />
  );
}

function RetrySnapshot({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const refresh = useAtomRefresh(accountEnvironment.snapshot(environmentId));
  return (
    <Button size="xs" variant="outline" onClick={refresh}>
      <T>Retry</T>
    </Button>
  );
}

function PoolSection({
  group,
  fleet,
  groups,
  now,
  holders,
  accountHolders,
  manageable,
  labelOf,
  onOpenDialog,
  rules,
  readings,
  when,
}: {
  readonly group: PoolGroup;
  readonly fleet: AccountFleet;
  readonly groups: ReadonlyArray<PoolGroup>;
  readonly now: DateTime.Utc;
  readonly holders: ReadonlyArray<EnvironmentId>;
  readonly accountHolders: (account: AccountFleetAccount) => ReadonlyArray<EnvironmentId>;
  readonly manageable: ReadonlySet<EnvironmentId>;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly onOpenDialog: (mode: AddAccountMode) => void;
  /** Null until a machine has sent its settings. */
  readonly rules: AccountSwitchingSettings | null;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly when: (at: DateTime.Utc) => string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const registry = useContext(RegistryContext);
  const report = useFanOutReport(labelOf);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const canRename = holders.some((environmentId) => manageable.has(environmentId));
  const ProviderIcon = group.provider === "codex" ? OpenAI : ClaudeAI;
  const pool = {
    key: group.key,
    provider: group.provider,
    scope: group.scope,
    organizationId: null,
    name: null,
    nameUpdatedAt: null,
    accountKeys: group.accounts.map((account) => account.key),
  };
  const moves = rules === null ? [] : expectedPoolMoves(pool, fleet, readings, rules, now);
  const newThreadKey =
    rules === null ? null : newThreadAccount(pool, fleet, readings, rules, null, now);
  const nameOf = (accountKey: AccountKey) => {
    const account = group.accounts.find((entry) => entry.key === accountKey);
    return account ? accountDisplayLabel(account, fleet, resolve) : "";
  };
  const save = async () => {
    const name = draft.trim();
    setSaving(true);
    const { failed } = await renamePoolOnMachines(registry, {
      poolKey: group.key,
      name: name === "" ? null : name,
      environmentIds: holders,
    });
    setSaving(false);
    report(failed);
    if (failed.length < holders.length) setRenaming(false);
  };

  return (
    <SettingsSection
      title={group.name}
      icon={<ProviderIcon aria-hidden className="size-4 shrink-0" />}
      description={poolLine(
        group.scope,
        rules === null ? null : poolSwitchingState(pool, fleet, rules),
        group.accounts.length,
        resolve,
      )}
      headerAction={
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                disabled={!canRename}
                aria-label={gt`Actions for ${{ pool: group.name }}`}
              />
            }
          >
            <EllipsisIcon className="size-3.5" />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem
              onClick={() => {
                setDraft(group.named ? group.name : "");
                setRenaming(true);
              }}
            >
              <T>Rename pool</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      }
    >
      {renaming ? (
        <SettingsRow
          title={
            <label htmlFor={`pool-name-${group.key}`}>
              <T>Name</T>
            </label>
          }
          description={gt`Leave it empty to use the default name.`}
          control={
            <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-auto">
              <Input
                id={`pool-name-${group.key}`}
                size="sm"
                className="min-w-0 flex-1 @min-[32rem]/settings-row:w-48"
                autoComplete="off"
                maxLength={40}
                value={draft}
                placeholder={poolDisplayName(group.key, group.provider, {
                  ...fleet,
                  pools: fleet.pools.map((pool) =>
                    pool.key === group.key ? { ...pool, name: null } : pool,
                  ),
                })}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) void save();
                  if (event.key === "Escape") setRenaming(false);
                }}
              />
              <Button size="sm" variant="ghost" onClick={() => setRenaming(false)}>
                <T>Cancel</T>
              </Button>
              <Button size="sm" variant="outline" disabled={saving} onClick={() => void save()}>
                <T>Save</T>
              </Button>
            </div>
          }
        />
      ) : null}
      {group.accounts.map((account) => (
        <AccountRow
          key={account.key}
          account={account}
          fleet={fleet}
          groups={groups}
          now={now}
          holders={accountHolders(account)}
          manageable={manageable}
          labelOf={labelOf}
          onOpenDialog={onOpenDialog}
          switchingLine={accountSwitchingLine(
            { accountKey: account.key, newThreadKey, moves, nameOf, when },
            resolve,
          )}
        />
      ))}
    </SettingsSection>
  );
}

type AccountPanel =
  | { readonly kind: "edit" }
  | { readonly kind: "move"; readonly poolKey: AccountPoolKey }
  | { readonly kind: "signOut"; readonly signIn: AccountFleetSignIn };

function AccountRow({
  account,
  fleet,
  groups,
  now,
  holders,
  manageable,
  labelOf,
  onOpenDialog,
  switchingLine,
}: {
  readonly account: AccountFleetAccount;
  readonly fleet: AccountFleet;
  readonly groups: ReadonlyArray<PoolGroup>;
  readonly now: DateTime.Utc;
  readonly holders: ReadonlyArray<EnvironmentId>;
  readonly manageable: ReadonlySet<EnvironmentId>;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly onOpenDialog: (mode: AddAccountMode) => void;
  /** Shown only while the account has no sign-in status to report. */
  readonly switchingLine: string | null;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const registry = useContext(RegistryContext);
  const report = useFanOutReport(labelOf);
  const [panel, setPanel] = useState<AccountPanel | null>(null);
  const [saving, setSaving] = useState(false);
  const label = accountDisplayLabel(account, fleet, resolve);
  const status = accountRowStatus(account, now, resolve);
  const canEdit = holders.some((environmentId) => manageable.has(environmentId));
  const targets = moveTargets(account, groups);
  const poolName = (poolKey: AccountPoolKey) =>
    poolDisplayName(poolKey, account.provider, fleet, resolve);
  const machines = [...new Set(account.signIns.map((signIn) => labelOf(signIn.environmentId)))];

  const update = async (patch: Parameters<typeof updateAccountOnMachines>[1]["patch"]) => {
    setSaving(true);
    const { failed } = await updateAccountOnMachines(registry, {
      accountKey: account.key,
      patch,
      environmentIds: holders,
    });
    setSaving(false);
    report(failed);
    if (failed.length < holders.length) setPanel(null);
  };
  const move = (poolKey: AccountPoolKey) => {
    const patch = movePatch(account, poolKey);
    if (patch.poolOverride) setPanel({ kind: "move", poolKey });
    else void update(patch);
  };

  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 items-center gap-2">
          <AccountSwatch icon={account.icon} color={account.color} />
          <span className="truncate">{accountTitle(account, fleet, resolve)}</span>
        </span>
      }
      description={
        machines.length > 0
          ? new Intl.ListFormat(locale, { type: "conjunction" }).format(machines)
          : null
      }
      status={
        status ? (
          <StatusText
            attention={status.attention}
            icon={
              status.attention ? (
                <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
              ) : undefined
            }
          >
            {status.text}
          </StatusText>
        ) : switchingLine !== null ? (
          <StatusText attention={false}>{switchingLine}</StatusText>
        ) : null
      }
      control={
        <>
          {hasOverride(account) ? (
            <StatusText
              attention
              icon={<TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />}
            >
              <span className="text-xs">
                <T>Override</T>
              </span>
            </StatusText>
          ) : null}
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Actions for ${{ account: label }}`}
                />
              }
            >
              <EllipsisIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem disabled={!canEdit} onClick={() => setPanel({ kind: "edit" })}>
                <T>Edit label, icon and colour</T>
              </MenuItem>
              <MenuSub>
                <MenuSubTrigger disabled={!canEdit || targets.length === 0}>
                  <T>Move to pool</T>
                </MenuSubTrigger>
                <MenuSubPopup>
                  {targets.map((poolKey) => (
                    <MenuItem key={poolKey} onClick={() => move(poolKey)}>
                      {poolName(poolKey)}
                    </MenuItem>
                  ))}
                </MenuSubPopup>
              </MenuSub>
              <MenuItem
                onClick={() => onOpenDialog({ kind: "signInElsewhere", accountKey: account.key })}
              >
                <T>Sign in on another machine…</T>
              </MenuItem>
              {account.signIns.length > 0 ? <MenuSeparator /> : null}
              {account.signIns.map((signIn) => {
                const machine = labelOf(signIn.environmentId);
                const allowed = manageable.has(signIn.environmentId);
                return [
                  <MenuItem
                    key={`again:${signIn.environmentId}:${signIn.instanceId}`}
                    disabled={!allowed}
                    onClick={() =>
                      onOpenDialog({
                        kind: "signInAgain",
                        environmentId: signIn.environmentId,
                        instanceId: signIn.instanceId,
                        accountKey: account.key,
                      })
                    }
                  >
                    {gt`Sign in again on ${{ machine }}`}
                  </MenuItem>,
                  <MenuItem
                    key={`out:${signIn.environmentId}:${signIn.instanceId}`}
                    variant="destructive"
                    disabled={!allowed}
                    onClick={() => setPanel({ kind: "signOut", signIn })}
                  >
                    {gt`Sign out on ${{ machine }}`}
                  </MenuItem>,
                ];
              })}
            </MenuPopup>
          </Menu>
        </>
      }
    >
      {panel?.kind === "edit" ? (
        <AppearanceEditor
          account={account}
          fleet={fleet}
          saving={saving}
          onCancel={() => setPanel(null)}
          onSave={(patch) => void update(patch)}
        />
      ) : null}
      {panel?.kind === "move" ? (
        <div className="pb-3">
          <Alert variant="warning">
            <TriangleAlertIcon />
            <AlertTitle>
              {poolScopeOf(derivedPoolKey(account)) === "personal" ? (
                <T>This is a personal account</T>
              ) : (
                <T>This is a work account</T>
              )}
            </AlertTitle>
            <AlertDescription>
              <span>
                {poolScopeOf(derivedPoolKey(account)) === "personal"
                  ? gt`Work threads could then move onto this personal account, taking their history with them.`
                  : gt`Personal threads could then move onto this work account, taking their history with them.`}
              </span>
              <span className="flex flex-wrap gap-2">
                <Button size="xs" variant="ghost" onClick={() => setPanel(null)}>
                  <T>Cancel</T>
                </Button>
                <Button
                  size="xs"
                  variant="warning-outline"
                  disabled={saving}
                  onClick={() => void update(movePatch(account, panel.poolKey))}
                >
                  {gt`Move to ${{ pool: poolName(panel.poolKey) }} anyway`}
                </Button>
              </span>
            </AlertDescription>
          </Alert>
        </div>
      ) : null}
      {panel?.kind === "signOut" ? (
        <div className="pb-3">
          <SignOutControls
            account={label}
            machine={labelOf(panel.signIn.environmentId)}
            signIn={panel.signIn}
            canManage={manageable.has(panel.signIn.environmentId)}
            confirming
            onCancel={() => setPanel(null)}
          />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function AppearanceEditor({
  account,
  fleet,
  saving,
  onCancel,
  onSave,
}: {
  readonly account: AccountFleetAccount;
  readonly fleet: AccountFleet;
  readonly saving: boolean;
  readonly onCancel: () => void;
  readonly onSave: (patch: {
    label: string | null;
    icon: AccountIconName;
    color: AccountColor;
  }) => void;
}) {
  const resolve = useMessages();
  const [label, setLabel] = useState(account.label ?? "");
  const [icon, setIcon] = useState(account.icon);
  const [color, setColor] = useState(account.color);
  const inputId = `account-label-${account.key}`;
  const colorUsers = new Map(
    fleet.accounts
      .filter((other) => other.key !== account.key)
      .map((other) => [other.color, accountDisplayLabel(other, fleet, resolve)] as const),
  );
  const save = () => {
    const trimmed = label.trim();
    onSave({ label: trimmed === "" ? null : trimmed, icon, color });
  };
  return (
    <div className="grid gap-4 pb-3">
      <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-x-6 gap-y-3">
        <label htmlFor={inputId} className="text-xs text-muted-foreground">
          <T>Label</T>
        </label>
        <div className="w-56 max-w-full">
          <Input
            id={inputId}
            size="sm"
            autoComplete="off"
            maxLength={40}
            value={label}
            placeholder={
              account.label === null ? accountDisplayLabel(account, fleet, resolve) : undefined
            }
            onChange={(event) => setLabel(event.target.value)}
          />
        </div>
        <AccountAppearancePicker
          icon={icon}
          color={color}
          colorUsers={colorUsers}
          onIconChange={setIcon}
          onColorChange={setColor}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="xs" variant="ghost" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="xs" variant="outline" disabled={saving} onClick={save}>
          <T>Save</T>
        </Button>
      </div>
    </div>
  );
}
