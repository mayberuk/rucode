import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { AccountSwitchRecord } from "@t3tools/contracts/accountSwitching";
import type { AccountKey } from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  UsageAccountReading,
  UsageActivityRow,
  UsageMachine,
  UsageWindowForecast,
} from "@t3tools/contracts/usageLedger";
import { accountStateText, type AccountState } from "@t3tools/client-runtime/state/accountPoolText";
import type { PoolCandidate } from "@t3tools/shared/accountPools";
import type { AccountFleetAccount } from "@t3tools/shared/accountRegistry";
import {
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { collectExternalUsageLinks, collectLimitNotices } from "@t3tools/shared/usageLimitsCopy";
import * as DateTime from "effect/DateTime";
import { T, part, plural, useGT, useLocale, useMessages } from "gt-react";
import { BarChart3Icon, ChevronRightIcon, MonitorIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useAccountPoolWords } from "../../hooks/useAccountPoolWords";
import { cn } from "../../lib/utils";
import { accountPoolCopy } from "../../state/accountPoolCopy";
import { accountEnvironment } from "../../state/accounts";
import { AccountStateText } from "../AccountStateText";
import { AccountSwatch } from "../settings/AccountAppearancePicker";
import { accountRowStatus } from "../settings/accountsSettings.logic";
import { Button } from "../ui/button";
import { LimitWindows, ResetCredits } from "./UsageLimits";
import { ExternalUsageLinks, LimitNotices } from "./UsageLimitsPooled";
import {
  dayClockText,
  readingStatusText,
  redactAddresses,
  toServerWindow,
  usagePlanName,
  type AccountResetCredits,
  type AccountRowState,
  type ClockContext,
} from "./usageAccounts.logic";
import { WindowSwitches } from "./UsageRecentSwitches";
import { switchesInWindow } from "./usageSwitches.logic";
import { ConsumerIcon, ConsumerName, UsageWindowContributors } from "./UsageWindowContributors";

export interface SignInAgainTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}

export interface AccountRowContext {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly clock: ClockContext;
  readonly now: DateTime.Utc;
  readonly labelOfEnvironment: (environmentId: EnvironmentId) => string;
  /** The machines whose sign-ins were read, as a list; null when every machine was. */
  readonly readMachines: string | null;
  /** Machines in the fleet read that did not answer, by id. */
  readonly missingMachines: ReadonlyMap<EnvironmentId, UsageMachine>;
  readonly forecastsUnavailable: boolean;
  readonly nameOfAccount: (accountKey: AccountKey | undefined) => string;
}

export interface AccountRowSwitching {
  /** New threads in the pool start on this account. */
  readonly next: boolean;
  /** "Hands off to Spare at 5% left, about 14:45"; null when no move is expected. */
  readonly handOff: string | null;
  /** The last week's switches from or to the account. */
  readonly switches: ReadonlyArray<AccountSwitchRecord>;
}

function SignInAgainButton({
  target,
  accountName,
  onSignInAgain,
}: {
  readonly target: SignInAgainTarget;
  readonly accountName: string;
  readonly onSignInAgain: (target: SignInAgainTarget) => void;
}) {
  const gt = useGT();
  const allowed = useAtomValue(accountEnvironment.update.permissionAtom(target.environmentId));
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={!allowed}
      aria-label={gt`Sign in again to ${{ account: accountName }}`}
      className="relative z-10"
      onClick={() => onSignInAgain(target)}
    >
      <T>Sign in again</T>
    </Button>
  );
}

function Meter({
  window,
  color,
  faded,
  nowMs,
  showPace,
  showUsed,
}: {
  readonly window: UsageWindowForecast;
  readonly color: string;
  readonly faded: boolean;
  readonly nowMs: number;
  readonly showPace: boolean;
  readonly showUsed: boolean;
}) {
  const server = toServerWindow(window);
  const displayed = usageLimitDisplayPercent(remainingPercent(server), showUsed);
  const timeLeft = showPace ? paceRemainingPercent(server, nowMs) : null;
  return (
    <span aria-hidden className="relative block h-4">
      <span
        className={cn(
          "absolute inset-x-0 inset-y-[5px] rounded-full",
          showPace ? "bg-muted" : "bg-muted-foreground/20",
        )}
      />
      {displayed > 0 ? (
        <span
          className={cn(
            "absolute inset-y-[5px] left-0 rounded-full",
            faded && "opacity-40",
            !showPace && "bg-foreground/75",
          )}
          style={{ width: `${displayed}%`, backgroundColor: showPace ? color : undefined }}
        />
      ) : null}
      {timeLeft === null || faded ? null : (
        <span
          className="absolute inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
          style={{ left: `${usageLimitDisplayPercent(timeLeft, showUsed)}%` }}
        />
      )}
    </span>
  );
}

function percentText(window: UsageWindowForecast, showUsed: boolean, gt: ReturnType<typeof useGT>) {
  const remaining = remainingPercent(toServerWindow(window));
  return showUsed
    ? gt`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
    : gt`${{ remaining }}% left`;
}

/** What is wrong with a pooled account's sign-in, and where; null when nothing known is. */
function signInTrouble(
  account: AccountFleetAccount,
  state: AccountRowState,
  { labelOfEnvironment, readMachines }: AccountRowContext,
): { readonly state: AccountState; readonly machine: string | null } | null {
  const { signIns } = account;
  if (state.kind === "signInAgain") {
    const only = signIns.length === 1 ? signIns[0] : undefined;
    return { state: "signedOut", machine: only ? labelOfEnvironment(only.environmentId) : null };
  }
  if (state.kind !== "signInProblem") return null;
  if (signIns.length === 0) {
    return readMachines === "" ? null : { state: "signedOut", machine: readMachines };
  }
  const other = signIns.find(({ status }) => status === "mismatch");
  if (other) return { state: "otherLogin", machine: labelOfEnvironment(other.environmentId) };
  const unchecked = signIns.filter(({ status }) => status === "unknown");
  const usable = signIns.some(({ status }) => status === "signedIn" || status === "expiring");
  if (state.window !== null || usable) return null;
  return {
    state: "checking",
    machine: unchecked.length === 1 ? labelOfEnvironment(unchecked[0]!.environmentId) : null,
  };
}

/** One account: its identity, one meter for the window with the least left, and a short status. */
export function UsageAccountRow({
  account,
  name,
  reading,
  state,
  running,
  resetCredits,
  limits,
  context,
  switching,
  initiallyOpen,
  pooled,
  backup = false,
  onSignInAgain,
}: {
  readonly account: AccountFleetAccount;
  readonly name: string;
  readonly reading: UsageAccountReading | null;
  readonly state: AccountRowState;
  /** What runs on the account now; null while that is unknown. */
  readonly running: ReadonlyArray<UsageActivityRow> | null;
  readonly resetCredits: AccountResetCredits | null;
  /** The account's own provider instances, for the notices and links beside its limits. */
  readonly limits: LimitPresentations;
  readonly context: AccountRowContext;
  readonly switching: AccountRowSwitching;
  /** Opens expanded and scrolls into view, for a link to this account. */
  readonly initiallyOpen: boolean;
  /** The account as its pool sees it; null for one in no pool, absent before pools. */
  readonly pooled?: Pick<PoolCandidate, "limit" | "backAt"> | null;
  readonly backup?: boolean;
  readonly onSignInAgain: (target: SignInAgainTarget) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const [open, setOpen] = useState(initiallyOpen);
  const rowRef = useRef<HTMLDivElement>(null);
  const detailId = useId();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the page to the row a link opened, once, after it mounts
  useEffect(() => {
    if (initiallyOpen) rowRef.current?.scrollIntoView({ block: "start" });
  }, [initiallyOpen]);
  const clock = { ...context.clock, locale };
  const nowMs = DateTime.toEpochMillis(context.now);
  const plan = usagePlanName(account);
  const inPools = pooled !== undefined;
  const tightest = "window" in state ? state.window : null;
  const tightestLeft = tightest === null ? 0 : remainingPercent(toServerWindow(tightest));
  const { limit, backAt } = pooled?.limit
    ? pooled
    : tightest === null
      ? { limit: null, backAt: null }
      : {
          limit: {
            kind: tightest.kind,
            leftPercent: tightestLeft,
            resetsAt: tightest.resetsAt,
            state: tightestLeft > 0 ? ("open" as const) : ("reached" as const),
          },
          backAt: tightestLeft > 0 ? null : tightest.resetsAt,
        };
  const meterWindow =
    inPools && tightest !== null
      ? (reading?.windows.find(
          (window) =>
            window.kind === limit?.kind &&
            remainingPercent(toServerWindow(window)) === Math.round(limit.leftPercent),
        ) ?? tightest)
      : tightest;
  const words = useAccountPoolWords(nowMs);
  const limitText = accountStateText(
    { limit, backAt, readAt: tightest?.stale ? tightest.observedAt : null },
    { account: name, machine: null },
    words,
  );
  const trouble = inPools ? signInTrouble(account, state, context) : null;
  const troubleText =
    trouble && accountStateText(trouble.state, { account: name, machine: trouble.machine }, words);
  const signInStatus =
    state.kind === "signInAgain" || state.kind === "signInProblem"
      ? accountRowStatus(account, context.now, m, context.readMachines)
      : null;
  const contributorsWindow =
    reading?.windows.find((window) => window.kind === "session") ?? meterWindow;
  const windowSwitches = (window: UsageWindowForecast) => (
    <WindowSwitches
      switches={switchesInWindow(switching.switches, account.key, window, context.now)}
      nameOf={context.nameOfAccount}
      now={context.now}
      clock={clock}
    />
  );

  const meter =
    meterWindow === null ? null : (
      <UsageWindowContributors
        account={account}
        accountName={name}
        window={meterWindow}
        environmentIds={context.environmentIds}
        now={context.now}
        clock={clock}
        switches={windowSwitches(meterWindow)}
        trigger={
          <button
            type="button"
            aria-label={gt`What used ${{ account: name }}'s ${{ window: meterWindow.label }} window? ${{ percent: inPools ? limitText.long : percentText(meterWindow, showUsed, gt) }}`}
            className="relative z-10 -m-1 flex min-w-0 cursor-pointer flex-col rounded-md p-1 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        {inPools ? (
          <span className="text-xs text-foreground tabular-nums">
            <AccountStateText
              text={limitText}
              className={cn(limit?.state !== "open" && "font-medium")}
            />
            {limitText.when ? (
              <span className="text-muted-foreground">
                {" · "}
                <span className="whitespace-nowrap">{limitText.when}</span>
              </span>
            ) : null}
          </span>
        ) : (
          <span className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs">
            <span>
              <span className="text-muted-foreground">{meterWindow.label} · </span>
              <span className="font-medium text-foreground tabular-nums">
                {percentText(meterWindow, showUsed, gt)}
              </span>
            </span>
            {meterWindow.resetsAt === null ? null : (
              <span className="min-w-0 max-w-full text-muted-foreground wrap-anywhere tabular-nums">
                {dayClockText(meterWindow.resetsAt, context.now, clock)}
              </span>
            )}
          </span>
        )}
        <Meter
          window={meterWindow}
          color={account.color}
          faded={meterWindow.stale}
          nowMs={nowMs}
          showPace={!inPools}
          showUsed={showUsed}
        />
      </UsageWindowContributors>
    );

  const review = (
    <Link
      to="/settings/accounts"
      aria-label={gt`Review ${{ account: name }} in Settings`}
      className="relative z-10 -mx-1 inline-flex shrink-0 items-center gap-0.5 rounded-sm px-1 text-xs font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <T>Review</T>
      <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground" />
    </Link>
  );
  const troubleLabel = troubleText ? (
    <AccountStateText
      text={troubleText}
      className="relative z-10 w-fit text-xs text-warning-foreground"
    />
  ) : null;
  let middle =
    meter ??
    (inPools ? (
      (troubleLabel ?? (
        <AccountStateText
          text={limitText}
          className="relative z-10 w-fit text-xs text-muted-foreground"
        />
      ))
    ) : (
      <span className="text-xs text-muted-foreground">{gt`No reading yet`}</span>
    ));
  let status: ReactNode = null;
  switch (state.kind) {
    case "signInAgain":
      middle = troubleLabel ?? (
        <span className="text-xs text-muted-foreground">{signInStatus?.text}</span>
      );
      status = (
        <SignInAgainButton target={state} accountName={name} onSignInAgain={onSignInAgain} />
      );
      break;
    case "signInProblem":
      status = inPools ? (
        troubleLabel === null ? null : (
          <span className="inline-flex min-w-0 items-center justify-end gap-1.5">
            {meter === null ? null : troubleLabel}
            {review}
          </span>
        )
      ) : (
        <span className="inline-flex min-w-0 items-center justify-end gap-1.5 text-xs">
          {signInStatus?.attention ? (
            <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
          ) : null}
          <span
            className={cn(
              "min-w-0 wrap-anywhere",
              signInStatus?.attention ? "text-warning-foreground" : "text-muted-foreground",
            )}
          >
            {signInStatus?.text}
          </span>
          {state.window?.stale ? (
            <span className="min-w-0 text-muted-foreground wrap-anywhere">
              {readingStatusText(
                { kind: "stale", window: state.window },
                context.now,
                clock,
                showUsed,
                m,
              )}
            </span>
          ) : null}
          {review}
        </span>
      );
      break;
    case "noReading":
      if (switching.next) {
        status = (
          <span className="min-w-0 text-xs text-muted-foreground wrap-anywhere">
            {gt({ context: "the account new threads start on" })`Next`}
          </span>
        );
      }
      break;
    case "stale":
    case "live": {
      const text = readingStatusText(
        state,
        context.now,
        clock,
        showUsed,
        m,
        switching.next,
        inPools,
      );
      status = text ? (
        <span className="min-w-0 text-xs text-muted-foreground wrap-anywhere">{text}</span>
      ) : null;
      break;
    }
  }

  return (
    <div
      ref={rowRef}
      data-account-row={account.key}
      className={cn("scroll-mt-4", inPools && "border-t")}
    >
      <div
        className={cn(
          "relative grid min-h-12 items-center gap-x-8 rounded-lg px-2 hover:bg-muted/50 has-focus-visible:bg-muted/50",
          inPools
            ? "gap-y-1 py-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,10rem)]"
            : "grid-cols-[minmax(0,15rem)_minmax(0,17rem)_minmax(0,1fr)] max-md:grid-cols-[minmax(0,1fr)_minmax(0,12rem)] max-md:gap-x-4 max-md:py-1.5",
        )}
      >
        <button
          type="button"
          aria-expanded={open}
          aria-controls={detailId}
          className="flex min-w-0 cursor-pointer items-center gap-2 text-start outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
          onClick={() => setOpen(!open)}
        >
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
          <AccountSwatch icon={account.icon} color={account.color} />
          <span
            className={cn(
              "flex min-w-0",
              inPools ? "flex-col" : "flex-wrap items-baseline gap-x-1.5",
            )}
          >
            <span dir="auto" className="min-w-0 text-sm text-foreground wrap-break-word">
              {name}
            </span>
            {plan === null && !backup ? null : (
              <span className="min-w-0 text-xs text-muted-foreground wrap-anywhere">
                {[plan, backup ? m(accountPoolCopy.poolDetails.backup) : null]
                  .filter((part) => part !== null)
                  .join(" · ")}
              </span>
            )}
          </span>
        </button>
        <span className={cn("contents", inPools && "max-md:grid max-md:ps-5.5")}>{middle}</span>
        {status === null && inPools ? null : (
          <span
            className={cn(
              "flex min-w-0 justify-end max-md:justify-start max-md:ps-5.5",
              !inPools && "max-md:col-span-2",
            )}
          >
            {status}
          </span>
        )}
      </div>
      {open ? (
        <AccountDetail
          id={detailId}
          account={account}
          name={name}
          reading={reading}
          running={running}
          resetCredits={resetCredits}
          limits={limits}
          contributorsWindow={contributorsWindow}
          contributorsSwitches={
            contributorsWindow === null ? null : windowSwitches(contributorsWindow)
          }
          handOff={switching.handOff}
          context={{ ...context, clock }}
        />
      ) : null}
    </div>
  );
}

function AccountDetail({
  id,
  account,
  name,
  reading,
  running,
  resetCredits,
  limits,
  contributorsWindow,
  contributorsSwitches,
  handOff,
  context,
}: {
  readonly id: string;
  readonly account: AccountFleetAccount;
  readonly name: string;
  readonly reading: UsageAccountReading | null;
  readonly running: ReadonlyArray<UsageActivityRow> | null;
  readonly resetCredits: AccountResetCredits | null;
  readonly limits: LimitPresentations;
  readonly contributorsWindow: UsageWindowForecast | null;
  readonly contributorsSwitches: ReactNode;
  readonly handOff: string | null;
  readonly context: AccountRowContext;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = DateTime.toEpochMillis(context.now);
  const windows = reading?.windows ?? [];
  return (
    <div
      id={id}
      className="grid min-w-0 gap-x-10 gap-y-4 ps-7 pe-2 pt-1 pb-4 sm:ps-14 md:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]"
    >
      <div className="flex min-w-0 flex-col gap-2">
        {windows.length === 0 ? (
          <p className="text-xs text-muted-foreground">{gt`No reading yet`}</p>
        ) : (
          <LimitWindows
            driver={ProviderDriverKind.make(account.provider)}
            accentColor={account.color}
            windows={windows.map(toServerWindow)}
            now={nowMs}
            compact
          />
        )}
        {resetCredits === null ? null : (
          <ResetCredits
            key={`${resetCredits.environmentId}:${resetCredits.instanceId}`}
            environmentId={resetCredits.environmentId}
            input={{ instanceId: resetCredits.instanceId }}
            credits={resetCredits.credits}
            now={nowMs}
          />
        )}
        <LimitNotices
          notices={[
            ...new Set(collectLimitNotices(limits, m).map((notice) => redactAddresses(notice, m))),
          ]}
        />
        <ExternalUsageLinks
          links={collectExternalUsageLinks(limits, m).map((link) => ({
            ...link,
            accounts: link.accounts.map((name) => redactAddresses(name, m)),
          }))}
        />
        {context.forecastsUnavailable ? (
          <p className="text-xs text-muted-foreground">
            <T>Forecast unavailable: no usage history to read.</T>
          </p>
        ) : null}
        <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          {account.signIns.map((signIn) => {
            const machine = context.labelOfEnvironment(signIn.environmentId);
            const signInState =
              accountRowStatus({ ...account, signIns: [signIn] }, context.now, m)?.text ??
              gt`Signed in`;
            const missing = context.missingMachines.get(signIn.environmentId);
            return (
              <li
                key={`${signIn.environmentId}:${signIn.instanceId}`}
                className="inline-flex items-center gap-1.5"
              >
                <MonitorIcon aria-hidden className="size-3.5 shrink-0" />
                <span>
                  {missing === undefined
                    ? gt`${{ machine }} · ${{ state: signInState }}`
                    : missing.lastSeenAt === null
                      ? gt`${{ machine }} · ${{ state: signInState }} · has not reported`
                      : gt`${{ machine }} · ${{ state: signInState }} · last reported ${{ when: dayClockText(missing.lastSeenAt, context.now, context.clock) }}`}
                </span>
              </li>
            );
          })}
          {reading?.lastReadingAt ? (
            <li className="ps-5">
              {gt`Last reading ${{ when: dayClockText(reading.lastReadingAt, context.now, context.clock) }}`}
            </li>
          ) : null}
        </ul>
        {contributorsWindow === null ? null : (
          <UsageWindowContributors
            account={account}
            accountName={name}
            window={contributorsWindow}
            environmentIds={context.environmentIds}
            now={context.now}
            clock={context.clock}
            switches={contributorsSwitches}
            trigger={<Button size="xs" variant="ghost" className="-ms-1.5 w-fit" />}
          >
            <BarChart3Icon aria-hidden />
            {gt`What used this ${{ window: contributorsWindow.label }} window?`}
            <ChevronRightIcon aria-hidden />
          </UsageWindowContributors>
        )}
      </div>
      <div className="flex min-w-0 flex-col">
        <span className="pb-1 text-xs font-medium text-muted-foreground">
          {gt`On ${{ account: name }} now`}
        </span>
        {running === null ? (
          <p className="text-xs text-muted-foreground">{gt`Not known right now.`}</p>
        ) : running.length === 0 ? (
          <p className="text-xs text-muted-foreground">{gt`Nothing running.`}</p>
        ) : (
          <ul className="flex flex-col">
            {running.map((row) => (
              <li
                key={`${row.consumer.kind}:${row.consumer.key}`}
                className="flex h-7 min-w-0 items-center gap-2 text-xs"
              >
                <ConsumerIcon kind={row.consumer.kind} />
                <ConsumerName consumer={row.consumer} />
                {row.activeSessions > 0 ? (
                  <span className="ms-auto shrink-0 text-muted-foreground tabular-nums">
                    {gt`${plural(
                      { count: row.activeSessions },
                      {
                        one: part`${{ count: row.activeSessions }} agent`,
                        other: part`${{ count: row.activeSessions }} agents`,
                      },
                    )}`}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {handOff === null ? null : (
          <p className="pt-1.5 text-xs text-muted-foreground tabular-nums">{handOff}</p>
        )}
      </div>
    </div>
  );
}
