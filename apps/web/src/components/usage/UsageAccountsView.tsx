import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  ProviderDriverKind,
  type AccountKey,
  type EnvironmentId,
  type UsageAccountReading,
  type UsageActivityResult,
  type UsageMachine,
  type UsageProviderKind,
} from "@t3tools/contracts";
import { mergeAccountFleet, type AccountFleet } from "@t3tools/shared/accountRegistry";
import {
  forecastPoolCoverage,
  pickPauseCandidate,
  poolLanes,
  type PoolCoverage,
} from "@t3tools/shared/usageInsights";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
} from "@t3tools/shared/usageLimits";
import { collectExternalUsageLinks, collectLimitNotices } from "@t3tools/shared/usageLimitsCopy";
import * as DateTime from "effect/DateTime";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { ArrowUpRightIcon, CircleCheckIcon, GaugeIcon } from "lucide-react";
import { useState } from "react";

import { useAccountFleet } from "../../state/accounts";
import { environmentPresentations } from "../../state/presentation";
import {
  refreshUsageRead,
  useUsageAccounts,
  useUsageActivity,
  type UsageFleetView,
} from "../../state/usageInsights";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { AddAccountDialog, type AddAccountMode } from "../settings/AddAccountDialog";
import { poolGroups, type PoolGroup } from "../settings/accountsSettings.logic";
import { accountDisplayLabel, fleetAccount } from "../settings/addAccountDialog.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import {
  UsageAccountRow,
  type AccountResetCredits,
  type AccountRowContext,
  type SignInAgainTarget,
} from "./UsageAccountRow";
import {
  accountRowState,
  accountsPageState,
  boundInstances,
  clockText,
  consumerName,
  fleetPool,
  gapWaitText,
  liveReadings,
  poolSentence,
  readingOf,
  selectedSnapshots,
  type ClockContext,
} from "./usageAccounts.logic";
import { UsageActivitySection, type ActivityAccountLook } from "./UsageActivitySection";
import { UsageLimitsPooled } from "./UsageLimitsPooled";
import { UsagePoolLanes } from "./UsagePoolLanes";
import { PROVIDER_PRESENTATION } from "./usageProviders";
import { ledgerWindow, neutralInk, type SelectedEnvironment } from "./usageSpend.logic";
import {
  MachinesReporting,
  UnreadableEnvironments,
  useReadTimedOut,
  type SpendFrame,
} from "./UsageSpendView";

export interface AccountsFrame {
  /** The selected environments that can be read. */
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly selected: ReadonlyArray<SelectedEnvironment>;
  /** Null when every environment is selected. */
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly retryEnvironments: () => void;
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
      <h2 className="text-sm font-medium text-foreground">{group.name}</h2>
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

function GapLine({
  waiting,
  candidate,
}: {
  readonly waiting: string;
  readonly candidate: { readonly slug: string; readonly name: string } | null;
}) {
  const gt = useGT();
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 pt-1 text-xs text-foreground/80">
      <span>{waiting}</span>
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
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { fleet: wholeFleet, load, labelOf } = useAccountFleet();
  const hiddenDrivers = new Set<string>(
    [...frame.hiddenProviders].map((provider) => PROVIDER_PRESENTATION[provider].driverKind),
  );
  const selectedFleet =
    frame.selectedEnvironmentIds === null
      ? wholeFleet
      : mergeAccountFleet(selectedSnapshots(load.snapshots, frame.selectedEnvironmentIds));
  const fleet = visibleFleet(selectedFleet, hiddenDrivers);
  const accounts = useUsageAccounts(frame.environmentIds);
  const activity = useUsageActivity(frame.environmentIds);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const timedOut = useReadTimedOut(accounts.pending);
  const [dialog, setDialog] = useState<{
    readonly open: boolean;
    readonly mode: AddAccountMode;
  } | null>(null);
  const clock: ClockContext = { timeZone: frame.timeZone, hour12: frame.hour12, locale };
  const now = DateTime.makeUnsafe(frame.now);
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
    refreshUsageRead(frame.environmentIds, { _tag: "accounts" });
    refreshUsageRead(frame.environmentIds, { _tag: "activity" });
    frame.retryEnvironments();
  };
  const otherLimits = (
    <OtherLimits frame={frame} fleet={selectedFleet} hiddenDrivers={hiddenDrivers} />
  );

  if (frame.environmentIds.length === 0) return <UnreadableEnvironments frame={spendFrame} />;
  const pageState = accountsPageState(load, fleet.accounts);
  if (pageState === "loading") return <AccountsSkeleton />;
  if (pageState === "failed") {
    return (
      <>
        <Failure message={gt`Your accounts could not be read.`} onRetry={frame.retryEnvironments} />
        {otherLimits}
      </>
    );
  }
  if (pageState === "empty") {
    return (
      <div className="flex flex-col gap-8">
        <p className="text-sm text-muted-foreground">
          <T>
            No account is registered on the selected machines. Add one in{" "}
            <Link
              to="/settings/accounts"
              className="font-medium text-foreground underline-offset-4 hover:underline"
            >
              Settings → Accounts
            </Link>{" "}
            to see how long each one lasts.
          </T>
        </p>
        {otherLimits}
      </div>
    );
  }

  let readings: ReadonlyArray<UsageAccountReading>;
  const forecastsUnavailable = accounts.value === null && accounts.allUnavailable;
  if (accounts.value !== null) readings = accounts.value;
  else if (forecastsUnavailable) {
    readings = liveReadings(
      fleet,
      [...presentations].map(([environmentId, presentation]) => ({
        environmentId,
        providers: presentation.serverConfig?.providers ?? [],
      })),
      now,
    );
  } else if (accounts.pending && !timedOut) {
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

  const lookOf = (accountKey: AccountKey): ActivityAccountLook => {
    const account = fleetAccount(wholeFleet, accountKey);
    return account === null
      ? { name: gt`Unknown account`, color: neutralInk(34) }
      : { name: accountDisplayLabel(account, wholeFleet, m), color: account.color };
  };
  const missingMachines = new Map<EnvironmentId, UsageMachine>(
    accounts.missingMachines.map((machine) => [machine.environmentId, machine]),
  );
  const rowContext: AccountRowContext = {
    environmentIds: frame.environmentIds,
    clock,
    now,
    labelOfEnvironment: labelOf,
    missingMachines,
    forecastsUnavailable,
  };
  const resetCreditsOf = (key: AccountKey): ReadonlyArray<AccountResetCredits> =>
    (fleetAccount(fleet, key)?.signIns ?? []).flatMap((signIn) => {
      const credits = presentations
        .get(signIn.environmentId)
        ?.serverConfig?.providers.find((provider) => provider.instanceId === signIn.instanceId)
        ?.usageLimits?.resetCredits;
      return credits && credits.availableCount > 0
        ? [{ environmentId: signIn.environmentId, instanceId: signIn.instanceId, credits }]
        : [];
    });
  const runningOn = (key: AccountKey) =>
    activity.value === null
      ? null
      : activity.value.rows.filter((row) =>
          row.accounts.some((account) => account.accountKey === key),
        );
  const signInAgain = (target: SignInAgainTarget, accountKey: AccountKey) =>
    setDialog({ open: true, mode: { kind: "signInAgain", accountKey, ...target } });

  const pools = poolGroups(fleet, m).map((group) => {
    const coverage = forecastPoolCoverage(fleetPool(group, fleet), fleet, readings, now);
    return { group, coverage };
  });
  const pauseCandidates = new Set(
    pools.flatMap(({ coverage }) => {
      const candidate = candidateOf(coverage, activity, m);
      return candidate === null ? [] : [candidate.slug];
    }),
  );

  return (
    <div className="flex flex-col gap-10">
      {timedOut && accounts.asOf !== null ? (
        <p className="inline-flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{gt`Not refreshed · readings from ${{ time: clockText(accounts.asOf, clock) }}`}</span>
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
      <MachinesReporting read={accounts} frame={spendFrame} onRetry={timedOut ? null : retry} />
      <div className="flex flex-col gap-6">
        {pools.map(({ group, coverage }) => {
          const candidate = candidateOf(coverage, activity, m);
          const waiting = forecastsUnavailable
            ? null
            : gapWaitText(coverage, readings, (key) => lookOf(key).name, clock, m);
          const accountRows = group.accounts.map((account) => {
            const reading = readingOf(readings, account.key);
            return {
              account,
              reading,
              name: accountDisplayLabel(account, wholeFleet, m),
              state: accountRowState(account, reading, wholeFleet, now),
            };
          });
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
                  forecastsUnavailable ? "unavailable" : poolSentence(coverage, now, clock, m)
                }
              />
              {accountRows.map(({ account, reading, name, state }) => (
                <UsageAccountRow
                  key={account.key}
                  account={account}
                  name={name}
                  reading={reading}
                  state={state}
                  running={runningOn(account.key)}
                  resetCredits={resetCreditsOf(account.key)}
                  context={rowContext}
                  onSignInAgain={(target) => signInAgain(target, account.key)}
                />
              ))}
              {waiting === null ? null : <GapLine waiting={waiting} candidate={candidate} />}
              {forecastsUnavailable ? null : (
                <UsagePoolLanes
                  now={now}
                  clock={clock}
                  rows={poolLanes(fleetPool(group, fleet), fleet, readings, now).map((lane) => {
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
