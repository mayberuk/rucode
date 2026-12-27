import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  ProviderDriverKind,
  type AccountKey,
  type AccountSwitchingSettings,
  type EnvironmentId,
  type UsageAccountReading,
  type UsageActivityResult,
  type UsageMachine,
  type UsageProviderKind,
} from "@t3tools/contracts";
import { mergeAccountFleet, type AccountFleet } from "@t3tools/shared/accountRegistry";
import { pickPauseCandidate, poolLanes, type PoolCoverage } from "@t3tools/shared/usageInsights";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
} from "@t3tools/shared/usageLimits";
import { collectExternalUsageLinks, collectLimitNotices } from "@t3tools/shared/usageLimitsCopy";
import * as DateTime from "effect/DateTime";
import { msg, part, plural, T, useGT, useLocale, useMessages } from "gt-react";
import { ArrowUpRightIcon, CircleCheckIcon, GaugeIcon, PlusIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { accountPools } from "../../state/accountPools";
import { accountPoolCopy } from "../../state/accountPoolCopy";
import { useUpdateAccountSwitchingSettings } from "../../state/accountSwitching";
import { refreshAccountSwitchList, useAccountSwitchList } from "../../state/accountSwitchList";
import { accountEnvironment, useAccountFleet } from "../../state/accounts";
import { environmentPresentations } from "../../state/presentation";
import {
  refreshAccountReads,
  useUsageAccounts,
  useUsageActivity,
  type UsageFleetView,
} from "../../state/usageInsights";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { AddAccountDialog, type AddAccountMode } from "../settings/AddAccountDialog";
import { AddToAccountsDialog } from "../settings/accountPools/add/AddToAccountsDialog";
import { poolGroups, type PoolGroup } from "../settings/accountsSettings.logic";
import { useSwitchingRulesSource } from "../settings/accountsSettingsView";
import { accountDisplayLabel, fleetAccount } from "../settings/addAccountDialog.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { UsageAccountRow, type AccountRowContext, type SignInAgainTarget } from "./UsageAccountRow";
import {
  accountLimitPresentations,
  accountResetCredits,
  accountRowState,
  accountsPageState,
  boundInstances,
  consumerName,
  dayClockText,
  fleetPool,
  forecastLanes,
  gapWaitText,
  handOffText,
  liveReadings,
  poolSentence,
  poolSwitching,
  readingOf,
  selectedLoad,
  withLiveReadings,
  usageAccountPools,
  type ClockContext,
  type MachineProviders,
} from "./usageAccounts.logic";
import { UsageActivitySection, type ActivityAccountLook } from "./UsageActivitySection";
import { UsageLimitsPooled } from "./UsageLimitsPooled";
import { UsagePoolLanes } from "./UsagePoolLanes";
import { UsageRecentSwitches } from "./UsageRecentSwitches";
import { PROVIDER_PRESENTATION } from "./usageProviders";
import { ledgerWindow, neutralInk, type SelectedEnvironment } from "./usageSpend.logic";
import {
  MachinesReporting,
  UnreadableEnvironments,
  useReadTimedOut,
  useUsageSearch,
  type SpendFrame,
} from "./UsageSpendView";
import { recentSwitchesSince, SWITCH_LIST_LIMIT, switchesOfAccount } from "./usageSwitches.logic";

export interface AccountsFrame {
  /** The selected environments that can be read. */
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly selected: ReadonlyArray<SelectedEnvironment>;
  /** Null when every environment is selected. */
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly retryEnvironments: () => void;
  /** The providers behind these accounts are being asked for new limits. */
  readonly refreshing: boolean;
  readonly timeZone: string;
  readonly hour12: boolean;
  /** Advances only on refresh, so forecasts never repaint on their own. */
  readonly now: number;
}

function AccountsSkeleton() {
  return (
    <div className="flex flex-col gap-6" aria-busy>
      {[0, 1, 2].map((pool) => (
        <div key={pool} className="flex flex-col gap-1">
          <Skeleton className="mx-2 h-5 w-40" />
          <Skeleton className="h-12" />
          <Skeleton className="h-12" />
        </div>
      ))}
    </div>
  );
}

function Failure({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-center gap-3 py-12 text-center text-sm">
      <p className="text-muted-foreground">{message}</p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        <T>Try again</T>
      </Button>
    </div>
  );
}

function PoolHeader({
  group,
  sentence,
}: {
  readonly group: PoolGroup;
  readonly sentence: ReturnType<typeof poolSentence> | "unavailable";
}) {
  const gt = useGT();
  return (
    <div className="flex min-h-8 flex-wrap items-center gap-x-2 px-2">
      <ProviderInstanceIcon
        driverKind={ProviderDriverKind.make(group.provider)}
        displayName={group.name}
        iconClassName="size-4"
      />
      <h2 dir="auto" className="min-w-0 text-sm font-medium text-foreground wrap-anywhere">
        {group.name}
      </h2>
      {sentence === "unavailable" ? (
        <span className="ms-auto text-xs text-muted-foreground">{gt`Forecast unavailable`}</span>
      ) : sentence === null ? null : sentence.tone === "gap" ? (
        <span
          data-pool-sentence="gap"
          className="ms-auto inline-flex items-center gap-1.5 text-xs font-medium text-warning-foreground tabular-nums"
        >
          <GaugeIcon aria-hidden className="size-3.5" />
          {sentence.text}
        </span>
      ) : (
        <span
          data-pool-sentence="covered"
          className="ms-auto inline-flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums"
        >
          <CircleCheckIcon aria-hidden className="size-3.5" />
          {sentence.text}
        </span>
      )}
    </div>
  );
}

function TurnOnSwitching({
  rules,
  connected,
}: {
  readonly rules: AccountSwitchingSettings;
  readonly connected: boolean;
}) {
  const update = useUpdateAccountSwitchingSettings();
  // No local state: after a save whose outcome is unknown, the rules the server reports decide.
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={!connected}
      onClick={() => update({ ...rules, automatic: true })}
    >
      <T>Turn on switching</T>
    </Button>
  );
}

function GapLine({
  waiting,
  candidate,
  action,
}: {
  readonly waiting: string | null;
  readonly candidate: { readonly slug: string; readonly name: string } | null;
  readonly action: ReactNode;
}) {
  const gt = useGT();
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 pt-1 text-xs text-foreground/80">
      {waiting === null ? <span>{gt`Switching is off`}</span> : <span>{waiting}</span>}
      {candidate === null ? null : (
        <>
          <span aria-hidden>·</span>
          <Badge variant="outline">{gt`Pause candidate`}</Badge>
          <span className="text-foreground">{candidate.name}</span>
          <Button
            size="xs"
            variant="outline"
            render={<Link to="/board" search={{ slug: candidate.slug }} />}
          >
            <T>Open in Board</T>
            <ArrowUpRightIcon aria-hidden />
          </Button>
        </>
      )}
      {action}
    </p>
  );
}

function candidateOf(
  coverage: PoolCoverage,
  read: UsageFleetView<UsageActivityResult>,
  resolve: ReturnType<typeof useMessages>,
): { readonly slug: string; readonly name: string } | null {
  if (coverage.gap === null || read.value === null) return null;
  const consumer = pickPauseCandidate(coverage, read.value);
  return consumer === null ? null : { slug: consumer.key, name: consumerName(consumer, resolve) };
}

const NO_ACCOUNTS: AccountFleet = { machines: [], accounts: [], pools: [] };

const visibleFleet = (fleet: AccountFleet, hidden: ReadonlySet<string>): AccountFleet => ({
  ...fleet,
  accounts: fleet.accounts.filter((account) => !hidden.has(account.provider)),
});

/** Limits from providers no registered account is bound to: other providers, hubs, loose sign-ins. */
function OtherLimits({
  frame,
  fleet,
  hiddenDrivers,
}: {
  readonly frame: AccountsFrame;
  readonly fleet: AccountFleet;
  readonly hiddenDrivers: ReadonlySet<string>;
}) {
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const bound = boundInstances(fleet);
  const visible = (driver: string) => !hiddenDrivers.has(driver);
  const selected = new Map(
    [...presentations].flatMap(([environmentId, presentation]) => {
      if (frame.selectedEnvironmentIds !== null && !frame.selectedEnvironmentIds.has(environmentId))
        return [];
      const config = presentation.serverConfig;
      if (config === null) return [[environmentId, presentation] as const];
      const boundHere = bound.get(environmentId);
      return [
        [
          environmentId,
          {
            ...presentation,
            serverConfig: {
              ...config,
              providers: config.providers.filter(
                (provider) => visible(provider.driver) && !boundHere?.has(provider.instanceId),
              ),
              usageLimitSources: config.usageLimitSources?.flatMap((source) => {
                const accounts = source.accounts.filter((account) => visible(account.driver));
                return accounts.length === 0 && source.accounts.length > 0
                  ? []
                  : [{ ...source, accounts }];
              }),
            },
          },
        ] as const,
      ];
    }),
  );
  const shown =
    collectLimitPools(collectLimitAccounts(selected), frame.now).length > 0 ||
    collectHttpQuotaSources(selected).length > 0 ||
    collectExternalUsageLinks(selected, m).length > 0 ||
    collectLimitNotices(selected, m).length > 0;
  return shown ? <UsageLimitsPooled presentations={selected} now={frame.now} /> : null;
}

export function UsageAccountsView({ frame }: { readonly frame: AccountsFrame }) {
  const [adding, setAdding] = useState(false);
  const page = useAccountsPage(frame, () => setAdding(true));
  // Beside the page, so the first account arriving cannot unmount a sign-in still under way.
  return (
    <>
      {page}
      <AddToAccountsDialog open={adding} onOpenChange={setAdding} />
    </>
  );
}

function useAccountsPage(frame: AccountsFrame, onAddAccount: () => void) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { fleet: wholeFleet, enabled, load, labelOf, manageable } = useAccountFleet();
  const search = useUsageSearch();
  const sync = useAtomValue(accountPools.fleetAtom);
  const book = sync.knownBook;
  const usesPools = book !== null || wholeFleet.machines.some(({ hasPools }) => hasPools === true);
  const poolsPending = usesPools && book === null && sync.state === "loading";
  const poolsTimedOut = useReadTimedOut(poolsPending);
  // A link to one account or pool opens a row the provider filter would otherwise hide.
  const linkedDrivers: ReadonlyArray<string | undefined> = [
    (book?.accounts ?? wholeFleet.accounts).find((account) => account.key === search.account)
      ?.provider,
    book?.pools.find((pool) => pool.id === search.lanes)?.provider ??
      wholeFleet.pools.find((pool) => pool.key === search.lanes)?.provider,
  ];
  const hiddenDrivers = new Set<string>(
    [...frame.hiddenProviders]
      .map((provider) => PROVIDER_PRESENTATION[provider].driverKind)
      .filter((driver) => !linkedDrivers.includes(driver)),
  );
  const registryLoad = selectedLoad(load, frame.selectedEnvironmentIds);
  const selectedFleet =
    frame.selectedEnvironmentIds === null ? wholeFleet : mergeAccountFleet(registryLoad.snapshots);
  const accounts = useUsageAccounts(frame.environmentIds);
  const now = DateTime.makeUnsafe(frame.now);
  const userPools =
    book === null ? null : usageAccountPools(book, selectedFleet, accounts.value ?? [], now, m);
  const accountFleet =
    userPools === null ? selectedFleet : { ...selectedFleet, accounts: userPools.accounts };
  const fleet = visibleFleet(accountFleet, hiddenDrivers);
  const activity = useUsageActivity(frame.environmentIds);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const timedOut = useReadTimedOut(accounts.pending);
  const registryTimedOut = useReadTimedOut(registryLoad.loading.length > 0);
  const refreshTimedOut = useReadTimedOut(accounts.pending || frame.refreshing);
  const { settings: rules, connected: rulesConnected } = useSwitchingRulesSource();
  const switchInput = { since: recentSwitchesSince(frame.now), limit: SWITCH_LIST_LIMIT };
  const switchList = useAccountSwitchList(frame.environmentIds, switchInput);
  const [dialog, setDialog] = useState<{
    readonly open: boolean;
    readonly mode: AddAccountMode;
  } | null>(null);
  const clock: ClockContext = { timeZone: frame.timeZone, hour12: frame.hour12, locale };
  const spendFrame: SpendFrame = {
    view: "cost",
    window: ledgerWindow(1, frame.now),
    environmentIds: frame.environmentIds,
    selected: frame.selected,
    retryEnvironments: frame.retryEnvironments,
    timeZone: frame.timeZone,
    hour12: frame.hour12,
  };
  const retry = () => {
    for (const environmentId of [...registryLoad.failed, ...registryLoad.loading]) {
      appAtomRegistry.refresh(accountEnvironment.snapshot(environmentId));
    }
    if (usesPools) accountPools.refresh(appAtomRegistry);
    refreshAccountReads(frame.environmentIds);
    frame.retryEnvironments();
  };
  const otherLimits = (
    <OtherLimits frame={frame} fleet={selectedFleet} hiddenDrivers={hiddenDrivers} />
  );

  if (frame.environmentIds.length === 0) {
    const settled = frame.selected.filter((environment) => environment.state !== "settling");
    return (
      <div className="flex flex-col gap-8">
        <UnreadableEnvironments frame={spendFrame} />
        {/* No account rows show here, so every provider's limits do. */}
        <OtherLimits
          frame={{
            ...frame,
            selectedEnvironmentIds: new Set(settled.map(({ environmentId }) => environmentId)),
          }}
          fleet={NO_ACCOUNTS}
          hiddenDrivers={hiddenDrivers}
        />
      </div>
    );
  }
  if (usesPools && book === null) {
    if (poolsPending && !poolsTimedOut) {
      return (
        <p role="status" className="text-sm text-muted-foreground">
          {m(accountPoolCopy.page.loading)}
        </p>
      );
    }
    return <Failure message={m(accountPoolCopy.page.failed)} onRetry={retry} />;
  }
  if (userPools !== null && userPools.groups.length === 0) {
    return (
      <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        {m(accountPoolCopy.page.empty)}
        <Button size="sm" variant="outline" disabled={manageable.size === 0} onClick={onAddAccount}>
          <PlusIcon aria-hidden />
          {m(accountPoolCopy.poolDetails.addAccount)}
        </Button>
      </p>
    );
  }
  const pageState =
    userPools !== null
      ? userPools.groups.some(({ provider }) => !hiddenDrivers.has(provider))
        ? "ready"
        : "hidden"
      : accountsPageState(registryLoad, selectedFleet.accounts, fleet.accounts);
  if (pageState === "loading") {
    if (!registryTimedOut) return <AccountsSkeleton />;
    return (
      <>
        <Failure message={gt`No machine answered within 30 seconds.`} onRetry={retry} />
        {otherLimits}
      </>
    );
  }
  if (pageState === "failed") {
    return (
      <>
        <Failure message={gt`Your accounts could not be read.`} onRetry={retry} />
        {otherLimits}
      </>
    );
  }
  if (pageState === "hidden") {
    return (
      <div className="flex flex-col gap-8">
        <p className="text-sm text-muted-foreground">
          <T>Every registered account is hidden by the provider filter.</T>
        </p>
        {otherLimits}
      </div>
    );
  }
  if (pageState === "empty") {
    return (
      <div className="flex flex-col gap-8">
        <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          {m(accountPoolCopy.addAccount.noneRegistered)}
          <Button
            size="sm"
            variant="outline"
            disabled={manageable.size === 0}
            onClick={onAddAccount}
          >
            <PlusIcon aria-hidden />
            {m(accountPoolCopy.poolDetails.addAccount)}
          </Button>
        </p>
        {otherLimits}
      </div>
    );
  }

  const machines: ReadonlyArray<MachineProviders> = [...presentations].map(
    ([environmentId, presentation]) => ({
      environmentId,
      providers: presentation.serverConfig?.providers ?? [],
    }),
  );
  const live = liveReadings(fleet, machines, now);
  let readings: ReadonlyArray<UsageAccountReading>;
  const forecastsUnavailable = accounts.value === null && accounts.allUnavailable;
  if (accounts.value !== null) readings = accounts.value;
  else if (forecastsUnavailable) readings = live;
  else if (accounts.pending && !timedOut) {
    return <AccountsSkeleton />;
  } else {
    return (
      <>
        <Failure
          message={
            accounts.pending
              ? gt`No machine answered within 30 seconds.`
              : gt`Usage could not be read.`
          }
          onRetry={retry}
        />
        {otherLimits}
      </>
    );
  }

  // Coverage keeps to `readings`: a live limit has no pace, so it promises nothing.
  const rowReadings = withLiveReadings(readings, live);
  const lookOf = (accountKey: AccountKey): ActivityAccountLook => {
    const pooled = userPools === null ? null : fleetAccount(accountFleet, accountKey);
    const account = pooled ?? fleetAccount(wholeFleet, accountKey);
    return account === null
      ? { name: gt`Unknown account`, color: neutralInk(34) }
      : {
          name: accountDisplayLabel(account, pooled === null ? wholeFleet : accountFleet, m),
          color: account.color,
        };
  };
  const missingMachines = new Map<EnvironmentId, UsageMachine>(
    accounts.missingMachines.map((machine) => [machine.environmentId, machine]),
  );
  const read = registryLoad.snapshots.map(({ environmentId }) => environmentId);
  const rowContext: AccountRowContext = {
    readMachines: enabled.every(({ environmentId }) => read.includes(environmentId))
      ? null
      : new Intl.ListFormat(locale, { type: "conjunction" }).format(read.map(labelOf)),
    environmentIds: frame.environmentIds,
    clock,
    now,
    labelOfEnvironment: labelOf,
    missingMachines,
    forecastsUnavailable,
    nameOfAccount: (key) => lookOf(key).name,
  };
  const runningOn = (key: AccountKey) =>
    activity.value === null
      ? null
      : activity.value.rows.filter((row) =>
          row.accounts.some((account) => account.accountKey === key),
        );
  const signInAgain = (target: SignInAgainTarget, accountKey: AccountKey) =>
    setDialog({ open: true, mode: { kind: "signInAgain", accountKey, ...target } });

  const groups =
    userPools === null
      ? poolGroups(fleet, m)
      : userPools.groups.filter(({ provider }) => !hiddenDrivers.has(provider));
  const pools = groups.map((group) => ({
    group,
    ...(userPools === null
      ? poolSwitching(fleetPool(group, fleet), fleet, readings, rules, now)
      : {
          state: null,
          coverage: { coveredUntil: null, gap: null, waiting: [] },
          next: null,
          moves: [],
        }),
  }));
  const count = fleet.accounts.length;
  const firstPoolByAccount = new Map<AccountKey, PoolGroup>();
  for (const { group } of pools) {
    for (const { key } of group.accounts) {
      if (!firstPoolByAccount.has(key)) firstPoolByAccount.set(key, group);
    }
  }
  const pauseCandidates = new Set(
    pools.flatMap(({ coverage }) => {
      const candidate = candidateOf(coverage, activity, m);
      return candidate === null ? [] : [candidate.slug];
    }),
  );

  return (
    <div className={cn("flex min-w-0 flex-col", userPools === null ? "gap-10" : "gap-7")}>
      {refreshTimedOut && accounts.asOf !== null ? (
        <p className="inline-flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{gt`Not refreshed · readings from ${{ time: dayClockText(accounts.asOf, now, clock) }}`}</span>
          <Button size="xs" variant="outline" onClick={retry}>
            <T>Try again</T>
          </Button>
        </p>
      ) : null}
      {forecastsUnavailable ? (
        <p className="text-xs text-muted-foreground">
          <T>
            Forecasts are unavailable: no machine could read its usage history. Meters show live
            readings.
          </T>
        </p>
      ) : null}
      <MachinesReporting
        read={accounts}
        frame={spendFrame}
        onRetry={refreshTimedOut ? null : retry}
      />
      <div className="flex min-w-0 flex-col gap-6">
        {userPools === null ? null : (
          <span className="px-2 text-xs text-muted-foreground">
            {m(
              msg`${plural(
                { count },
                {
                  one: part`${{ count }} account`,
                  other: part`${{ count }} accounts`,
                },
              )}`,
            )}
            {groups.some(
              (group) =>
                group.accounts.length > 1 && book?.pools.some(({ id }) => id === group.key),
            ) ? (
              <span className="block">{m(accountPoolCopy.usage.order)}</span>
            ) : null}
          </span>
        )}
        {pools.map(({ group, coverage, state: switchingState, next, moves }) => {
          const candidate = candidateOf(coverage, activity, m);
          const waiting = forecastsUnavailable
            ? null
            : gapWaitText(coverage, readings, (key) => lookOf(key).name, now, clock, m);
          const accountRows = group.accounts.map((account) => {
            const reading = readingOf(rowReadings, account.key);
            const move = moves.find((entry) => entry.fromAccountKey === account.key);
            return {
              account,
              reading,
              name: lookOf(account.key).name,
              state: accountRowState(account, reading, now),
              switching: {
                next: account.key === next,
                handOff:
                  move === undefined
                    ? null
                    : handOffText(move, lookOf(move.toAccountKey).name, now, clock, m),
                switches: switchesOfAccount(switchList.switches, account.key),
              },
            };
          });
          const turnOn =
            switchingState === "off" && rules !== null ? (
              <TurnOnSwitching rules={rules} connected={rulesConnected} />
            ) : null;
          return (
            <section
              key={group.key}
              data-pool={group.key}
              aria-label={group.name}
              className="flex flex-col"
            >
              <PoolHeader
                group={group}
                sentence={
                  userPools !== null
                    ? null
                    : forecastsUnavailable
                      ? "unavailable"
                      : poolSentence(coverage, now, clock, m)
                }
              />
              {accountRows.map(({ account, reading, name, state, switching }) => (
                <UsageAccountRow
                  key={account.key}
                  account={account}
                  name={name}
                  reading={reading}
                  state={state}
                  running={runningOn(account.key)}
                  resetCredits={accountResetCredits(account, machines)}
                  limits={accountLimitPresentations(account, presentations)}
                  context={rowContext}
                  switching={switching}
                  initiallyOpen={
                    search.account === account.key &&
                    firstPoolByAccount.get(account.key)?.key === group.key
                  }
                  {...(userPools === null
                    ? {}
                    : {
                        backup:
                          book?.memberships.some(
                            (row) =>
                              row.poolId === group.key &&
                              row.accountKey === account.key &&
                              !row.existence.removed &&
                              row.settings.backup,
                          ) ?? false,
                        firstPool:
                          firstPoolByAccount.get(account.key)?.key === group.key
                            ? null
                            : (firstPoolByAccount.get(account.key)?.name ?? null),
                      })}
                  onSignInAgain={(target) => signInAgain(target, account.key)}
                />
              ))}
              {waiting === null && turnOn === null ? null : (
                <GapLine waiting={waiting} candidate={candidate} action={turnOn} />
              )}
              {userPools !== null || forecastsUnavailable ? null : (
                <UsagePoolLanes
                  now={now}
                  clock={clock}
                  initiallyOpen={search.lanes === group.key}
                  rows={forecastLanes(
                    poolLanes(fleetPool(group, fleet), fleet, rowReadings, now),
                    readings,
                  ).map((lane) => {
                    const row = accountRows.find((entry) => entry.account.key === lane.accountKey);
                    return {
                      accountKey: lane.accountKey,
                      name: row?.name ?? lookOf(lane.accountKey).name,
                      icon: row?.account.icon ?? "house",
                      color: row?.account.color ?? neutralInk(34),
                      lane,
                      note:
                        row?.state.kind === "signInAgain"
                          ? row.account.signIns.some((signIn) => signIn.status === "expired")
                            ? gt`Sign-in expired`
                            : gt`Signed out`
                          : lane.segments.length === 0
                            ? gt`No reading yet`
                            : null,
                    };
                  })}
                />
              )}
            </section>
          );
        })}
      </div>
      {otherLimits}
      <UsageActivitySection
        activity={activity}
        readings={readings}
        environmentIds={frame.environmentIds}
        lookOf={lookOf}
        pauseCandidates={pauseCandidates}
        neutralBars={userPools !== null}
        footer={
          <UsageRecentSwitches
            list={switchList}
            nameOf={(key) => lookOf(key).name}
            now={now}
            clock={clock}
            labelOfEnvironment={labelOf}
            onRetry={() => refreshAccountSwitchList(switchList.failedEnvironments, switchInput)}
          />
        }
      />
      {dialog === null ? null : (
        <AddAccountDialog
          open={dialog.open}
          onOpenChange={(open) => setDialog({ ...dialog, open })}
          mode={dialog.mode}
          fleet={wholeFleet}
        />
      )}
    </div>
  );
}
