import { Link } from "@tanstack/react-router";
import type { AccountSwitchRecord } from "@t3tools/contracts/accountSwitching";
import type { AccountKey } from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { T, part, plural, useGT, useLocale, useMessages } from "gt-react";
import { ArrowRightLeftIcon, ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useAccountFleet } from "../../state/accounts";
import {
  refreshAccountSwitchList,
  useAccountSwitchList,
  type AccountSwitchListView,
} from "../../state/accountSwitchList";
import { accountDisplayLabel, fleetAccount } from "../settings/addAccountDialog.logic";
import { Button, InlineButton } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { dayClockText, type ClockContext } from "./usageAccounts.logic";
import { plainRowClass } from "./UsageSpendView";
import {
  recentSwitchesSince,
  splitRecentSwitches,
  SWITCH_LIST_LIMIT,
  switchesOfAccount,
  switchMoveText,
  switchThreadName,
} from "./usageSwitches.logic";

type NameOf = (accountKey: AccountKey | undefined) => string;

const threadLinkClass =
  "min-w-0 truncate rounded-sm text-foreground/80 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function ThreadLink({ record }: { readonly record: AccountSwitchRecord }) {
  const m = useMessages();
  return (
    <Link
      to="/$environmentId/$threadId"
      params={{ environmentId: record.environmentId, threadId: record.threadId }}
      className={threadLinkClass}
    >
      {switchThreadName(record, m)}
    </Link>
  );
}

function SwitchEntry({
  record,
  nameOf,
  now,
  clock,
}: {
  readonly record: AccountSwitchRecord;
  readonly nameOf: NameOf;
  readonly now: DateTime.Utc;
  readonly clock: ClockContext;
}) {
  const m = useMessages();
  return (
    <span data-switch={record.switchId} className="inline-flex min-w-0 items-baseline gap-1.5">
      <span className="shrink-0 tabular-nums">{dayClockText(record.at, now, clock)}</span>
      <ThreadLink record={record} />
      <span className="shrink-0 whitespace-nowrap">{switchMoveText(record, nameOf, m)}</span>
    </span>
  );
}

function FailedMachines({
  list,
  labelOf,
  onRetry,
}: {
  readonly list: AccountSwitchListView;
  readonly labelOf: (environmentId: EnvironmentId) => string;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  if (list.failedEnvironments.length === 0) return null;
  const machines = new Intl.ListFormat(locale, { type: "conjunction" }).format(
    list.failedEnvironments.map(labelOf),
  );
  return (
    <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span>{gt`Switches on ${{ machines }} could not be read.`}</span>
      <Button size="xs" variant="outline" disabled={list.pending} onClick={onRetry}>
        <T>Try again</T>
      </Button>
    </p>
  );
}

/**
 * One line of the last week's switches under What's using your accounts: the newest two, then the
 * rest behind "N more". Nothing shows while the lists load or when there were none.
 */
export function UsageRecentSwitches({
  list,
  nameOf,
  now,
  clock,
  labelOfEnvironment,
  onRetry,
}: {
  readonly list: AccountSwitchListView;
  readonly nameOf: NameOf;
  readonly now: DateTime.Utc;
  readonly clock: ClockContext;
  readonly labelOfEnvironment: (environmentId: EnvironmentId) => string;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [showRest, setShowRest] = useState(false);
  const context = { ...clock, locale };
  const failed = <FailedMachines list={list} labelOf={labelOfEnvironment} onRetry={onRetry} />;
  if (list.switches.length === 0) {
    return list.pending ? null : <div className="px-2 pt-2">{failed}</div>;
  }
  const { shown, rest } = splitRecentSwitches(list.switches);
  return (
    <div
      role="group"
      aria-label={gt`Recent switches`}
      className="flex flex-col gap-1 px-2 pt-2 text-xs text-muted-foreground"
    >
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <ArrowRightLeftIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="text-foreground/80">{gt`Recent switches`}</span>
        {shown.map((record) => (
          <span key={record.switchId} className="inline-flex min-w-0 items-baseline gap-2">
            <span aria-hidden>·</span>
            <SwitchEntry record={record} nameOf={nameOf} now={now} clock={context} />
          </span>
        ))}
        {rest.length === 0 ? null : (
          <>
            <span aria-hidden>·</span>
            <InlineButton aria-expanded={showRest} onClick={() => setShowRest(!showRest)}>
              {gt`${plural(
                { count: rest.length },
                {
                  one: part`${{ count: rest.length }} more`,
                  other: part`${{ count: rest.length }} more`,
                },
              )}`}
              {showRest ? <ChevronUpIcon aria-hidden /> : <ChevronDownIcon aria-hidden />}
            </InlineButton>
          </>
        )}
      </p>
      {showRest ? (
        <ul aria-label={gt`Earlier switches`} className="flex flex-col ps-5.5">
          {rest.map((record) => (
            <li key={record.switchId} className="flex h-7 min-w-0 items-center">
              <SwitchEntry record={record} nameOf={nameOf} now={now} clock={context} />
            </li>
          ))}
        </ul>
      ) : null}
      {failed}
    </div>
  );
}

/** The account's switches inside one usage window, for What used this window. */
export function WindowSwitches({
  switches,
  nameOf,
  now,
  clock,
}: {
  readonly switches: ReadonlyArray<AccountSwitchRecord>;
  readonly nameOf: NameOf;
  readonly now: DateTime.Utc;
  readonly clock: ClockContext;
}) {
  const gt = useGT();
  if (switches.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 border-t border-border/60 pt-2 text-muted-foreground">
      <span>{gt`Switches in this window`}</span>
      <ul className="flex flex-col gap-1">
        {switches.map((record) => (
          <li key={record.switchId} className="flex min-w-0 items-center gap-1.5">
            <ArrowRightLeftIcon aria-hidden className="size-3.5 shrink-0" />
            <SwitchEntry record={record} nameOf={nameOf} now={now} clock={clock} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Switches this week, from or to one account, for its Cost detail. */
export function UsageAccountSwitches({
  environmentIds,
  accountKey,
  now,
  timeZone,
  hour12,
}: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly accountKey: AccountKey;
  /** Advances only on refresh, like the period's own end. */
  readonly now: DateTime.Utc;
  readonly timeZone: string;
  readonly hour12: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { fleet, labelOf } = useAccountFleet();
  const input = {
    since: recentSwitchesSince(DateTime.toEpochMillis(now)),
    accountKeys: [accountKey],
    limit: SWITCH_LIST_LIMIT,
  };
  const list = useAccountSwitchList(environmentIds, input);
  const clock = { timeZone, hour12, locale };
  const nameOf = (key: AccountKey | undefined) => {
    const account = fleetAccount(fleet, key);
    return account === null ? gt`Unknown account` : accountDisplayLabel(account, fleet, m);
  };
  const switches = switchesOfAccount(list.switches, accountKey);
  const count = switches.length;
  let body: ReactNode;
  if (count === 0 && list.pending) body = <Skeleton className="h-10" />;
  else if (count === 0) {
    body =
      list.failedEnvironments.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {gt({ context: "no switches this week" })`None`}
        </p>
      ) : null;
  } else {
    body = (
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-right text-xs whitespace-nowrap text-muted-foreground">
            <th className="py-2 pl-2 text-left font-normal">{gt`Time`}</th>
            <th className="w-full py-2 pl-6 text-left font-normal">
              {gt({ context: "usage group by option" })`Thread`}
            </th>
            <th className="py-2 pr-2 pl-6 text-left font-normal">
              {gt({ context: "account switch column heading" })`Move`}
            </th>
          </tr>
        </thead>
        <tbody>
          {switches.map((record) => (
            <tr key={record.switchId} data-switch={record.switchId} className={plainRowClass}>
              <td className="py-2.5 pl-2 text-left">{dayClockText(record.at, now, clock)}</td>
              <td className="max-w-0 py-2.5 pl-6 text-left">
                <span className="flex min-w-0">
                  <ThreadLink record={record} />
                </span>
              </td>
              <td className="py-2.5 pr-2 pl-6 text-left">{switchMoveText(record, nameOf, m)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }
  return (
    <section aria-labelledby="usage-account-switches" className="flex min-w-0 flex-col gap-2">
      <div className="flex h-6 items-center justify-between gap-3">
        <h2 id="usage-account-switches" className="text-sm font-medium text-foreground">
          {gt`Switches this week`}
        </h2>
        {count === 0 ? null : (
          <p className="text-xs text-muted-foreground tabular-nums">
            {gt`${plural(
              { count },
              { one: part`${{ count }} switch`, other: part`${{ count }} switches` },
            )}`}
          </p>
        )}
      </div>
      {body}
      <FailedMachines
        list={list}
        labelOf={labelOf}
        onRetry={() => refreshAccountSwitchList(list.failedEnvironments, input)}
      />
    </section>
  );
}
