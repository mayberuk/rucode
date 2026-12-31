import { Link } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageConsumer, UsageWindowForecast } from "@t3tools/contracts/usageLedger";
import type { AccountFleetAccount } from "@t3tools/shared/accountRegistry";
import { formatPercent } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale, useMessages } from "gt-react";
import {
  CircleDashedIcon,
  LayoutDashboardIcon,
  MessageSquareIcon,
  OrbitIcon,
  SquareTerminalIcon,
  TextIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import type * as DateTime from "effect/DateTime";
import type { ReactElement, ReactNode } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useThreadRefs } from "../../state/entities";
import { refreshUsageRead, useUsageWindow } from "../../state/usageInsights";
import { AccountSwatch } from "../settings/AccountAppearancePicker";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Skeleton } from "../ui/skeleton";
import {
  consumerName,
  consumerTarget,
  contributorRows,
  windowMovementText,
  type ClockContext,
} from "./usageAccounts.logic";
import { neutralInk } from "./usageSpend.logic";
import { useReadTimedOut } from "./UsageSpendView";

const CONSUMER_ICONS: Record<UsageConsumer["kind"], LucideIcon> = {
  initiative: LayoutDashboardIcon,
  coordinator: OrbitIcon,
  thread: MessageSquareIcon,
  terminal: SquareTerminalIcon,
  textGeneration: TextIcon,
  unknown: CircleDashedIcon,
};

export function ConsumerIcon({ kind }: { readonly kind: UsageConsumer["kind"] }) {
  const Icon = CONSUMER_ICONS[kind];
  return <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

const linkClass =
  "min-w-0 truncate rounded-sm text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** A consumer's name: initiatives open their cost, threads open the thread, the rest are plain. */
export function ConsumerName({
  consumer,
  className,
}: {
  readonly consumer: UsageConsumer;
  readonly className?: string;
}) {
  const m = useMessages();
  const threads = useThreadRefs();
  const target = consumerTarget(consumer);
  const name = consumerName(consumer, m);
  if (target?.kind === "initiative") {
    return (
      <Link
        to="/usage"
        search={{ view: "cost", group: "initiative", filter: `initiative:${target.slug}` }}
        className={linkClass}
      >
        {name}
      </Link>
    );
  }
  const thread =
    target?.kind === "thread" ? threads.find((ref) => ref.threadId === target.threadId) : undefined;
  if (thread !== undefined) {
    return (
      <Link
        to="/$environmentId/$threadId"
        params={{ environmentId: thread.environmentId, threadId: thread.threadId }}
        className={linkClass}
      >
        {name}
      </Link>
    );
  }
  return (
    <span
      className={
        className ?? (consumer.kind === "unknown" ? "truncate text-muted-foreground" : "truncate")
      }
    >
      {name}
    </span>
  );
}

function Contributors({
  account,
  window,
  environmentIds,
  now,
  clock,
  switches,
}: {
  readonly account: AccountFleetAccount;
  readonly window: UsageWindowForecast;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly now: DateTime.Utc;
  readonly clock: ClockContext;
  readonly switches: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const query = { accountKey: account.key, windowId: window.windowId };
  const read = useUsageWindow(environmentIds, query);
  const timedOut = useReadTimedOut(read.value === null && read.pending);
  if (read.value === null) {
    if (read.pending && !timedOut) {
      return (
        <div className="flex flex-col gap-2" aria-busy>
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-4" />
          <Skeleton className="h-4" />
        </div>
      );
    }
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <span>
          {read.allUnavailable
            ? gt`Usage history is unavailable, so this window cannot be broken down.`
            : gt`This window's use could not be read.`}
        </span>
        {read.allUnavailable ? null : (
          <Button
            size="xs"
            variant="outline"
            onClick={() => refreshUsageRead(environmentIds, { _tag: "window", query })}
          >
            <T>Try again</T>
          </Button>
        )}
      </div>
    );
  }
  const movement = windowMovementText(read.value, now, { ...clock, locale }, showUsed, m);
  const rows = contributorRows(read.value);
  return (
    <>
      {movement === null ? null : <p className="text-muted-foreground tabular-nums">{movement}</p>}
      {rows.length === 0 ? (
        <p className="text-muted-foreground">
          {window.usedPercent > 0
            ? gt`No machine that answered recorded what used this window.`
            : gt`Nothing used this window yet.`}
        </p>
      ) : (
        <ul aria-label={gt`Contributors`} className="flex flex-col gap-2">
          {rows.map((row) => {
            const unknown = row.consumer.kind === "unknown";
            return (
              <li
                key={`${row.consumer.kind}:${row.consumer.key}`}
                data-consumer={row.consumer.kind}
                className="grid grid-cols-[minmax(0,1fr)_4.5rem_2.5rem] items-center gap-x-3"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <ConsumerIcon kind={row.consumer.kind} />
                  <ConsumerName consumer={row.consumer} />
                </span>
                <span aria-hidden className="block h-0.5 rounded-full bg-muted">
                  <span
                    className="block h-0.5 rounded-full"
                    style={{
                      width: `${row.share * 100}%`,
                      backgroundColor: unknown ? neutralInk(34) : account.color,
                    }}
                  />
                </span>
                <span
                  className={
                    unknown
                      ? "text-end text-muted-foreground tabular-nums"
                      : "text-end text-foreground tabular-nums"
                  }
                >
                  {row.points === null ? null : formatPercent(row.points / 100, 0, locale)}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {switches}
      <p className="border-t border-border/60 pt-2 text-muted-foreground">
        <T>Shares are estimated from token records.</T>
      </p>
    </>
  );
}

/**
 * Opens what used one window of an account, from whichever trigger the caller renders. The read
 * starts when the popover opens. `switches` takes the account switches inside this window.
 */
export function UsageWindowContributors({
  account,
  accountName,
  window,
  environmentIds,
  now,
  clock,
  trigger,
  children,
  switches = null,
}: {
  readonly account: AccountFleetAccount;
  readonly accountName: string;
  readonly window: UsageWindowForecast;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly now: DateTime.Utc;
  readonly clock: ClockContext;
  readonly trigger: ReactElement;
  readonly children: ReactNode;
  readonly switches?: ReactNode;
}) {
  const gt = useGT();
  return (
    <Popover>
      <PopoverTrigger render={trigger}>{children}</PopoverTrigger>
      <PopoverPopup side="bottom" align="start" width="lg" padding="compact">
        <div className="flex flex-col gap-2.5 text-xs">
          <div className="flex items-center gap-2">
            <AccountSwatch icon={account.icon} color={account.color} />
            <div className="min-w-0 flex-1">
              <PopoverTitle>
                {gt`What used ${{ account: accountName }}'s ${{ window: window.label }} window`}
              </PopoverTitle>
            </div>
            <PopoverClose render={<Button size="icon-xs" variant="ghost" aria-label={gt`Close`} />}>
              <XIcon aria-hidden />
            </PopoverClose>
          </div>
          <Contributors
            account={account}
            window={window}
            environmentIds={environmentIds}
            now={now}
            clock={clock}
            switches={switches}
          />
        </div>
      </PopoverPopup>
    </Popover>
  );
}
